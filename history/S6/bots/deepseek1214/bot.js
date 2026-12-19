/* Hybrid window-scheduler bot, evolved from the hg unified base.
 * Independent changes: elephant spawning/merge economy, king slot reservation,
 * route-aware threat model, shield/king hunting, material/time mode control,
 * active-repositioning fallback under the v2.1 "must act when both idle" rule.
 */
module.exports = function deepseekBot(ctx) {
  const side = ctx.side, enemy = side === 'r' ? 'b' : 'r';
  const home = side === 'r' ? 9 : 0, forward = side === 'r' ? -1 : 1;
  const kinds = ['R','H','C','E','A','K','S'];
  const BIG = 1e12, TICK = 40, GAP = 120, pad = 200;
  const sq = (x, y) => y * 9 + x;
  const inB = (x, y) => x >= 0 && x <= 8 && y >= 0 && y <= 9;
  const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  const palace = (x, y, s) => x >= 3 && x <= 5 && (s === 'r' ? y >= 7 : y <= 2);
  const palDist = (x, y, s) => Math.max(3 - x, 0, x - 5) + Math.max(s === 'r' ? 7 - y : y - 2, 0);
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  const horseSteps = [[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops = new Uint8Array(90), hopQueue = new Uint8Array(90);
  const memory = Object.create(null), ownOrders = Object.create(null);
  const known = new Map(), pending = { r: new Set(), b: new Set() };
  const lastMove = Object.create(null);
  const board = new Array(90).fill(null);
  let lastCapT = 0, prevIds = null, lastIssueT = 0;
  const prevMoving = new Set(); let prevShots = new Set();
  let cachedKey = '', cacheUntil = 0;
  let prevE = []; // for merge-detection of vanishing elephants

  function horseLeg(fx, fy, tx, ty) {
    const dx = tx - fx, dy = ty - fy, ax = Math.abs(dx), ay = Math.abs(dy);
    if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return null;
    return ax === 1 ? { x: fx, y: fy + Math.sign(dy) } : { x: fx + Math.sign(dx), y: fy };
  }

  return { interval: 160, onTurn(api) {
    const now = api.t, cfg = api.cfg, unit = cfg.moveMs;
    const shots = api.shots || [];
    const own = api.mine(), foes = api.foes(), ownBond = api.bonds();
    const king = own.find(p => p.type === 'K'), targetKing = foes.find(p => p.type === 'K');
    if (!king || !targetKing) return [];

    // ---- roster / capture-time / idle tracking
    const present = new Set();
    let finger = '';
    for (const p of api.pieces) {
      present.add(p.id); known.set(p.id, { type: p.type, side: p.side });
      finger += p.id + ',' + p.x + ',' + p.y + ',' + p.star + ',' + (p.ammo ? 1 : 0) + ';';
    }
    for (const s of [side, enemy]) for (const id of pending[s]) if (present.has(id)) pending[s].delete(id);
    for (const [id, rec] of known) if (rec.type === 'S' && !present.has(id)) pending[rec.side].add(id);
    if (prevIds) {
      for (const id of prevIds) if (!present.has(id)) {
        const rec = known.get(id);
        if (!rec) continue;
        let merged = false;
        if (rec.type === 'E') {
          const old = prevE.find(e => e.id === id);
          if (old && old.moving) merged = api.pieces.some(q => q.side === rec.side && q.type === 'E' &&
            q.star === old.star + 1 && q.x === old.moving.x && q.y === old.moving.y);
        }
        if (!merged) lastCapT = now;
      }
    }
    prevIds = [...present];
    prevE = api.pieces.filter(p => p.type === 'E').map(p => ({ id: p.id, star: p.star, moving: p.moving }));
    const quiet = !shots.length && api.pieces.every(p => !p.moving && !p.busy && now >= p.cdEnd);
    const curMoving = new Set();
    for (const p of api.pieces) if (p.moving) curMoving.add(p.id);
    let newAct = false;
    for (const id of curMoving) if (!prevMoving.has(id)) newAct = true;
    const curShotKeys = new Set();
    for (const sh of shots) {
      const k = sh.side + ',' + sh.x + ',' + sh.y + ',' + sh.t1;
      curShotKeys.add(k);
      if (!prevShots.has(k)) newAct = true;
    }
    prevMoving.clear(); for (const id of curMoving) prevMoving.add(id);
    prevShots = curShotKeys;
    if (newAct) lastIssueT = now;

    // ---- own / enemy bond info and per-tile rates
    const eb = { C: false, H: false, E: 0, R: false };
    for (const p of api.pieces) if (!p.moving && p.side === enemy && palace(p.x, p.y, enemy)) {
      if (p.type === 'C') eb.C = true;
      else if (p.type === 'H') eb.H = true;
      else if (p.type === 'R') eb.R = true;
      else if (p.type === 'E') eb.E = Math.max(eb.E, p.star);
    }
    const per = {}, cool = {}, ep = {}, ec = {};
    for (const ty of kinds) {
      const r = api.rate(ty);
      per[ty] = unit * r.spd; cool[ty] = unit * cfg.cdRatio * r.cd;
      const base = cfg.types[eb.H && ty === 'R' ? 'H' : eb.H && ty === 'H' ? 'R' : ty];
      ep[ty] = unit * base.spd; ec[ty] = unit * cfg.cdRatio * base.cd;
    }
    if (eb.E) ep.E = unit * [0, 0.70, 0.58, 0.42][eb.E];

    // ---- board snapshot + basic counts
    board.fill(null);
    let moving = 0, shields = 0, enemyShields = 0, elephantN = 0;
    let foeWeightNow = 0;
    const foeMovers = [];
    for (const p of api.pieces) {
      if (!p.moving) board[sq(p.x, p.y)] = p;
      if (p.side === side) {
        if (p.moving) {
          const o = ownOrders[p.id];
          if (o) moving += o.cost;
          else if (p.type === 'S') moving += 0.5;
          else if (!(p.type === 'R' && palace(p.x, p.y, side) && ownBond.R)) moving += 1;
        }
        if (p.type === 'A' && !p.moving && palace(p.x, p.y, side)) shields++;
        if (p.type === 'E') elephantN++;
      } else {
        if (p.type === 'A' && !p.moving && palace(p.x, p.y, enemy)) enemyShields++;
        if (p.moving) {
          let w = p.type === 'S' ? 0.5 : 1;
          if (p.type === 'R' && palace(p.x, p.y, enemy) && eb.R) w = 0;
          if (w) { foeWeightNow += w; foeMovers.push({ rem: Math.max(0, p.moving.t1 - now), w }); }
        }
      }
    }
    foeMovers.sort((a, b) => a.rem - b.rem);
    function foeUnlock(need) {
      if (need <= 1e-9) return 0;
      let freed = 0;
      for (const m of foeMovers) { freed += m.w; if (freed >= need - 1e-9) return m.rem; }
      return BIG;
    }
    // prune ownOrders of pieces no longer moving / done
    for (const id in ownOrders) {
      const p = own.find(q => q.id === +id);
      if (!p || (!p.moving && now > ownOrders[id].end + 80)) delete ownOrders[id];
    }

    // ---- piece state memory (reload/rest, cannon shots)
    for (const p of api.pieces) {
      const old = memory[p.id];
      const resting = !p.moving && !p.busy && now >= p.cdEnd;
      let rest = -1;
      if (resting) {
        if (old && old.rest >= 0) rest = old.rest;
        else rest = Math.min(now, Math.max(p.cdEnd, old ? old.seen - TICK : now - TICK));
      }
      let shotEnd = p.busy && old && old.busy ? old.shotEnd : 0;
      if (p.busy && !(shotEnd > now)) {
        let latest = -BIG;
        for (const sh of shots) if (sh.side === p.side && (sh.x === p.x || sh.y === p.y)) {
          const st = sh.t1 - distance(p, sh) * unit * cfg.types.C.spd / cfg.shotSpeed;
          if (st <= now + TICK && st >= (old ? old.seen : now - 160) - TICK && st > latest) {
            latest = st; shotEnd = sh.t1;
          }
        }
      }
      let begin = now, legDur = 0;
      if (p.moving) {
        const same = old && old.mt1 === p.moving.t1 && old.mx === p.moving.x && old.my === p.moving.y;
        const assumed = p.type === 'E' ? (p.star + 1) * ep.E :
          (p.type === 'H' ? ep.H : (p.side === side ? per[p.type] : ep[p.type]));
        if (same && old.legDur) { begin = old.begin; legDur = old.legDur; }
        else {
          legDur = assumed;
          begin = Math.min(now, Math.max(old ? old.seen - TICK : now - GAP, p.moving.t1 - legDur));
        }
      }
      memory[p.id] = { rest, seen: now, busy: p.busy, shotEnd,
        mt1: p.moving ? p.moving.t1 : 0, mx: p.moving ? p.moving.x : 0, my: p.moving ? p.moving.y : 0,
        begin, legDur };
    }

    const val = p => api.value(p.type, p.star);
    if (!own.some(p => !p.moving && !p.busy && now >= p.cdEnd)) {
      if (quiet) { cachedKey = finger; cacheUntil = lastIssueT + 12000; } else cachedKey = '';
      return [];
    }
    const mineValue = p => p.type === 'K' ? 120000 : p.type === 'A' ? 1300 :
      p.type === 'C' ? 620 : p.type === 'H' ? 430 :
      p.type === 'S' ? 60 + 20 * Math.min(2, p.revives || 0) : val(p) * (p.star === 1 ? 1 : 1.05);
    const worth = p => {
      if (p.type === 'K') return enemyShields > 0 ? 1350 : 60000;
      if (p.type === 'A') return 1250;
      if (p.type === 'C') return 600;
      if (p.type === 'S') return 80;
      const pos = p.moving || p, d = palDist(pos.x, pos.y, side);
      return val(p) + ('RH'.includes(p.type) && d <= 2 ? 600 / (d + 1) : 0);
    };

    function occupied(x, y, omit, dead) {
      const p = board[sq(x, y)];
      return p && p.id !== omit && p.id !== dead ? p : null;
    }
    function blockers(ax, ay, bx, by, omit, dead) {
      if (ax !== bx && ay !== by && Math.abs(ax - bx) !== Math.abs(ay - by)) return 99;
      const dx = Math.sign(bx - ax), dy = Math.sign(by - ay), n = Math.max(Math.abs(bx - ax), Math.abs(by - ay));
      let count = 0;
      for (let j = 1; j < n; j++) if (occupied(ax + dx * j, ay + dy * j, omit, dead)) count++;
      return count;
    }
    function attack(p, ax, ay, bx, by, rates, direct, omit, dead) {
      const dx = bx - ax, dy = by - ay, xx = Math.abs(dx), yy = Math.abs(dy), ty = p.type;
      if (!xx && !yy) return BIG;
      if (ty === 'R' || ty === 'C') {
        if (dx && dy) return BIG;
        const b = blockers(ax, ay, bx, by, omit, dead);
        if (ty === 'R') return b === 0 ? (xx + yy) * rates.R : BIG;
        return (b === 1 || (b === 0 && direct)) ? (xx + yy) * rates.C / cfg.shotSpeed : BIG;
      }
      if (ty === 'H') {
        if (xx + yy !== 3 || Math.min(xx, yy) !== 1) return BIG;
        if (occupied(ax + (xx === 2 ? Math.sign(dx) : 0), ay + (yy === 2 ? Math.sign(dy) : 0), omit, dead)) return BIG;
        return 2 * rates.H;
      }
      if (ty === 'E') {
        if (xx !== p.star + 1 || yy !== xx) return BIG;
        if (p.star === 1 && (p.side === 'r' ? by < 5 : by > 4)) return BIG;
        return blockers(ax, ay, bx, by, omit, dead) === 0 ? xx * rates.E : BIG;
      }
      if (ty === 'A') return xx === 1 && yy === 1 && palace(bx, by, p.side) ? rates.A : BIG;
      if (ty === 'K') return xx + yy === 1 && palace(bx, by, p.side) ? rates.K : BIG;
      const f = (p.side === 'r' ? -1 : 1) * (p.turned ? -1 : 1);
      const cross = p.turned || (p.side === 'r' ? ay <= 4 : ay >= 5);
      return (dx === 0 && dy === f) || (cross && yy === 0 && xx === 1) ? rates.S : BIG;
    }
    function ownPad(x, y) { return (x === 1 || x === 7) && y === (side === 'r' ? 7 : 2); }
    function foePad(x, y) { return (x === 1 || x === 7) && y === (enemy === 'r' ? 7 : 2); }
    function ready(f, walking) {
      if (f.moving) return Math.max(0, f.moving.t1 - now) + ec[f.type];
      let r = Math.max(0, f.cdEnd - now);
      if (f.busy) {
        let flight = Math.max(0, memory[f.id].shotEnd - now);
        if (!flight) for (const sh of shots) if (sh.side === enemy) flight = Math.max(flight, sh.t1 - now);
        return flight + ec.C + (walking ? 0 : cfg.reloadMs / (foePad(f.x, f.y) ? 3 : 1));
      }
      if (f.type === 'C' && !f.ammo && !walking) {
        const reload = cfg.reloadMs / (foePad(f.x, f.y) ? 3 : 1);
        const m = memory[f.id];
        r += Math.max(0, reload - (m.rest >= 0 ? now - m.rest : 0));
      }
      const cost = f.type === 'S' ? 0.5 : 1;
      const freeM = f.type === 'R' && eb.R && palace(f.x, f.y, enemy);
      if (!freeM && foeWeightNow + cost > cfg.maxMov + 1e-9) {
        const u = foeUnlock(foeWeightNow + cost - cfg.maxMov);
        if (u < BIG) r = Math.max(r, u);
      }
      return r;
    }
    // moving enemy routes: current leg target, straight continuation for R/C, two finals for H leg1
    const info = foes.map(f => {
      const m = f.moving, x = m ? m.x : f.x, y = m ? m.y : f.y, ty = f.type;
      const routes = [];
      let arr = [];
      if (m) {
        const at = Math.max(0, m.t1 - now);
        const leg1H = ty === 'H' && distance(f, m) === 1;
        routes.push({ x, y, at, prob: 1,
          stop: ty === 'R' || ty === 'C' ? 0.45 : leg1H ? 0.05 : 1,
          fin: ty === 'R' || ty === 'C' ? false : !leg1H, id: f.id });
        if (ty === 'R' || ty === 'C') {
          const dx = Math.sign(m.x - f.x), dy = Math.sign(m.y - f.y);
          if (dx || dy) {
            let tx = x, ty2 = y;
            for (let j = 1; j <= 4; j++) {
              tx += dx; ty2 += dy;
              if (!inB(tx, ty2)) break;
              const oc = board[sq(tx, ty2)];
              if (oc && ty !== 'R') break;
              const stop = oc ? 0.85 : 0.42;
              routes.push({ x: tx, y: ty2, at: at + j * ep[ty], prob: (oc ? 0.9 : 0.72) * Math.pow(0.68, j - 1),
                stop: ty === 'C' && oc ? 0.1 : stop, fin: false, id: f.id });
              if (oc) break;
            }
          }
        } else if (ty === 'H') {
          if (leg1H) {
            const dx = m.x - f.x, dy = m.y - f.y;
            for (const s of [-1, 1]) {
              const fx = dx ? f.x + 2 * dx : m.x + s;
              const fy = dy ? f.y + 2 * dy : m.y + s;
              if (!inB(fx, fy)) continue;
              const oc = board[sq(fx, fy)];
              if (oc && oc.side === enemy) continue;
              routes.push({ x: fx, y: fy, at: at + ep.H, prob: oc ? 0.78 : 0.9, stop: 1, fin: true, id: f.id });
            }
          }
        }
      }
      return { p: f, x, y, ready: m ? BIG : ready(f, false), walkReady: ready(f, true), routes };
    });
    // arrival list for interception checks
    const arrivals = [];
    for (const f of info) if (f.p.moving) for (const r of f.routes) arrivals.push({ f: f.p, r });

    function exposure(p, x, y, land, cd, dead, omitExtra) {
      const omit = omitExtra === undefined ? p.id : omitExtra;
      const high = land + cd + pad;
      let risk = 0, first = BIG, hard = BIG, count = 0, sourceId = -1;
      for (const f of info) {
        const fp = f.p;
        if (fp.id === dead || fp.id === omit) continue;
        const ty = fp.type;
        let eta = BIG;
        if (f.ready < BIG) {
          const ta = attack(fp, f.x, f.y, x, y, ep, eb.C, omit, dead);
          if (ta < BIG) eta = Math.max(land, f.ready + ta);
        }
        let cert = 1;
        // A horse can start a jump while our destination is still empty and
        // time its first orthogonal leg to land on us right after touchdown.
        if (land > 0 && ty === 'H' && !fp.moving && f.ready < land - TICK &&
          !occupied(x, y, omit, dead) && horseLegCanLead(fp.x, fp.y, x, y, omit, dead)) {
          const a = Math.max(land + TICK, f.ready + ep.H);
          if (a < eta) { eta = a; cert = 0.78; sourceId = fp.id; }
        }
        if (fp.moving) {
          for (const r of f.routes) {
            if (r.x === x && r.y === y && r.at >= land - TICK) {
              if (r.at < hard && r.prob >= 0.99) hard = r.at;
              const a = r.at;
              if (a < eta || eta >= BIG) { eta = Math.max(land, a); cert = r.prob; sourceId = fp.id; }
            }
            if (r.stop >= 0.25 && r.at + ec[ty] <= high) {
              const rd = ty === 'C' && !fp.ammo ? cfg.reloadMs : 0;
              const dirR = eb.C || (ty === 'C' && palace(r.x, r.y, enemy));
              const ta = attack(fp, r.x, r.y, x, y, ep, dirR, omit, dead);
              const pr = r.prob * r.stop;
              if (ta < BIG) {
                const a = Math.max(land, r.at + ec[ty] + rd + ta);
                if (a < eta && pr > 0.15) { eta = a; cert = pr; sourceId = fp.id; }
              }
              if (land > 0 && ty === 'H' && r.at + ec.H < land - TICK &&
                !occupied(x, y, omit, dead) && horseLegCanLead(r.x, r.y, x, y, omit, dead)) {
                const ha = Math.max(land + TICK, r.at + ec.H + ep.H);
                if (ha < eta && pr > 0.15) { eta = ha; cert = pr; sourceId = fp.id; }
              }
            }
          }
        }
        if (eta < first) { first = eta; sourceId = fp.id; }
        if (eta <= high) {
          const strength = cert * clamp(0.5 + 0.58 * (high - eta) / (cd + pad), 0.5, 1);
          risk = Math.max(risk, strength); count++;
        }
      }
      for (const sh of shots) if (sh.side === enemy && sh.x === x && sh.y === y) {
        const e = sh.t1 - now;
        if (e < land - TICK) continue;
        if (e <= high) { risk = 1; count++; }
        hard = Math.min(hard, e);
        if (e < first) { first = e; sourceId = -1; }
      }
      return { risk: Math.min(1.4, risk + (count > 1 ? 0.09 * (count - 1) : 0)), first, hard, count, sourceId };
    }
    function danger(p) { return exposure(p, p.x, p.y, 0, Math.max(unit * 1.5, 2 * GAP), -1); }
    // ---- material (adjudication treats reviving soldiers as present) and clock mode
    let myMat = pending[side].size * 100, foeMat = pending[enemy].size * 100;
    for (const p of own) if (p.type !== 'K') myMat += val(p);
    for (const p of foes) if (p.type !== 'K') foeMat += val(p);
    const lead = myMat - foeMat;
    const maxMs = cfg.maxMs || 600000, drawMs = cfg.drawMs || 90000;
    const finishT = Math.min(maxMs, lastCapT + drawMs);
    const timeLeft = Math.max(0, finishT - now);
    const defend = clamp((lead - 100) / 800, 0, 1);
    const press = clamp((100 - lead) / 700, 0, 1);
    const frenzy = lead < 0 ? clamp(1 - timeLeft / Math.max(12000, unit * 8), 0, 1) : 0;
    const holdEnd = lead > 0 ? clamp(1 - timeLeft / Math.max(6000, unit * 4), 0, 1) : 0;
    const modeAtk = 0.86 - defend * 0.28 + press * 0.25 + 0.5 * frenzy;

    // ---- king hazard and slot-reservation deadline
    let kingPos, kingHaz, kingNextReady;
    if (king.moving) {
      const rem = Math.max(0, king.moving.t1 - now);
      kingPos = { x: king.moving.x, y: king.moving.y };
      kingNextReady = rem + cool.K;
      kingHaz = exposure(king, kingPos.x, kingPos.y, rem, cool.K, -1);
    } else {
      kingPos = king;
      kingNextReady = Math.max(0, king.cdEnd - now);
      kingHaz = exposure(king, king.x, king.y, 0, cool.K, -1);
    }
    const START_MARGIN = 280;
    let kingDeadline = BIG;
    if (kingHaz.first < BIG && kingNextReady <= kingHaz.first - START_MARGIN) kingDeadline = kingHaz.first - START_MARGIN;
    const kingAvail = !king.moving && !king.busy && now >= king.cdEnd;
    let kingSrcP = null;
    if (kingHaz.sourceId > 0) for (const f of foes) if (f.id === kingHaz.sourceId) { kingSrcP = f; break; }
    const urgent = Math.max(3 * GAP, unit * (shields ? 0.68 : 1.45));
    const kingNeedsMove = kingAvail && (kingHaz.hard < BIG ||
      (kingHaz.risk > 0.01 && kingHaz.first < urgent + kingNextReady &&
       (kingHaz.sourceId < 0 || !kingSrcP || kingSrcP.moving || distance(kingSrcP, king) <= 4 ||
        (kingHaz.first < Math.max(3 * GAP, unit * 0.5) && kingHaz.risk > 0.45))));

    // ---- own moving occupancy timeline
    const ownMovers = [];
    for (const p of own) if (p.moving) {
      const o = ownOrders[p.id];
      const rem = Math.max(0, p.moving.t1 - now);
      const end = o ? Math.max(rem, o.end - now) : rem;
      const cost = o ? o.cost : (p.type === 'S' ? 0.5 :
        (p.type === 'R' && palace(p.x, p.y, side) && ownBond.R) ? 0 : 1);
      if (cost > 0) ownMovers.push({ end, cost });
    }
    let ownWeightNow = 0;
    for (const m of ownMovers) if (m.end > 0) ownWeightNow += m.cost;

    // ---- horse hop distance to enemy king (when no enemy shields)
    if (!enemyShields) {
      horseHops.fill(99);
      const k = targetKing.moving || targetKing;
      let head = 0, tail = 1;
      hopQueue[0] = sq(k.x, k.y); horseHops[hopQueue[0]] = 0;
      while (head < tail) {
        const v = hopQueue[head++], x = v % 9, y = (v / 9) | 0;
        for (const d of horseSteps) {
          const xx = x + d[0], yy = y + d[1];
          if (!inB(xx, yy)) continue;
          const q = sq(xx, yy);
          if (horseHops[q] === 99) { horseHops[q] = horseHops[v] + 1; hopQueue[tail++] = q; }
        }
      }
    }

    const front = home + 2 * forward;
    const palaceC = own.filter(q => q.type === 'C' && !q.moving && palace(q.x, q.y, side)).length;
    function directAfter(p, x, y) {
      if (ownBond.C) {
        if (p.type === 'C' && !p.moving && palace(p.x, p.y, side) && palaceC <= 1) return palace(x, y, side);
        return true;
      }
      return p.type === 'C' && palace(x, y, side);
    }
    function feature(p, x, y, after, deadId) {
      let s = 0;
      const ty = p.type;
      if (ty === 'C') {
        if (palace(x, y, side)) {
          const keeps = ownBond.C && !(p.type === 'C' && !p.moving && palace(p.x, p.y, side) && palaceC <= 1);
          s += keeps ? 130 : 900;
          if (x === 4 && y === front) s -= 260;
        }
        if (ownPad(x, y)) s += 45;
        if (x === 4 && y === home + forward) s -= 420;
      }
      if (ty === 'E') {
        if (palace(x, y, side)) s += p.star === 1 ? 85 : p.star === 2 ? 155 : 300;
        if (p.star === 1 && (x === 2 || x === 6) && y === home)
          s -= (elephantN < cfg.eMax && timeLeft > cfg.eSpawnMs + per.E * 1.4) ? 300 : 55;
      }
      if (ty === 'R' || ty === 'H' || ty === 'S') {
        const d = palDist(x, y, enemy);
        s -= d * (ty === 'S' ? 25 + press * 13 + frenzy * 30 : 10 + press * 15 + frenzy * 35);
        s -= Math.abs(x - 4) * (ty === 'S' ? 9 : 3);
        if (defend > 0 && ty !== 'S') s -= defend * palDist(x, y, side) * (ty === 'R' ? 13 : 7);
        if (!enemyShields && ty === 'H') s -= horseHops[sq(x, y)] * 80;
        if (!enemyShields && ty === 'S') s -= distance({ x, y }, targetKing.moving || targetKing) * 42;
      }
      if (ty === 'A' || ty === 'K') return s;
      const direct = directAfter(p, x, y);
      for (const f of info) {
        if (f.p.id === deadId) continue;
        const a = attack(p, x, y, f.x, f.y, per, direct, p.id, deadId);
        if (a >= BIG) continue;
        let v = worth(f.p);
        if (f.p.type === 'K') v = enemyShields ? 700 : 2200;
        if (f.p.type === 'A') v = 750;
        const chance = (f.p.cdEnd - now > after + a ? 1 : f.p.moving ? 0.42 : 0.36);
        s += v * chance / (1 + a / unit + after / (unit * 4)) * modeAtk;
      }
      return s;
    }

    // ---- how long a stationary enemy stays locked (cooldown / busy / slot-blocked)
    const foeWeightNear = foeWeightNow;
    function lockTime(v) {
      let end = Math.max(0, v.cdEnd - now);
      if (v.busy) {
        const m = memory[v.id];
        const le = m && m.shotEnd > now ? m.shotEnd - now : 0;
        end = Math.max(end, le + ec.C);
      }
      const cost = v.type === 'S' ? 0.5 : 1;
      const freeM = v.type === 'R' && eb.R && palace(v.x, v.y, enemy);
      if (!freeM && foeWeightNow + cost > cfg.maxMov + 1e-9) {
        const u = foeUnlock(foeWeightNow + cost - cfg.maxMov);
        if (u < BIG) end = Math.max(end, u);
      }
      return Math.round(end);
    }
    function exitsOf(v) {
      let n = 0;
      for (const t of api.legal(v.id)) if (t.kind === 'move' || t.kind === 'cap') n++;
      return n;
    }
    function horseLegCanLead(ax, ay, x, y, omit, dead) {
      const dx = x - ax, dy = y - ay;
      if (Math.abs(dx) + Math.abs(dy) !== 1) return false;
      const xx = x + dx, yy = y + dy;
      for (const j of [-1, 1]) {
        const bx = xx + (dy ? j : 0), by = yy + (dx ? j : 0);
        if (!inB(bx, by)) continue;
        const o = occupied(bx, by, omit, dead);
        if (!o || o.side !== enemy) return true;
      }
      return false;
    }
    // ---- quiet-state cache (decision is identical while the board is frozen)
    if (quiet && finger === cachedKey && now < cacheUntil && now - lastIssueT < 11500) return [];

    let kingExits = 0;
    if (!king.moving) for (const d of dirs) {
      const x = king.x + d[0], y = king.y + d[1];
      if (palace(x, y, side) && !board[sq(x, y)]) kingExits++;
    }
    const available = own.filter(p => !p.moving && !p.busy && now >= p.cdEnd);
    const slots0 = Math.max(0, cfg.maxMov - ownWeightNow);
    if (!available.length) {
      if (quiet) { cachedKey = finger; cacheUntil = lastIssueT + 12000; } else cachedKey = '';
      return [];
    }
    const centerY = home + 2 * forward;
    const homeEs = available.filter(p => p.type === 'E' && p.star === 1 && (p.x === 2 || p.x === 6) && p.y === home);
    const centerOcc = board[sq(4, centerY)];
    const mergeHold = new Set();
    if (slots0 >= 2 - 1e-9 && homeEs.length >= 2 &&
      (!centerOcc || (centerOcc.side === side && centerOcc.type === 'E' && !centerOcc.moving))) {
      for (const p of homeEs) mergeHold.add(p.id);
    }
    if (slots0 <= 1e-9) {
      const freeRReady = available.some(p => p.type === 'R' && palace(p.x, p.y, side) && ownBond.R);
      if (!freeRReady && !(kingNeedsMove && kingAvail)) { cachedKey = ''; return []; }
    }
    const hazMap = new Map();
    for (const p of available) hazMap.set(p.id, p.type === 'K' ? kingHaz : danger(p));
    const slotHaz = [];
    for (const p of own) {
      if (p.moving) continue;
      if (p.type === 'R' && palace(p.x, p.y, side) && ownBond.R) continue;
      let h = hazMap.get(p.id);
      if (!h) h = p.type === 'K' ? kingHaz : danger(p);
      if (h.first < BIG && h.first > START_MARGIN && (h.hard < BIG || h.risk > 0.05)) {
        let rt = Math.max(0, p.cdEnd - now);
        if (p.busy) {
          const m = memory[p.id];
          const se = m && m.shotEnd > now ? m.shotEnd - now : 0;
          rt = Math.max(rt, se + ec[p.type]);
        }
        if (rt <= h.first - START_MARGIN) slotHaz.push({
          id: p.id, dl: h.first - START_MARGIN,
          val: mineValue(p), cost: p.type === 'S' ? 0.5 : 1,
          sev: h.hard < BIG ? 1 : Math.min(1, h.risk)
        });
      }
    }

    const actions = [];
    for (const p of available) {
      const ty = p.type, pv = mineValue(p);
      const stayHaz = hazMap.get(p.id);
      const stayRisk = stayHaz.risk;
      const fleeHaz = stayHaz.hard < BIG || stayRisk > 0.25;
      if (mergeHold.has(p.id) && !fleeHaz) continue;
      const clearsKing = ty !== 'K' && !king.moving && distance(p, kingPos) === 1 && kingExits === 0;
      const currentFeature = feature(p, p.x, p.y, 0, -1);
      const legal = api.legal(p.id);
      for (const g of legal) {
        if (g.kind === 'merge') continue;
        const fire = g.kind === 'fire' || g.kind === 'shoot';
        if (fire && !p.ammo) continue;
        const victim = board[sq(g.x, g.y)];
        if (victim && victim.side === side) continue;
        if (fire && !victim) continue;
        let deadId = victim && victim.side === enemy ? victim.id : -1;
        let travel;
        if (fire) travel = distance(p, g) * per.C / cfg.shotSpeed;
        else if (ty === 'H') travel = 2 * per.H;
        else if (ty === 'E') travel = Math.abs(g.x - p.x) * per.E;
        else if (ty === 'R' || ty === 'C') travel = distance(p, g) * per[ty];
        else travel = per[ty];
        let firstX = g.x, firstY = g.y;
        if (!fire && (ty === 'R' || ty === 'C')) {
          firstX = p.x + Math.sign(g.x - p.x); firstY = p.y + Math.sign(g.y - p.y);
        } else if (!fire && ty === 'H') {
          const leg = horseLeg(p.x, p.y, g.x, g.y);
          if (leg) { firstX = leg.x; firstY = leg.y; }
        }
        let eventKill = null;
        if (!fire) {
          const adj = Math.abs(firstX - p.x) + Math.abs(firstY - p.y) === 1;
          for (const f of foes) {
            if (!f.moving || !adj) continue;
            if (f.x === firstX && f.y === firstY && f.moving.x === p.x && f.moving.y === p.y) {
              if (cfg.policy === 'later') eventKill = f;
            }
          }
        }
        let r;
        if (fire) r = exposure(p, p.x, p.y, 0, travel + cool.C, -1);
        else if (eventKill) r = exposure(p, g.x, g.y, travel, cool[ty], eventKill.id);
        else r = exposure(p, g.x, g.y, travel, cool[ty], deadId);

        let score = -36 - travel / unit * (10 + defend * 6 - frenzy * 4) + frenzy * 16;
        let captureScore = 0, guaranteed = false, captureVictimId = -1;

        if (fire) {
          const lock = lockTime(victim);
          const noEsc = exitsOf(victim) === 0;
          const locked = lock > travel + TICK;
          if (locked) {
            guaranteed = true;
            captureScore = worth(victim);
          } else {
            let prob = victim.type === 'K' ? (enemyShields ? 0.08 : 0.05) :
              victim.type === 'A' || victim.type === 'E' ? 0.45 : 0.16;
            prob += 0.2 * Math.min(1, lock / Math.max(1, travel));
            if (noEsc) prob = Math.max(prob, 0.82);
            captureScore = worth(victim) * Math.min(0.9, prob);
          }
          captureVictimId = victim.id;
          if (captureVictimId === kingHaz.sourceId) score += 8000;
          score += (guaranteed ? 24 : 12) + captureScore * (guaranteed ? 1 : 1 - 0.3 * holdEnd);
          score -= pv * r.risk * (1.3 + defend * 0.55 - frenzy * 0.35);
          if (fleeHaz && (!locked || stayHaz.hard < travel)) score -= pv * 1.6;
          if (fleeHaz && stayHaz.hard < BIG) score -= pv * 0.8;
          if (ty === 'C' && victim.type === 'K' && !locked && enemyShields) score -= 20;
          actions.push({ p, g, score, fire: true, travel, dead: deadId, guaranteed });
          continue;
        }

        // reciprocal clash rewards
        if (eventKill) {
          guaranteed = true;
          const cs = worth(eventKill) * 1.15;
          if (cs > captureScore) { captureScore = cs; captureVictimId = eventKill.id; }
          if (eventKill.id === kingHaz.sourceId) score += 20000;
        }
        // intercept / capture enemies landing on our destination while frozen
        for (const { f, r: ar } of arrivals) {
          if (ar.x !== g.x || ar.y !== g.y) continue;
          const ecF = ec[f.type];
          if (ar.at < travel - TICK && travel < ar.at + ecF - TICK) {
            const prob = ar.prob * (ar.fin ? 1 : 0.35);
            const rew = worth(f) * prob;
            if (rew > captureScore) {
              captureScore = rew; captureVictimId = f.id;
              if (ar.fin && prob >= 0.99) guaranteed = true;
            }
          }
        }
        // stationary victim capture
        if (deadId >= 0) {
          const lock = lockTime(victim);
          const trapped = lock > travel + TICK;
          let prob = trapped ? 1 : victim.type === 'K' ? (enemyShields ? 0.34 : 0.04) :
            victim.type === 'A' ? 0.58 : victim.type === 'E' ? 0.50 : victim.type === 'S' ? 0.42 : 0.20;
          if (!trapped && exitsOf(victim) === 0) prob = Math.max(prob, 0.72);
          if (trapped) guaranteed = true;
          const cs = worth(victim) * prob;
          if (cs > captureScore) { captureScore = cs; captureVictimId = victim.id; }
        }
        if (captureVictimId > 0 && captureVictimId === kingHaz.sourceId) score += 12000;
        // avoid sacrificing material on speculative captures while ahead / late
        if (!guaranteed && captureVictimId > 0 && victim && victim.type !== 'K' && !fleeHaz) {
          if (holdEnd > 0.3 || defend > 0.55) captureScore *= 0.35;
        }
        score += captureScore * (guaranteed ? 1 : 1 - 0.25 * holdEnd);
        if (ty === 'K') {
          if (!kingNeedsMove && !(guaranteed && captureScore > 300)) continue;
          score += 380000;
          score -= r.risk * 60000;
          const buf = r.first - (travel + cool.K);
          score += clamp(buf, -2 * unit, 4 * unit) / unit * 14000;
          let escQ = 0;
          for (const d of dirs) {
            const ex = g.x + d[0], ey = g.y + d[1];
            if (!palace(ex, ey, side) || occupied(ex, ey, p.id, deadId)) continue;
            score += 1800;
            if (shields === 0) {
              const r2 = exposure(p, ex, ey, travel + cool.K + per.K + TICK, cool.K, deadId);
              escQ = Math.max(escQ, 1 - Math.min(1, r2.risk));
            }
          }
          if (shields === 0) score += escQ * 15000;
          score -= distance(g, { x: 4, y: home + forward }) * 1200;
          for (const f of foes) if (f.moving && (f.type === 'R' || f.type === 'C') &&
            f.moving.x === g.x && f.moving.y === g.y) score -= 400000;
        } else {
          const riskFactor = ty === 'K' ? 4 : Math.max(0.55, 1.35 + defend * 0.95 + holdEnd * 0.35 - frenzy * 0.55);
          score -= pv * r.risk * riskFactor;
          if (stayRisk > 0.02) {
            const urgentFlee = stayHaz.hard < BIG ||
              (stayHaz.first < Math.max(unit * 1.6, 6000) && stayRisk > 0.3);
            const fb = pv * Math.max(0, stayRisk - r.risk * 0.5) * (urgentFlee ? 2.7 : 0.85);
            score += fb;
          }
          score += feature(p, g.x, g.y, travel, deadId) - currentFeature;
          // moving this piece must not expose the king
          if (ty !== 'K' && (p.x === kingPos.x || p.y === kingPos.y ||
            (Math.abs(p.x - kingPos.x) <= 2 && Math.abs(p.y - kingPos.y) <= 2))) {
            const landK = king.moving ? Math.max(0, king.moving.t1 - now) : 0;
            const cdK = king.moving ? cool.K : cool.K;
            const kh2 = exposure(king, kingPos.x, kingPos.y, landK, cdK, deadId, p.id);
            if (kh2.hard < BIG && kh2.hard < travel + kingNextReady + 240) score -= 60000;
            else if (kh2.risk > kingHaz.risk + 0.12 || kh2.first < kingHaz.first - Math.max(400, unit * 0.35) && kh2.risk > 0.2)
              score -= 9000 + pv * 4;
          }
          if (!fleeHaz && !guaranteed && (ty !== 'E' || p.star > 1)) {
            score -= holdEnd * (ty === 'S' ? 42 : 120);
            if (defend > 0.3 && palDist(g.x, g.y, side) > palDist(p.x, p.y, side) + 1)
              score -= defend * (ty === 'S' ? 30 : 85);
          }
          if (ty === 'A') {
            if (!fleeHaz && !captureScore) continue;
            const otherA = own.filter(q => q.id !== p.id && q.type === 'A' && !q.moving &&
              palace(q.x, q.y, side)).length;
            if (otherA === 0) {
              const safeGap = Math.max(unit * 1.2, 5000);
              if (kingHaz.hard < BIG || kingHaz.risk > 0.02 || kingHaz.first < travel + cool.K + safeGap) {
                if (!(captureScore > 0 && guaranteed) || kingHaz.hard < BIG || kingHaz.risk > 0.3) continue;
                score -= 25000;
              } else score -= 700;
            }
          } else if (ty === 'C' && !p.ammo && !fleeHaz) {
            score -= 210;
          }
          if (ty === 'C' && palace(p.x, p.y, side) && ownBond.C && palaceC <= 1 &&
            !palace(g.x, g.y, side)) score -= 750;
          const beside = distance(g, kingPos) === 1;
          if (ty !== 'A' && beside) score -= kingExits <= 1 ? 1400 : 160;
          if (clearsKing && !beside) score += kingHaz.risk > 0.05 || kingHaz.first < unit * 3 ? 50000 : 500;
        }
        // do not land on a friendly reserved destination
        let conflict = false;
        for (const q of own) if (q.id !== p.id && q.moving) {
          const dest = ownOrders[q.id] && ownOrders[q.id].x != null ? ownOrders[q.id] : q.moving;
          if (dest.x === g.x && dest.y === g.y) { conflict = true; break; }
        }
        if (conflict) continue;
        actions.push({ p, g, score, fire: false, travel, dead: deadId, guaranteed, clearing: clearsKing, firstX, firstY, clash: !!eventKill });
      }
    }

    // ---- paired elephant merges (need two moving slots)
    if (slots0 >= 2 - 1e-9) {
      for (let i = 0; i < available.length; i++) {
        const a = available[i];
        if (a.type !== 'E' || a.star >= 3) continue;
        for (let j = i + 1; j < available.length; j++) {
          const b = available[j];
          if (b.type !== 'E' || b.star !== a.star) continue;
          const first = palace(a.x, a.y, side) && !palace(b.x, b.y, side) ? b : a;
          const second = first === a ? b : a;
          const la = api.legal(a.id), lb = api.legal(b.id);
          for (const g of la) {
            if (g.kind !== 'move') continue;
            if (!lb.some(h => h.kind === 'move' && h.x === g.x && h.y === g.y)) continue;
            const dur = (a.star + 1) * per.E;
            const ba = sq(a.x, a.y), bb = sq(b.x, b.y);
            const saveA = board[ba], saveB = board[bb];
            board[ba] = null; board[bb] = null;
            const r1 = exposure(a, g.x, g.y, dur, 2 * cool.E, -1);
            const r2 = exposure(b, g.x, g.y, dur, 2 * cool.E, -1);
            board[ba] = saveA; board[bb] = saveB;
            const risk = Math.max(r1.risk, r2.risk);
            if (risk > 0.42) continue;
            let score = 680 + a.star * 340 + (elephantN >= cfg.eMax ? 170 : 0) +
              (palace(g.x, g.y, side) ? 120 : 0) - val(a) * risk * (4 + holdEnd * 2);
            if (a.star === 1 && ((a.x === 2 || a.x === 6) && a.y === home) &&
              ((b.x === 2 || b.x === 6) && b.y === home)) score += 160;
            actions.push({ p: first, g, pair: second, score, fire: false, travel: dur,
              dead: -1, guaranteed: false, clearing: false, firstX: g.x, firstY: g.y, clash: false });
          }
        }
      }
      // move the elephant occupying the merge square out so the home pair can merge next
      if (homeEs.length >= 2 && centerOcc && centerOcc.side === side && centerOcc.type === 'E' && !centerOcc.moving) {
        const cp = available.find(p => p.id === centerOcc.id);
        if (cp) for (const g of api.legal(cp.id)) {
          if (g.kind !== 'move') continue;
          if (g.y === home && (g.x === 2 || g.x === 6)) continue;
          const dur = Math.abs(g.x - cp.x) * per.E;
          const rr = exposure(cp, g.x, g.y, dur, cool.E, -1);
          if (rr.risk > 0.35) continue;
          const sc = 440 + cp.star * 80 - val(cp) * rr.risk * (3 + holdEnd * 2) - dur / unit * 6;
          if (sc > 0) actions.push({ p: cp, g, score: sc, fire: false, travel: dur,
            dead: -1, guaranteed: false, clearing: false, firstX: g.x, firstY: g.y, clash: false });
        }
      }
    }

    // ---- selection
    const out = [], used = new Set(), movedIds = new Set(), claimed = new Set(), paths = new Set();
    const selectedMoves = [];
    const fireTargets = new Set();
    const fires = actions.filter(a => a.fire && a.score > 0).sort((a, b) => b.score - a.score || a.p.id - b.p.id);
    if (slots0 >= 1 - 1e-9) {
      for (const a of fires) {
        if (used.has(a.p.id)) continue;
        if (fireTargets.has(sq(a.g.x, a.g.y))) continue;
        used.add(a.p.id); fireTargets.add(sq(a.g.x, a.g.y));
        out.push({ id: a.p.id, x: a.g.x, y: a.g.y, append: false });
      }
    }
    const moves = actions.filter(a => !a.fire && a.score > 0)
      .sort((a, b) => b.score - a.score || a.travel - b.travel || a.p.id - b.p.id);
    let slotsLeft = slots0, kingOrdered = false, kingQueued = false;
    for (const a of moves) {
      const p = a.p, ty = p.type;
      if (used.has(p.id)) continue;
      if (a.pair && used.has(a.pair.id)) continue;
      const key = sq(a.g.x, a.g.y);
      if (claimed.has(key) || paths.has(key)) continue;
      if (fireTargets.has(key)) continue;
      if (!a.fire && (paths.has(sq(a.firstX, a.firstY)) || claimed.has(sq(a.firstX, a.firstY)))) continue;
      let cost;
      if (a.pair) cost = 2;
      else if (ty === 'S') cost = 0.5;
      else if (ty === 'R' && palace(p.x, p.y, side) && ownBond.R && distance(p, a.g) === 1) cost = 0;
      else cost = 1;
      const freeR = ty === 'R' && cost === 0;
      if (kingQueued && cost > 0 && ty !== 'K') continue;
      if (cost > slotsLeft + 1e-9) {
        if (ty === 'K' && kingNeedsMove && !kingOrdered) {
          used.add(p.id); kingOrdered = true; kingQueued = true;
          out.push({ id: p.id, x: a.g.x, y: a.g.y, append: false });
          continue;
        }
        continue;
      }
      if (cost > 0 && ty !== 'K') {
        let pen = 0;
        for (const sh of slotHaz) {
          if (sh.id === p.id || movedIds.has(sh.id)) continue;
          if (a.pair && sh.id === a.pair.id) continue;
          let wBase = 0;
          for (const m of ownMovers) if (m.end > sh.dl) wBase += m.cost;
          for (const m of selectedMoves) if (m.end > sh.dl) wBase += m.cost;
          if (wBase + sh.cost <= cfg.maxMov + 1e-9) {
            let wWith = wBase;
            if (a.travel > sh.dl) wWith += cost;
            if (wWith + sh.cost > cfg.maxMov + 1e-9) pen += sh.val * sh.sev * 0.95;
          }
        }
        if (a.score - pen <= 0) continue;
      }
      used.add(p.id);
      if (a.pair) used.add(a.pair.id);
      movedIds.add(p.id);
      if (a.pair) movedIds.add(a.pair.id);
      claimed.add(key);
      paths.add(sq(a.firstX, a.firstY));
      if (a.pair) paths.add(key);
      if (cost > 0) {
        slotsLeft -= cost;
        selectedMoves.push({ end: a.travel, cost });
      }
      if (a.pair) {
        ownOrders[p.id] = { x: a.g.x, y: a.g.y, end: now + a.travel, cost: 1, free: false };
        ownOrders[a.pair.id] = { x: a.g.x, y: a.g.y, end: now + a.travel, cost: 1, free: false };
      } else {
        ownOrders[p.id] = { x: a.g.x, y: a.g.y, end: now + a.travel, cost, free: freeR };
      }
      lastMove[p.id] = { fx: p.x, fy: p.y, tx: a.g.x, ty: a.g.y };
      if (ty === 'K') kingOrdered = true;
      out.push({ id: p.id, x: a.g.x, y: a.g.y, append: false });
      if (a.pair) {
        out.push({ id: a.pair.id, x: a.g.x, y: a.g.y, append: false });
        lastMove[a.pair.id] = { fx: a.pair.x, fy: a.pair.y, tx: a.g.x, ty: a.g.y };
      }
    }

    // ---- active-change fallback: if the whole board has been motionless for >=11s,
    //      find one safe move that changes the position meaningfully (no oscillation).
    if (!out.length && quiet && now - lastIssueT >= 11500) {
      let best = null;
      for (const p of available) {
        if (p.type === 'A') continue;
        if (p.type === 'K' && !kingNeedsMove) continue;
        const ty = p.type, pv = mineValue(p);
        for (const g of api.legal(p.id)) {
          if (g.kind !== 'move' && g.kind !== 'cap') continue;
          const victim = board[sq(g.x, g.y)];
          if (victim && victim.side === side) continue;
          const deadId = victim && victim.side === enemy ? victim.id : -1;
          let travel;
          if (ty === 'H') travel = 2 * per.H;
          else if (ty === 'E') travel = Math.abs(g.x - p.x) * per.E;
          else if (ty === 'R' || ty === 'C') travel = distance(p, g) * per[ty];
          else travel = per[ty];
          const rr = exposure(p, g.x, g.y, travel, cool[ty], deadId);
          if (rr.risk > 0.16) continue;
          const cost = ty === 'S' ? 0.5 : 1;
          if (cost > slots0 + 1e-9) continue;
          let sc = (palDist(p.x, p.y, enemy) - palDist(g.x, g.y, enemy)) * 24
            + feature(p, g.x, g.y, travel, deadId) - feature(p, p.x, p.y, 0, -1) * 0.35
            - travel / unit * 3 - rr.risk * pv * 3;
          if (victim && victim.side === enemy) sc += worth(victim) * 0.8;
          if (ty === 'E' && p.star === 1 && (p.x === 2 || p.x === 6) && p.y === home) sc += 150;
          if (palace(g.x, g.y, side) && distance(g, kingPos) === 1 && ty !== 'K') sc -= 700;
          if (ty !== 'K' && (g.x === 4 && g.y === home + forward)) sc -= 500;
          const lm = lastMove[p.id];
          if (lm && lm.fx === g.x && lm.fy === g.y) sc -= 240;
          if (sc > 0 && (!best || sc > best.sc)) best = { p, g, sc, travel, cost, ty };
        }
      }
      if (best) {
        out.push({ id: best.p.id, x: best.g.x, y: best.g.y, append: false });
        lastMove[best.p.id] = { fx: best.p.x, fy: best.p.y, tx: best.g.x, ty: best.g.y };
        if (best.cost > 0) ownOrders[best.p.id] = { x: best.g.x, y: best.g.y, end: now + best.travel, cost: best.cost, free: false };
        else ownOrders[best.p.id] = { x: best.g.x, y: best.g.y, end: now + best.travel, cost: 0, free: true };
      }
    }

    if (out.length) {
      lastIssueT = now; cachedKey = '';
      return out.slice(0, 64);
    }
    if (quiet) { cachedKey = finger; cacheUntil = lastIssueT + 12000; }
    return [];
  }};
};
