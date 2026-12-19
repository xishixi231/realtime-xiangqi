/* zds2 — king hunter with a palace guard
 *
 * Two ideas drive it:
 *   1. When the enemy king commits to a one-cell move, its destination is public
 *      and it cannot change it.  A rook/horse sent to that square so that it
 *      arrives after the king lands (but before the king can leave again) eats it.
 *   2. The same trick works on any dangerous piece heading into our palace, and
 *      two pieces parked on high-coverage squares make the palace expensive to
 *      enter.  Cannons create the forcing checks and punish pieces in cooldown.
 *
 * Every duration is derived from api.cfg, so the same file works across the
 * full per-seed physics range.
 */
module.exports = function zds2Bot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const HOME_DEF = SIDE === 'r' ? 5 : 4;   // used only for a rough home test

  let openingDone = false;

  function idx(x, y) { return y * 9 + x; }
  function inB(x, y) { return x >= 0 && x < 9 && y >= 0 && y < 10; }
  function inPalace(s, x, y) {
    if (x < 3 || x > 5) return false;
    return s === 'r' ? (y >= 7 && y <= 9) : (y >= 0 && y <= 2);
  }
  function fwd(s) { return s === 'r' ? -1 : 1; }
  function md(a, b) { return Math.abs(a.x - b.x) + Math.abs(a.y - b.y); }
  function sign(v) { return v > 0 ? 1 : v < 0 ? -1 : 0; }
  function palaceDist(s, x, y) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const y0 = s === 'r' ? 7 : 0, y1 = s === 'r' ? 9 : 2;
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  }

  function blockers(board, fx, fy, tx, ty) {
    const dx = sign(tx - fx), dy = sign(ty - fy);
    let x = fx + dx, y = fy + dy, n = 0, guard = 0;
    while ((x !== tx || y !== ty) && guard++ < 12) {
      if (board[idx(x, y)]) n++;
      x += dx; y += dy;
    }
    return n;
  }

  function canHit(type, gx, gy, target, board, side, bondC, star) {
    const dx = target.x - gx, dy = target.y - gy;
    const adx = Math.abs(dx), ady = Math.abs(dy);
    if (!dx && !dy) return false;
    if (type === 'R') {
      if (dx && dy) return false;
      return blockers(board, gx, gy, target.x, target.y) === 0;
    }
    if (type === 'C') {
      if (dx && dy) return false;
      const n = blockers(board, gx, gy, target.x, target.y);
      return n === 1 || (bondC && n === 0);
    }
    if (type === 'H') {
      if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
      const lx = gx + (adx === 2 ? sign(dx) : 0);
      const ly = gy + (ady === 2 ? sign(dy) : 0);
      return !board[idx(lx, ly)];
    }
    if (type === 'E') {
      if (adx !== ady || adx < 1) return false;
      const n = (star || 1) + 1;
      if (adx !== n) return false;
      if ((star || 1) < 2 && (side === 'r' ? target.y < 5 : target.y > 4)) return false;
      for (let k = 1; k < n; k++) {
        if (board[idx(gx + sign(dx) * k, gy + sign(dy) * k)]) return false;
      }
      return true;
    }
    if (type === 'A') return inPalace(side, target.x, target.y) && adx === 1 && ady === 1;
    if (type === 'K') return adx + ady === 1;
    if (type === 'S') {
      if (dx === 0 && dy === fwd(side)) return true;
      const crossed = side === 'r' ? gy <= 4 : gy >= 5;
      return crossed && dy === 0 && adx === 1;
    }
    return false;
  }

  function perTile(api, type) {
    const base = api.cfg.types[type] || { spd: 1, cd: 1 };
    return api.cfg.moveMs * base.spd;
  }
  function myCd(api, p) {
    const r = api.rate(p.type) || { spd: 1, cd: 1 };
    return api.cfg.moveMs * api.cfg.cdRatio * r.cd;
  }
  function travel(api, p, g) {
    const per = perTile(api, p.type);
    if (p.type === 'H') return per * 2;
    if (p.type === 'E') return per * ((p.star || 1) + 1);
    if (p.type === 'R' || p.type === 'C') {
      return per * (Math.abs(g.x - p.x) + Math.abs(g.y - p.y));
    }
    return per;
  }

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];
      const king = mine.find(p => p.type === 'K') || null;
      const foeKing = foes.find(p => p.type === 'K') || null;
      if (!king || !foeKing) return [];

      const bonds = api.bonds() || {};
      const bondC = !!bonds.C;

      const board = new Array(90).fill(null);
      for (const p of mine) if (!p.moving) board[idx(p.x, p.y)] = p;
      for (const p of foes) if (!p.moving) board[idx(p.x, p.y)] = p;

      /* ---------- infer the opponent's palace bonds from public positions ---------- */
      const foeBond = { A: false, E: false, R: false, H: false, C: false, EStar: 0 };
      for (const p of foes) {
        if (p.moving) continue;
        if (!(p.type in foeBond)) continue;
        if (inPalace(FOE, p.x, p.y)) {
          foeBond[p.type] = true;
          if (p.type === 'E' && p.star > foeBond.EStar) foeBond.EStar = p.star;
        }
      }
      function foeSpd(type) {
        const base = api.cfg.types[type];
        if (foeBond.H && type === 'R') return api.cfg.types.H.spd;
        if (foeBond.H && type === 'H') return api.cfg.types.R.spd;
        if (type === 'E' && foeBond.E) return [0.70, 0.70, 0.58, 0.46][foeBond.EStar] || 0.70;
        return base.spd;
      }
      function foeCdMul(type) {
        if (foeBond.H && type === 'R') return api.cfg.types.H.cd;
        if (foeBond.H && type === 'H') return api.cfg.types.R.cd;
        return api.cfg.types[type].cd;
      }

      /* ---------- threat maps anchored in the current snapshot ---------- */
      const danger = new Array(90).fill(0);
      const reach = new Array(90).fill(0);
      const foeLegal = {};
      const kingIdx = idx(king.x, king.y);
      let checkers = 0;
      for (const f of foes) {
        const ls = api.legal(f.id);
        foeLegal[f.id] = ls;
        if (f.moving || f.busy || t < f.cdEnd) continue;
        for (const g of ls) {
          const k = idx(g.x, g.y);
          reach[k]++;
          if (g.kind === 'cap' || g.kind === 'fire' || g.kind === 'shoot') {
            danger[k]++;
            if (g.x === king.x && g.y === king.y) checkers++;
          }
        }
      }

      /* ---------- enemy cannon screens ---------- */
      /* A stationary cannon on the king's file/rank with zero or one blocker can
         fire at the king (zero only with the direct-fire bond).  A body on the
         line removes the threat without moving the king. */
      const screen = new Array(90).fill(0);
      for (const f of foes) {
        if (f.type !== 'C' || !f.ammo || f.moving || f.busy) continue;
        if (f.x !== king.x && f.y !== king.y) continue;
        const n = blockers(board, f.x, f.y, king.x, king.y);
        if (n > 1) continue;
        if (n === 0 && !foeBond.C) continue;
        const dx = sign(king.x - f.x), dy = sign(king.y - f.y);
        let x = f.x + dx, y = f.y + dy, guard = 0;
        while ((x !== king.x || y !== king.y) && guard++ < 12) {
          screen[idx(x, y)] = 1;
          x += dx; y += dy;
        }
      }

      /* ---------- minimum enemy arrival time to a square ---------- */
      function etaTo(gx, gy) {
        let best = 1e9, cnt = 0;
        const gi = idx(gx, gy);
        if (danger[gi] || reach[gi]) { best = 0; cnt = 1; }
        for (const f of foes) {
          const per = api.cfg.moveMs * foeSpd(f.type);
          const cd = api.cfg.moveMs * api.cfg.cdRatio * foeCdMul(f.type);
          const cdLeft = f.cdEnd > t ? f.cdEnd - t : 0;
          let e = 1e9;
          if (f.moving) {
            const land = f.moving.t1 > t ? f.moving.t1 - t : 0;
            if (f.moving.x === gx && f.moving.y === gy) e = land;
            else {
              const dx = Math.abs(f.moving.x - gx), dy = Math.abs(f.moving.y - gy);
              let w;
              if (f.type === 'R' || f.type === 'C') w = per * (dx + dy);
              else if (f.type === 'H') w = per * 2;
              else if (f.type === 'E') w = per * ((f.star || 1) + 1);
              else w = per * Math.max(1, dx + dy);
              e = land + cd + w;
            }
          } else {
            const dx = Math.abs(f.x - gx), dy = Math.abs(f.y - gy);
            let w = 1e9;
            if (f.type === 'R') {
              if (!dx || !dy) w = blockers(board, f.x, f.y, gx, gy) ? 1e9 : per * (dx + dy);
            } else if (f.type === 'C') {
              if (!f.busy && f.ammo && (!dx || !dy)) {
                const n = blockers(board, f.x, f.y, gx, gy);
                if (n === 1 || (foeBond.C && n === 0)) w = 0;
                else if (n > 1) w = per * (dx + dy);
              } else w = per * 2 + api.cfg.reloadMs;
            } else if (f.type === 'H') {
              w = per * 2;
            } else if (f.type === 'E') {
              w = per * ((f.star || 1) + 1);
            } else {
              w = per * Math.max(1, dx + dy);
            }
            e = cdLeft + w;
          }
          if (e < best) best = e;
          if (e < 12000) cnt++;
        }
        return { eta: best, n: cnt };
      }

      /* ---------- guard design ---------- */
      /* How many palace squares can this piece capture into from (x,y)? */
      function coverage(type, x, y, star) {
        let n = 0;
        const ys = SIDE === 'r' ? [7, 8, 9] : [0, 1, 2];
        for (let yi = 0; yi < 3; yi++) {
          const ty = ys[yi];
          for (let tx = 3; tx <= 5; tx++) {
            if (tx === x && ty === y) continue;
            if (canHit(type, x, y, { x: tx, y: ty }, board, SIDE, bondC, star)) n++;
          }
        }
        return n;
      }
      /* Two designated hunters give us a real attack instead of letting every
         piece drift toward the palace.  The remaining rook/horse become guards. */
      const horses = mine.filter(p => p.type === 'H').sort((a, b) => a.id - b.id);
      const rooks = mine.filter(p => p.type === 'R').sort((a, b) => a.id - b.id);
      const attackerIds = {};
      if (horses.length) attackerIds[horses[0].id] = 'H';
      if (rooks.length) attackerIds[rooks[0].id] = 'R';
      /* If the designated hunter died, the next one takes over. */
      if (!horses.length && !rooks.length) {
        for (const p of mine) {
          if (p.type === 'C' || p.type === 'E') { attackerIds[p.id] = p.type; break; }
        }
      }
      /* The other rook/horse are the mobile palace guard. */
      const mobileGuards = [];
      if (horses[1]) mobileGuards.push(horses[1]);
      if (rooks[1]) mobileGuards.push(rooks[1]);

      const guardPool = [];
      for (const p of mine) {
        if (p.type === 'K' || p.type === 'S' || attackerIds[p.id]) continue;
        const cov = coverage(p.type, p.x, p.y, p.star);
        guardPool.push({
          id: p.id,
          score: cov * 14 - palaceDist(SIDE, p.x, p.y) * 5 +
            (p.type === 'R' || p.type === 'H' ? 8 : 0)
        });
      }
      guardPool.sort((a, b) => b.score - a.score);
      const guardIds = {};
      for (const p of mobileGuards) guardIds[p.id] = 2;
      for (let i = 0; i < Math.min(2, guardPool.length); i++) {
        if (!guardIds[guardPool[i].id]) guardIds[guardPool[i].id] = guardPool[i].score;
      }

      /* Preferred cannon nest: centre of our palace, on the enemy king's file.
         From there the palace bond turns the cannon into a long-range sniper. */
      const sniperGx = foeKing.x >= 3 && foeKing.x <= 5 ? foeKing.x : 4;
      const homeY = SIDE === 'r' ? 7 : 2;

      /* ---------- enemy pressure on our palace ---------- */
      let intruder = null, intruderD = 99;
      for (const f of foes) {
        if (f.type === 'K') continue;
        const pd = palaceDist(SIDE, f.x, f.y);
        if (pd < intruderD) { intruderD = pd; intruder = f; }
      }
      const defcon = intruderD <= 1 ? 2 : (intruderD <= 3 ? 1 : 0);
      const homeDefenders = mine.filter(p =>
        p.type !== 'K' && p.type !== 'S' &&
        palaceDist(SIDE, p.x, p.y) <= 2).length;

      /* ---------- legal/idle ---------- */
      const idle = [];
      for (const p of mine) {
        if (p.moving || p.busy || p.q || t < p.cdEnd) continue;
        idle.push(p);
      }
      const movingNow = mine.reduce((n, p) => n + (p.moving ? 1 : 0), 0);
      let slots = Math.max(0, (api.cfg.maxMov || 3) - movingNow);

      const kingNow = etaTo(king.x, king.y);
      const shotAtKing = api.shots.some(s => s.side === FOE && s.x === king.x && s.y === king.y);
      const kingThreat = danger[kingIdx] || checkers || shotAtKing;
      const kingSoon = kingNow.eta < 12000 || shotAtKing;
      const kingCd = myCd(api, king);
      const reserve = (kingThreat || kingSoon) && slots > 0 ? 1 : 0;

      const orders = [];
      const used = {};
      function take(p, x, y, prio) {
        if (!p || used[p.id]) return false;
        if (orders.length >= 64) return false;
        used[p.id] = 1;
        orders.push({ id: p.id, x, y, append: false, prio });
        return true;
      }

      /* ================= 1. king escape ================= */
      if (kingThreat || kingSoon) {
        const moves = api.legal(king.id);
        let best = null;
        for (const g of moves) {
          const e = etaTo(g.x, g.y);
          const shot = api.shots.some(s => s.side === FOE && s.x === g.x && s.y === g.y) ? 1 : 0;
          let s = Math.min(e.eta, 32000) * 10 - e.n * 1700 - shot * 60000;
          if (inPalace(SIDE, g.x, g.y)) s += 250;
          let covered = 0;
          for (const d of mine) {
            if (d.id === king.id || d.moving || d.busy) continue;
            if (d.type === 'K') continue;
            if (canHit(d.type, d.x, d.y, { x: g.x, y: g.y }, board, SIDE, bondC, d.star)) covered++;
          }
          s += covered * 1200;
          for (const d of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = g.x + d[0], ny = g.y + d[1];
            if (!inPalace(SIDE, nx, ny)) continue;
            if (board[idx(nx, ny)]) continue;
            if (danger[idx(nx, ny)] || reach[idx(nx, ny)]) continue;
            s += 800;
          }
          if (!best || s > best.s) best = { g, s, e };
        }
        if (best && (kingThreat || best.e.eta > kingNow.eta + 2200)) {
          take(king, best.g.x, best.g.y, 200);
        }
      }

      /* ================= 2. capture the enemy king ================= */
      for (const p of idle) {
        if (used[p.id]) continue;
        for (const g of api.legal(p.id)) {
          if (g.kind !== 'cap') continue;
          const v = api.at(g.x, g.y);
          if (v && v.type === 'K') { take(p, g.x, g.y, 300); break; }
        }
      }

      /* ================= 3. kill an immediate checker / palace intruder ================= */
      const urgent = [];
      for (const p of idle) {
        if (used[p.id]) continue;
        if (p.type === 'A' && !inPalace(SIDE, p.x, p.y)) continue;
        const base = api.value(p.type, p.star);
        for (const g of api.legal(p.id)) {
          if (g.kind !== 'cap') continue;
          const v = api.at(g.x, g.y);
          if (!v) continue;
          if (p.type === 'A' && !inPalace(SIDE, g.x, g.y)) continue;
          const vp = palaceDist(SIDE, v.x, v.y);
          let s = api.value(v.type, v.star) * 1.1;
          let urgentFlag = false;
          if (vp <= 4) s += (5 - vp) * 900;
          if (vp <= 1) { s += 4500; urgentFlag = true; }
          const legalFoe = foeLegal[v.id] || [];
          for (const z of legalFoe) {
            if (z.x === king.x && z.y === king.y) { s += 7000; urgentFlag = true; break; }
          }
          if (v.type === 'A' && inPalace(FOE, v.x, v.y)) s += 1500;
            if (v.type === 'C') s += 200;
            if (attackerIds[p.id]) s += 220;
          if (g.kind === 'cap') {
            const e = etaTo(g.x, g.y);
            if (e.eta < myCd(api, p) + 600) {
              const vv = api.value(v.type, v.star);
              s -= base * (vv >= base * 0.9 ? 0.2 : 1.1);
            }
          }
          urgent.push({ p, g, s, urgent: urgentFlag });
        }
      }
      urgent.sort((a, b) => b.s - a.s);
      for (const a of urgent) {
        if (slots <= reserve) break;
        if (!a.urgent && a.s < 2500) continue;
        if (used[a.p.id]) continue;
        take(a.p, a.g.x, a.g.y, 180);
        slots--;
      }

      /* ================= 4. intercept a moving enemy before it lands ================= */
      /* Focus on pieces whose destination is inside or next to our palace. */
      const movingFoes = foes.filter(f => f.moving);
      movingFoes.sort((a, b) => {
        const da = palaceDist(SIDE, a.moving.x, a.moving.y);
        const db = palaceDist(SIDE, b.moving.x, b.moving.y);
        return da - db;
      });
      for (const f of movingFoes) {
        if (slots <= reserve) break;
        const dest = f.moving;
        const pd = palaceDist(SIDE, dest.x, dest.y);
        if (pd > 3 && !(f.type === 'R' || f.type === 'C')) continue;
        const land = f.moving.t1;
        const victimCd = api.cfg.moveMs * api.cfg.cdRatio * foeCdMul(f.type);
        let cand = null;
        for (const p of idle) {
          if (used[p.id] || p.type === 'C' || p.type === 'K' || p.type === 'E') continue;
          const ls = api.legal(p.id);
          let ok = false;
          for (const g of ls) {
            if (g.x === dest.x && g.y === dest.y && g.kind === 'move') { ok = true; break; }
          }
          if (!ok) continue;
          const arr = t + travel(api, p, dest);
          if (arr < land + 220) continue;
          if (arr > land + victimCd + 5000) continue;
          let s = api.value(f.type, f.star) * 2 + (4 - pd) * 1200;
          if (arr <= land + victimCd + 500) s += 2500;
          if (!cand || s > cand.s) cand = { p, s, arr };
        }
        if (cand) {
          take(cand.p, dest.x, dest.y, 190);
          slots--;
        }
      }

      /* ================= 5. intercept the enemy king's committed move ================= */
      if (foeKing.moving) {
        const dest = foeKing.moving, land = foeKing.moving.t1;
        const kingCdMs = api.cfg.moveMs * api.cfg.cdRatio * (api.cfg.types.K.cd || 1.6);
        const cand = [];
        for (const p of idle) {
          if (used[p.id] || p.type === 'K' || p.type === 'C' || p.type === 'E') continue;
          const ls = api.legal(p.id);
          let ok = false;
          for (const g of ls) {
            if (g.x === dest.x && g.y === dest.y && g.kind === 'move') { ok = true; break; }
          }
          if (!ok) continue;
          const arr = t + travel(api, p, dest);
          if (arr < land + 240) continue;
          if (arr > land + kingCdMs + 15000) continue;
          const late = Math.max(0, arr - (land + kingCdMs));
          const s = (arr <= land + kingCdMs + 800 ? 30000 : Math.max(0, 14000 - late / 6))
            - md(p, dest) * 8;
          cand.push({ p, s });
        }
        cand.sort((a, b) => b.s - a.s);
        for (const c of cand) {
          if (slots <= reserve) break;
          take(c.p, dest.x, dest.y, 170);
          slots--;
        }
      }

      /* ================= 6. cannon fire ================= */
      if (slots > reserve) {
        for (const p of idle) {
          if (p.type !== 'C' || !p.ammo || used[p.id]) continue;
          let best = null;
          for (const g of api.legal(p.id)) {
            if (g.kind !== 'fire' && g.kind !== 'shoot') continue;
            const v = api.at(g.x, g.y);
            if (!v) continue;
            const dist = Math.abs(g.x - p.x) + Math.abs(g.y - p.y);
            const flight = dist * perTile(api, 'C') / (api.cfg.shotSpeed || 2.5);
            const canDodge = v.cdEnd <= t + flight + 180;
            let s = 0;
            if (v.type === 'K') {
              /* A shot that cannot arrive before the king can move is not a
                 guaranteed kill, but it is still a forcing check. */
              s = 7000 + (canDodge ? 0 : 6000);
            } else if (v.type === 'A' && inPalace(FOE, v.x, v.y)) {
              s = 2200 + (canDodge ? 0 : 1800);
            } else if (!canDodge) {
              s = api.value(v.type, v.star) * 1.4 + 1800;
            } else {
              s = -9999;  // an idle target will simply step aside
            }
            if (v.type !== 'K' && palaceDist(SIDE, v.x, v.y) <= 2) s += 1200;
            if (!best || s > best.s) best = { g, s };
          }
          if (best && best.s > -100) {
            take(p, best.g.x, best.g.y, 90 + Math.min(20, best.s / 1000));
            slots--;
          }
        }
      }

      /* ================= 7. forcing checks and normal captures ================= */
      const acts = [];
      for (const p of idle) {
        if (used[p.id]) continue;
        const base = api.value(p.type, p.star);
        const cd = myCd(api, p);
        const ls = api.legal(p.id);
        for (const g of ls) {
          if (g.kind === 'cap') {
            const v = api.at(g.x, g.y);
            if (!v || v.type === 'K') continue;
            if (p.type === 'A' && !inPalace(SIDE, g.x, g.y)) continue;
            let s = api.value(v.type, v.star) * 1.0;
            if (v.type === 'A' && inPalace(FOE, v.x, v.y)) s += 1400;
            if (v.type === 'C') s += 260;
            if (attackerIds[p.id]) s += 180;
            const vp = palaceDist(SIDE, v.x, v.y);
            if (vp <= 4) s += (5 - vp) * 700;
            if (g.kind === 'cap') {
              const e = etaTo(g.x, g.y);
              if (e.eta < cd + 600) {
                const vv = api.value(v.type, v.star);
                s -= base * (vv >= base * 0.9 ? 0.2 : 1.0);
              }
            }
            acts.push({ p, g, s, tag: 'cap' });
          } else if (g.kind === 'move') {
            if (api.at(g.x, g.y)) continue;
            const b2 = board.slice();
            if (b2[idx(p.x, p.y)] === p) b2[idx(p.x, p.y)] = null;
            b2[idx(g.x, g.y)] = p;
            const bc = bondC || (p.type === 'C' && inPalace(SIDE, g.x, g.y));
            let s = 0;
            if (canHit(p.type, g.x, g.y, foeKing, b2, SIDE, bc, p.star)) {
              s += 6000;
              const e = etaTo(g.x, g.y);
              if (e.eta < cd + 800) s -= base * 1.1;
            }
            const d0 = md(p, foeKing), d1 = md(g, foeKing);
            const isAtk = !!attackerIds[p.id];
            if (p.type !== 'C') s += (d0 - d1) * (isAtk ? 62 : 16);
            if (isAtk && p.type === 'H') s += 20;
            if (inPalace(FOE, g.x, g.y)) s += 180;
            if (p.type === 'R' || p.type === 'H') s += 25;

            /* Landing safety: a moving piece is immune, but it is a free meal
               during its post-landing cooldown.  This is the main reason a
               greedy attacker loses the material race. */
            const landEta = etaTo(g.x, g.y);
            const curDanger = danger[idx(p.x, p.y)] || reach[idx(p.x, p.y)];
            if (danger[idx(g.x, g.y)]) s -= base * 1.8;
            else if (landEta.eta < cd + 900) s -= base * 1.05;
            else if (landEta.eta < 12000) s -= base * 0.28;
            if (curDanger) s += base * 0.55;
            if (p.type === 'A' && !inPalace(SIDE, g.x, g.y)) s -= 5000;
            if (screen[idx(g.x, g.y)]) s += 2600;

            /* stay on a useful guard square if we are one of the defenders */
            if (guardIds[p.id]) {
              const pd0 = palaceDist(SIDE, p.x, p.y);
              const pd1 = palaceDist(SIDE, g.x, g.y);
              if (pd1 > 3 && !(canHit(p.type, g.x, g.y, foeKing, b2, SIDE, bc, p.star))) {
                s -= 1800;
              }
              const cov0 = coverage(p.type, p.x, p.y, p.star);
              const cov = coverage(p.type, g.x, g.y, p.star);
              s += (cov - cov0) * 160;
              if (pd1 > pd0) s -= (pd1 - pd0) * 180;
              if (cov >= cov0 && pd1 <= 2) s += 30;
            }
            acts.push({ p, g, s, tag: 'move' });
          }
        }
      }

      /* ================= 8. cannon positioning / opening ================= */
      for (const p of idle) {
        if (p.type !== 'C' || used[p.id]) continue;
        const atNest = p.x === sniperGx && p.y === homeY;
        for (const g of api.legal(p.id)) {
          if (g.kind !== 'move' || api.at(g.x, g.y)) continue;
          /* Once the palace bond is up, only move a cannon if it is going to
             the nest or back into the palace.  Wandering cannons are just
             expensive targets and they eat a concurrency slot for seconds. */
          if (bondC && !inPalace(SIDE, g.x, g.y)) continue;
          if (atNest) continue;
          let s = -700;
          if (g.x === sniperGx && g.y === homeY) s += 1400;
          else if (inPalace(SIDE, g.x, g.y)) s += 500;
          const le = etaTo(g.x, g.y);
          if (danger[idx(g.x, g.y)]) s -= 1200;
          else if (le.eta < 5000) s -= 500;
          if (!p.ammo) {
            const pads = api.pads(SIDE);
            let d0 = 99, d1 = 99;
            for (const q of pads) { d0 = Math.min(d0, md(p, q)); d1 = Math.min(d1, md(g, q)); }
            s += (d0 - d1) * 35;
            if (d1 === 0) s += 400;
          }
          acts.push({ p, g, s, tag: 'move' });
        }
      }

      /* ================= 9. guards and ordinary positioning ================= */
      for (const p of idle) {
        if (used[p.id] || p.type === 'C' || p.type === 'K') continue;
        for (const g of api.legal(p.id)) {
          if (g.kind !== 'move' || api.at(g.x, g.y)) continue;
          let s = 0;
          const pd0 = palaceDist(SIDE, p.x, p.y), pd1 = palaceDist(SIDE, g.x, g.y);
          const cov = coverage(p.type, g.x, g.y, p.star);
          if (homeDefenders < 2 || defcon >= 1) {
            s += (pd0 - pd1) * 25 + cov * 110;
          } else {
            s += (pd0 - pd1) * 5 + cov * 20;
          }
          if (p.type === 'A' && !inPalace(SIDE, g.x, g.y)) s -= 2000;
          if (screen[idx(g.x, g.y)]) s += 1600;
          const le = etaTo(g.x, g.y);
          if (danger[idx(g.x, g.y)]) s -= 900;
          else if (le.eta < 6000) s -= 350;
          if (s > 0) acts.push({ p, g, s, tag: 'move' });
        }
      }

      /* ================= 10. pick actions ================= */
      acts.sort((a, b) => b.s - a.s);
      for (const a of acts) {
        if (slots <= reserve) break;
        if (orders.length >= 64) break;
        if (used[a.p.id]) continue;
        if (a.p.type === 'K' && (danger[idx(a.g.x, a.g.y)] || reach[idx(a.g.x, a.g.y)])) continue;
        if (a.p.type === 'A' && !inPalace(SIDE, a.g.x, a.g.y)) continue;
        if (a.s < 20 && !attackerIds[a.p.id]) continue;
        take(a.p, a.g.x, a.g.y, 10 + Math.min(30, a.s / 1000));
        slots--;
      }

      return orders;
    }
  };
};
