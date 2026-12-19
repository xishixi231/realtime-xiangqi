module.exports = function gemini4Bot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';

  const MP0 = SIDE === 'r' ? 7 : 0, MP1 = SIDE === 'r' ? 9 : 2;
  const FP0 = SIDE === 'r' ? 0 : 7, FP1 = SIDE === 'r' ? 2 : 9;
  const ESPD = [0.70, 0.70, 0.58, 0.46];
  const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const TIX = { R: 0, H: 1, C: 2, E: 3, A: 4, K: 5, S: 6 };
  const INF = 1e9;

  const ix = (x, y) => y * 9 + x;
  const inB = (x, y) => x >= 0 && x <= 8 && y >= 0 && y <= 9;
  const inPal = (x, y, y0, y1) => x >= 3 && x <= 5 && y >= y0 && y <= y1;
  const DIRS = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const JUMPS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

  const _dang = new Float64Array(90);
  const _occ = new Array(90);
  const _screen = new Uint8Array(90);
  const _hit = new Int16Array(90 * 7);
  const FPSQ = [];
  for (let yy = FP0; yy <= FP1; yy++) for (let xx = 3; xx <= 5; xx++) FPSQ.push(xx + yy * 9);

  function fpalDist(x, y) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < FP0 ? FP0 - y : (y > FP1 ? y - FP1 : 0);
    return dx + dy;
  }

  function mpalDist(x, y) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < MP0 ? MP0 - y : (y > MP1 ? y - MP1 : 0);
    return dx + dy;
  }

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg || {};
      const MM = cfg.moveMs || 5000;
      const CDR = cfg.cdRatio != null ? cfg.cdRatio : 0.8;
      const MAXMOV = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;
      const RELOAD = cfg.reloadMs || 3000;
      const POLICY = cfg.policy || 'later';
      const INTERCEPT = cfg.intercept !== false;

      const mine = api.mine();
      const foes = api.foes();
      let myK = null, foeK = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foes[i];
      if (!myK) return [];

      // 1. Speed & Cooldown tables for both sides
      const myPer = {}, myCd = {};
      const myBonds = api.bonds() || {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const r = api.rate(ty) || { spd: 1, cd: 1 };
        myPer[ty] = MM * r.spd;
        myCd[ty] = MM * CDR * r.cd;
      }

      const fb = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) continue;
        if (!inPal(f.x, f.y, FP0, FP1)) continue;
        if (f.type in fb) {
          fb[f.type] = 1;
          if (f.type === 'E' && f.star > fb.EStar) fb.EStar = f.star;
        }
      }
      const fPer = {}, fCd = {};
      const baseTypes = cfg.types || {
        R: { spd: 0.55, cd: 1.00 },
        H: { spd: 0.85, cd: 0.45 },
        C: { spd: 0.80, cd: 1.00 },
        E: { spd: 1.00, cd: 1.20 },
        A: { spd: 1.05, cd: 1.00 },
        K: { spd: 1.30, cd: 1.60 },
        S: { spd: 1.40, cd: 0.85 }
      };
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const b = baseTypes[ty] || { spd: 1, cd: 1 };
        fPer[ty] = MM * b.spd;
        fCd[ty] = MM * CDR * b.cd;
      }
      if (fb.H) {
        const a1 = fPer.R, a2 = fCd.R;
        fPer.R = fPer.H; fCd.R = fCd.H;
        fPer.H = a1; fCd.H = a2;
      }
      if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.EStar || 1))];

      // 2. Build occupancy board
      const occ = _occ;
      occ.fill(null);
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) occ[ix(p.x, p.y)] = p;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) occ[ix(f.x, f.y)] = f;
      }
      _hit.fill(-1);

      const V = (p) => api.value(p.type, p.star);

      const lineBlockers = (fx, fy, tx, ty) => {
        const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (occ[ix(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      };

      // 3. Build Foe Danger Map (dang[k] = earliest time enemy captures square k)
      const dang = _dang;
      dang.fill(INF);

      function mark(x, y, e) {
        if (x < 0 || x > 8 || y < 0 || y > 9) return;
        const k = y * 9 + x;
        if (e < dang[k]) dang[k] = e;
      }

      function spread(f, fx, fy, base) {
        const ty = f.type, per = fPer[ty], st = f.star || 1;
        if (ty === 'R') {
          for (let d4 = 0; d4 < 4; d4++) {
            const dx = DIRS[d4][0], dy = DIRS[d4][1];
            let x = fx + dx, y = fy + dy, d = 0;
            while (inB(x, y) && d < 10) {
              d++;
              mark(x, y, base + d * per);
              if (occ[ix(x, y)]) break;
              x += dx; y += dy;
            }
          }
        } else if (ty === 'C') {
          const need = fb.C ? 0 : 1;
          const rw = f.ammo ? 0 : RELOAD * 0.55;
          for (let d4 = 0; d4 < 4; d4++) {
            const dx = DIRS[d4][0], dy = DIRS[d4][1];
            let x = fx + dx, y = fy + dy, d = 0, cnt = 0;
            while (inB(x, y) && d < 10) {
              d++;
              if (cnt === need || (fb.C && cnt === 1)) {
                mark(x, y, base + rw + d * per / SHOT);
              }
              if (occ[ix(x, y)]) cnt++;
              if (cnt > 1) break;
              x += dx; y += dy;
            }
          }
        } else if (ty === 'H') {
          for (let j = 0; j < 8; j++) {
            const dx = JUMPS[j][0], dy = JUMPS[j][1];
            const nx = fx + dx, ny = fy + dy;
            if (!inB(nx, ny)) continue;
            const lx = fx + (dx === 2 ? 1 : dx === -2 ? -1 : 0);
            const ly = fy + (dy === 2 ? 1 : dy === -2 ? -1 : 0);
            if (occ[ix(lx, ly)]) continue;
            mark(nx, ny, base + 2 * per);
          }
        } else if (ty === 'E') {
          const n = st + 1;
          for (let j = 0; j < 4; j++) {
            const dx = DIAG[j][0], dy = DIAG[j][1];
            const nx = fx + dx * n, ny = fy + dy * n;
            if (!inB(nx, ny)) continue;
            if (st < 2) {
              const cross = FOE === 'b' ? ny >= 5 : ny <= 4;
              if (cross) continue;
            }
            let ok = true;
            for (let k2 = 1; k2 < n; k2++) {
              if (occ[ix(fx + dx * k2, fy + dy * k2)]) { ok = false; break; }
            }
            if (ok) mark(nx, ny, base + n * per);
          }
        } else if (ty === 'S') {
          const d = FOE === 'r' ? -1 : 1;
          mark(fx, fy + d, base + per);
          const crossed = FOE === 'r' ? fy <= 4 : fy >= 5;
          if (crossed) {
            mark(fx - 1, fy, base + per);
            mark(fx + 1, fy, base + per);
          }
        } else if (ty === 'A') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + DIAG[j][0], ny = fy + DIAG[j][1];
            if (inPal(nx, ny, FP0, FP1)) mark(nx, ny, base + per);
          }
        } else if (ty === 'K') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + DIRS[j][0], ny = fy + DIRS[j][1];
            if (inPal(nx, ny, FP0, FP1)) mark(nx, ny, base + per);
          }
        }
      }

      const movingFoes = [];
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) {
          movingFoes.push(f);
          const rem = Math.max(0, f.moving.t1 - t);
          mark(f.moving.x, f.moving.y, rem);
          spread(f, f.moving.x, f.moving.y, rem + fCd[f.type]);
        } else {
          const base = f.busy ? (fCd[f.type] * 0.65) : Math.max(0, f.cdEnd - t);
          spread(f, f.x, f.y, base);
        }
      }

      // Incoming flying shots
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE) continue;
        const e = sh.t1 - t;
        if (e > 0) mark(sh.x, sh.y, e);
      }

      // 4. Idle pieces (exclude queued pieces p.q > 0!) & Concurrency Slots
      const idle = [];
      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving) { movingNow++; continue; }
        if (p.busy || p.q || t < p.cdEnd) continue;
        idle.push(p);
      }
      const slots = Math.max(0, MAXMOV - movingNow);

      function freeAt(p) {
        if (p.moving) return p.moving.t1 + fCd[p.type];
        return p.cdEnd > t ? p.cdEnd : t;
      }

      function arrTime(p, g) {
        const ty = p.type;
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (ty === 'C' && (g.kind === 'fire' || g.kind === 'shoot')) {
          return Math.max(1, dx + dy) * myPer.C / SHOT;
        }
        if (ty === 'R' || ty === 'C') return (dx + dy) * myPer[ty];
        if (ty === 'H') return 2 * myPer.H;
        if (ty === 'E') return dx * myPer.E;
        return myPer[ty];
      }

      function canHit(ty, gx, gy, tx, ty2, side) {
        const dx = tx - gx, dy = ty2 - gy;
        if (!dx && !dy) return false;
        const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
        if (ty === 'R') {
          if (dx && dy) return false;
          return lineBlockers(gx, gy, tx, ty2) === 0;
        }
        if (ty === 'C') {
          if (dx && dy) return false;
          const b = lineBlockers(gx, gy, tx, ty2);
          const hasDir = side === SIDE ? !!myBonds.C : !!fb.C;
          return b === 1 || (hasDir && b === 0);
        }
        if (ty === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[ix(lx, ly)];
        }
        if (ty === 'S') {
          const d = side === 'r' ? -1 : 1;
          if (dx === 0 && dy === d) return true;
          const crossed = side === 'r' ? gy <= 4 : gy >= 5;
          return crossed && ady === 0 && adx === 1;
        }
        return false;
      }

      function hitsFrom(ty, gx, gy) {
        const hk = ix(gx, gy) * 7 + TIX[ty];
        const cached = _hit[hk];
        if (cached >= 0) return cached;
        let n = 0;
        for (let q = 0; q < FPSQ.length; q++) {
          const k = FPSQ[q];
          if (canHit(ty, gx, gy, k % 9, (k / 9) | 0, SIDE)) n++;
        }
        _hit[hk] = n;
        return n;
      }

      function canFoeCounterClash(victim, px, py) {
        if (!INTERCEPT || POLICY !== 'later') return false;
        if (Math.abs(victim.x - px) + Math.abs(victim.y - py) !== 1) return false;
        const vty = victim.type;
        if (vty === 'R' || vty === 'C') return true;
        if (vty === 'K') return inPal(px, py, FP0, FP1);
        if (vty === 'S') {
          const fd = FOE === 'r' ? -1 : 1;
          if (px === victim.x && py === victim.y + fd) return true;
          const crossed = FOE === 'r' ? victim.y <= 4 : victim.y >= 5;
          if (crossed && py === victim.y && Math.abs(px - victim.x) === 1) return true;
          return false;
        }
        return false;
      }

      // 5. Global Situation: Material, Time, Intruders, Cannon Screens
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].type !== 'K') myMat += V(mine[i]);
      for (let i = 0; i < foes.length; i++) if (foes[i].type !== 'K') foeMat += V(foes[i]);
      const maxMs = cfg.maxMs || 600000;
      const frac = t / maxMs;
      const lead = myMat - foeMat;
      const protect = lead > 900 && frac > 0.75;

      let intruder = null, intruderD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = mpalDist(f.x, f.y);
        if (d < intruderD || (d === intruderD && intruder && V(f) > V(intruder))) {
          intruderD = d;
          intruder = f;
        }
      }

      const screen = _screen;
      screen.fill(0);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'C' || !f.ammo || f.moving) continue;
        if (f.y !== myK.y && f.x !== myK.x) continue;
        if (lineBlockers(f.x, f.y, myK.x, myK.y) > 1) continue;
        const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
        const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
        let x = f.x + dx, y = f.y + dy, g = 0;
        while ((x !== myK.x || y !== myK.y) && g++ < 10) {
          screen[ix(x, y)] = 1;
          x += dx; y += dy;
        }
      }

      const foeGuard = [];
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type === 'A' && !f.moving && inPal(f.x, f.y, FP0, FP1)) foeGuard.push(f);
      }
      let myGuardN = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'A' && !p.moving && inPal(p.x, p.y, MP0, MP1)) myGuardN++;
      }

      // 5a. Clash Counter-Kill opportunities
      const clashDst = {};
      if (INTERCEPT && POLICY === 'later') {
        for (let i = 0; i < movingFoes.length; i++) {
          const f = movingFoes[i];
          const tx = f.moving.x, ty = f.moving.y;
          const v = occ[ix(tx, ty)];
          if (!v || v.side !== SIDE || v.type === 'K') continue;
          const ax = f.x, ay = f.y;
          const adx = Math.abs(tx - ax), ady = Math.abs(ty - ay);
          if (adx + ady !== 1) continue;
          clashDst[ix(tx, ty)] = { from: { x: ax, y: ay }, foe: f };
        }
      }

      // 6. Score Candidate Actions
      const acts = [];
      const kingDanger = dang[ix(myK.x, myK.y)];

      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        const ty = p.type;
        const base = V(p);
        const isK = ty === 'K';
        const myCool = myCd[ty];
        const curK = ix(p.x, p.y);
        const curD = dang[curK];
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const gk = ix(g.x, g.y);
          const arr = arrTime(p, g);
          const landT = t + arr;
          const isFire = (g.kind === 'fire' || g.kind === 'shoot');
          const margin = isFire ? (curD - arr) : (dang[gk] - arr);

          // ---- A. Clash Counter-Kill ----
          const swap = clashDst[curK];
          if (!isFire && swap && swap.from.x === g.x && swap.from.y === g.y && ty !== 'A') {
            const fv = V(swap.foe);
            let cs = fv * 0.95 + 320;
            if (margin < myCool + MM * 0.12) cs -= base * 0.9;
            if (fv >= 300) cs += fv * 0.45;
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'clash' });
            continue;
          }

          // ---- B. Direct Capture / Cannon Snipe ----
          const victim = (g.kind === 'cap' || isFire) ? occ[gk] : null;
          if (victim && victim.side === FOE) {
            const vv = V(victim);
            const ffree = freeAt(victim);
            const sure = landT < ffree - 30;

            if (isK && (margin < myCool * 1.85 || !sure)) continue;

            // Avoid 1-step adjacent capture if uncooled enemy can counter-clash us!
            if (!isFire && Math.abs(g.x - p.x) + Math.abs(g.y - p.y) === 1) {
              if (!sure && ffree <= t + arr * 0.5 && canFoeCounterClash(victim, p.x, p.y)) {
                if (base > vv * 0.8 && victim.type !== 'K') continue;
              }
            }

            const isShield = (victim.type === 'A' && !victim.moving && inPal(victim.x, victim.y, FP0, FP1));
            const effV = vv + (isShield ? 1500 : 0);

            let sc = effV * (sure ? 1.0 : 0.3);
            if (!sure && victim.type !== 'K' && !isShield &&
                (effV < base * 0.85 || (g.kind === 'cap' && margin < myCool + MM * 0.12))) {
              continue;
            }
            if (sure) sc += 220;
            if (victim.type === 'K') {
              sc = foeGuard.length ? 42000 : 240000;
              if (!sure) sc = 2600;
            }
            if (isShield) sc += 900 + (foeGuard.length <= 1 ? 1400 : 0);
            if (victim.type === 'C') sc += 320;
            if (mpalDist(victim.x, victim.y) <= 2) sc += 1500;
            if (intruder && victim.id === intruder.id) sc += 900;

            if (!isFire && margin < myCool + MM * 0.1) {
              const rk = 1 - Math.max(0, margin) / (myCool + MM * 0.1);
              sc -= base * rk * 1.25;
            }
            acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'eat' });
            continue;
          }

          // ---- C. Pre-Landing Ambush (Predict) ----
          let predict = null;
          for (let m = 0; m < movingFoes.length; m++) {
            const f = movingFoes[m];
            if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
            const win = f.moving.t1 + fCd[f.type];
            if (landT > f.moving.t1 + 40 && landT < win - 40) {
              const fv = V(f);
              if (!predict || fv > predict.v) predict = { v: fv, f: f };
            }
          }
          if (predict && !isK) {
            const fv = predict.v;
            let sc = fv * 1.05 + 260;
            if (predict.f.type === 'K') sc = foeGuard.length ? 30000 : 200000;
            if (margin < myCool + MM * 0.08) sc -= base * 0.7;
            acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'predict' });
            continue;
          }

          // ---- D. King Escape & Positioning ----
          if (isK) {
            if (curD > myCool + MM * 0.3) continue;
            const expose = myCool;
            let ks = Math.min(Math.max(margin, 0), MM * 9) * (3100 / MM);
            if (margin < expose + MM * 0.18) ks -= 1e6;

            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + DIRS[q][0], ny = g.y + DIRS[q][1];
              if (!inPal(nx, ny, MP0, MP1)) continue;
              if (occ[ix(nx, ny)]) continue;
              if (dang[ix(nx, ny)] < expose) continue;
              mob++;
            }
            ks += mob * 2600;
            ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 800;

            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d2 = mine[q];
              if (d2.id === p.id || d2.moving || d2.busy || t < d2.cdEnd) continue;
              if (d2.type === 'K') continue;
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y, SIDE)) cov++;
            }
            ks += cov * 5200;
            if (myGuardN > 0) ks += 300;
            if (curD < INF && curD < myCool + MM * 0.24) ks += 60000;
            acts.push({ id: p.id, x: g.x, y: g.y, s: ks, tag: 'king' });
            continue;
          }

          // ---- E. Advisor (Shield Bond) ----
          if (ty === 'A') {
            const baseY = SIDE === 'r' ? 9 : 0;
            const isCorner = (g.y === baseY && (g.x === 3 || g.x === 5));
            const curCorner = (p.y === baseY && (p.x === 3 || p.x === 5));
            const fleeT = MM * 0.52;
            if (curD > fleeT && !(!curCorner && frac < 0.15)) continue;
            const stay = inPal(g.x, g.y, MP0, MP1);
            let as = stay ? (isCorner ? 600 : -400) : -30000;
            if (curD < fleeT) as += 2600;
            if (margin < myCool + MM * 0.1) as -= 1500;
            acts.push({ id: p.id, x: g.x, y: g.y, s: as, tag: 'type' });
            continue;
          }

          // ---- F. Elephant (Palace Bond / Defense) ----
          if (ty === 'E') {
            let es = -3;
            const home = inPal(g.x, g.y, MP0, MP1) ? 1 : 0;
            es += home ? 60 : 0;
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) es -= 400;
            if (margin < myCool + MM * 0.1) es -= base * 0.8;
            if (curD < MM * 0.52) es += 900;
            acts.push({ id: p.id, x: g.x, y: g.y, s: es, tag: 'type' });
            continue;
          }

          // ---- G. Cannon (Reload on Pads & Aim at Foe Palace) ----
          if (ty === 'C') {
            let cs = -6;
            if (!p.ammo) {
              const pads = api.pads(SIDE);
              let dNow = 99, dNew = 99;
              for (let q = 0; q < pads.length; q++) {
                dNow = Math.min(dNow, Math.abs(p.x - pads[q].x) + Math.abs(p.y - pads[q].y));
                dNew = Math.min(dNew, Math.abs(g.x - pads[q].x) + Math.abs(g.y - pads[q].y));
              }
              cs += (dNow - dNew) * 90;
              if (dNew === 0) cs += 260;
            }
            const hits = hitsFrom('C', g.x, g.y);
            cs += Math.min(hits, 2) * 80;
            if (margin < myCool + MM * 0.1) cs -= base * 0.7;
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'type' });
            continue;
          }

          // ---- H. Rook / Horse / Soldier Positional Moves ----
          let ps = -6;
          const exp2 = myCool + MM * 0.1;
          if (margin < exp2) ps -= base * (1 - Math.max(0, margin) / exp2) * 1.7;
          else ps += 26;

          const fleeT = MM * 0.84;
          const fleeing = curD < fleeT;
          if (fleeing) ps += base * 0.5 * (1 - Math.max(0, curD) / fleeT);
          if (!fleeing && ps < -20 && margin < exp2) continue;

          const hits = hitsFrom(ty, g.x, g.y);
          ps += Math.min(hits, 3) * (ty === 'R' ? 78 : 62);
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y, SIDE)) ps += 300;

          const dNow = fpalDist(p.x, p.y), dNew = fpalDist(g.x, g.y);
          if (protect) ps += 30 + (mpalDist(p.x, p.y) - mpalDist(g.x, g.y)) * 120;
          else ps += (dNow - dNew) * 22;

          if (screen[gk]) ps += 130;
          if (ty === 'S') {
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            ps += cross ? 60 : 26;
          }
          if (ty === 'R') {
            const homeY = SIDE === 'r' ? 9 : 0;
            if (p.y === homeY && g.y !== homeY) ps += 40;
          }

          for (let m = 0; m < movingFoes.length; m++) {
            const f = movingFoes[m];
            if (f.moving.x === g.x && f.moving.y === g.y) { ps -= base * 1.5; break; }
          }
          acts.push({ id: p.id, x: g.x, y: g.y, s: ps, tag: 'move' });
        }
      }

      if (!acts.length) return [];

      // 7. Slot Allocation
      let lim = slots;
      if (kingDanger < MM * 2.4 && slots > 1) lim = slots - 1;

      acts.sort((a, b) => b.s - a.s);

      const out = [];
      const used = {};
      let count = 0;
      for (let i = 0; i < acts.length; i++) {
        if (count >= lim) break;
        const a = acts[i];
        if (used[a.id]) continue;
        if (a.tag === 'move' && a.s < 12) continue;
        if (a.tag === 'type' && a.s < 10) continue;
        if (a.tag === 'king' && a.s < 0) continue;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        count++;
      }
      return out;
    }
  };
};
