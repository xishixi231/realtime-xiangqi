/* QWEN4 —— 即时象棋 bot
 *
 * 三条主线：
 *  1. 一切判断用毫秒，不用格数。落点安全 = 敌人赶到这一格的时间 > 我落地 + 我的冷却。
 *  2. 对撞是双向的：后起步者胜。别人走过来吃我 → 我反走回去白杀它；
 *     我走进一个解冻的敌子嘴里 → 它反走回来白杀我。所以吃子前先确认目标冻着。
 *  3. 并发名额是全局资源。名额满了，所有静止的子都冻住 —— 对方的名额满时是屠杀窗口，
 *     自己的名额满时是集体破绽。威胁图两边都要按名额修正。
 */
module.exports = function qwen4(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const FWD = SIDE === 'r' ? -1 : 1;
  const MY0 = SIDE === 'r' ? 7 : 0, MY1 = SIDE === 'r' ? 9 : 2;
  const FO0 = SIDE === 'r' ? 0 : 7, FO1 = SIDE === 'r' ? 2 : 9;
  const BASEY = SIDE === 'r' ? 9 : 0;
  const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const TIX = { R: 0, H: 1, C: 2, E: 3, A: 4, K: 5, S: 6 };
  const INF = 1e9;
  const ORTH = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const JUMPS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const ESPD = [0.70, 0.70, 0.58, 0.46];

  const occ = new Array(90).fill(null);
  const dang = new Float64Array(90);
  const dang2 = new Float64Array(90);
  const dsrc = new Int32Array(90);
  const screenSq = new Uint8Array(90);
  const hitCache = new Int16Array(90 * 7);
  const _clashOn = new Array(90).fill(null);

  const inB = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
  const inPal = (x, y, a, b) => x >= 3 && x <= 5 && y >= a && y <= b;
  const kk = (x, y) => y * 9 + x;

  const FPSQ = [];
  for (let y = FO0; y <= FO1; y++) for (let x = 3; x <= 5; x++) FPSQ.push(kk(x, y));

  function palDist(x, y, a, b) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < a ? a - y : (y > b ? y - b : 0);
    return dx + dy;
  }

  return {
    interval: 120,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM = cfg.moveMs, CDR = cfg.cdRatio;
      const MAXMOV = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;
      const RELOAD = cfg.reloadMs || 3000;
      /* 逃跑门槛按本局 moveMs 缩放：curD 是敌子到达时间，本身就正比于 moveMs，
         门槛写成绝对毫秒等于只在某一组物理参数下成立。 */
      const FLEE = MM * 0.85;

      const mine = api.mine(), foes = api.foes();
      let myK = null, foeK = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foes[i];
      if (!myK) return [];

      /* ---------- 双方实际倍率 ---------- */
      const myPer = {}, myCd = {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i], r = api.rate(ty);
        myPer[ty] = MM * r.spd;
        myCd[ty] = MM * CDR * r.cd;
      }
      const fb = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || !inPal(f.x, f.y, FO0, FO1)) continue;
        if (f.type in fb) {
          fb[f.type] = 1;
          if (f.type === 'E' && f.star > fb.EStar) fb.EStar = f.star;
        }
      }
      const fPer = {}, fCd = {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i], b = cfg.types[ty];
        fPer[ty] = MM * b.spd;
        fCd[ty] = MM * CDR * b.cd;
      }
      if (fb.H) {
        const a = fPer.R, b = fCd.R;
        fPer.R = fPer.H; fCd.R = fCd.H; fPer.H = a; fCd.H = b;
      }
      if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.EStar || 1))];

      /* ---------- 占用表 ---------- */
      occ.fill(null);
      for (let i = 0; i < mine.length; i++) { const p = mine[i]; if (!p.moving) occ[kk(p.x, p.y)] = p; }
      for (let i = 0; i < foes.length; i++) { const p = foes[i]; if (!p.moving) occ[kk(p.x, p.y)] = p; }

      function blockers(fx, fy, tx, ty) {
        const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) { if (occ[kk(x, y)]) n++; x += dx; y += dy; }
        return n;
      }

      /* ---------- 敌方并发：名额满时静止的子全都动不了 ---------- */
      let foeMoving = 0, foeSlotAt = INF;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) continue;
        if (f.type === 'R' && fb.R && inPal(f.x, f.y, FO0, FO1)) continue;
        foeMoving++;
        const d = f.moving.t1 - t;
        if (d < foeSlotAt) foeSlotAt = d;
      }
      const foeJam = foeMoving >= MAXMOV ? Math.max(0, foeSlotAt) : 0;

      let myMoving = 0;
      const myBondR = !!api.bonds().R;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) continue;
        if (p.type === 'R' && myBondR && inPal(p.x, p.y, MY0, MY1)) continue;
        myMoving++;
      }
      let slots = Math.max(0, MAXMOV - myMoving);

      /* ---------- 敌方威胁图 ---------- */
      dang.fill(INF); dang2.fill(INF); dsrc.fill(-1);
      function mark(x, y, e, id) {
        if (!inB(x, y)) return;
        const k = kk(x, y);
        if (e < dang[k]) {
          if (dsrc[k] !== id) dang2[k] = dang[k];
          dang[k] = e; dsrc[k] = id;
        } else if (id !== dsrc[k] && e < dang2[k]) dang2[k] = e;
      }

      function spread(f, fx, fy, base) {
        const ty = f.type, per = fPer[ty], st = f.star || 1, id = f.id;
        if (ty === 'R') {
          for (let d = 0; d < 4; d++) {
            const dx = ORTH[d][0], dy = ORTH[d][1];
            let x = fx + dx, y = fy + dy, n = 0;
            while (inB(x, y) && n < 10) {
              n++; mark(x, y, base + n * per, id);
              if (occ[kk(x, y)]) break;
              x += dx; y += dy;
            }
          }
        } else if (ty === 'C') {
          const need = fb.C ? 0 : 1;
          const rw = f.ammo ? 0 : RELOAD * 0.6;
          for (let d = 0; d < 4; d++) {
            const dx = ORTH[d][0], dy = ORTH[d][1];
            let x = fx + dx, y = fy + dy, n = 0, cnt = 0;
            while (inB(x, y) && n < 10) {
              n++;
              if (cnt === need) mark(x, y, base + rw + n * per / SHOT, id);
              if (occ[kk(x, y)]) cnt++;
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
            if (occ[kk(lx, ly)]) continue;
            mark(nx, ny, base + 2 * per, id);
          }
        } else if (ty === 'E') {
          const n = st + 1;
          for (let j = 0; j < 4; j++) {
            const dx = DIAG[j][0], dy = DIAG[j][1];
            const nx = fx + dx * n, ny = fy + dy * n;
            if (!inB(nx, ny)) continue;
            if (st < 2 && (FOE === 'r' ? ny <= 4 : ny >= 5)) continue;
            let ok = true;
            for (let q = 1; q < n; q++) if (occ[kk(fx + dx * q, fy + dy * q)]) { ok = false; break; }
            if (ok) mark(nx, ny, base + n * per, id);
          }
        } else if (ty === 'S') {
          mark(fx, fy + (FOE === 'r' ? -1 : 1), base + per, id);
          if (FOE === 'r' ? fy <= 4 : fy >= 5) {
            mark(fx - 1, fy, base + per, id); mark(fx + 1, fy, base + per, id);
          }
        } else if (ty === 'A') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + DIAG[j][0], ny = fy + DIAG[j][1];
            if (inPal(nx, ny, FO0, FO1)) mark(nx, ny, base + per, id);
          }
        } else if (ty === 'K') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + ORTH[j][0], ny = fy + ORTH[j][1];
            if (inPal(nx, ny, FO0, FO1)) mark(nx, ny, base + per, id);
          }
        }
      }

      const movingFoes = [];
      let busyUntil = t;
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE) continue;
        if (sh.t1 > busyUntil) busyUntil = sh.t1;
        const e = sh.t1 - t;
        if (e > 0) mark(sh.x, sh.y, e, -7);
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) {
          movingFoes.push(f);
          const land = Math.max(0, f.moving.t1 - t);
          mark(f.moving.x, f.moving.y, land, f.id);
          spread(f, f.moving.x, f.moving.y, land + fCd[f.type]);
          /* 车/炮的一条指令是**多腿**的，而 api 只暴露当前这一腿的落点。
             腿与腿之间不冷却 —— 只按"停在落点"算，会把一门正在长途行军的车
             当成静止靶子，等它走到脸上才发现威胁图一直是错的。沿前进方向外推。 */
          if ((f.type === 'R' || f.type === 'C') && !occ[kk(f.moving.x, f.moving.y)]) {
            const dx = Math.sign(f.moving.x - f.x), dy = Math.sign(f.moving.y - f.y);
            if (dx || dy) {
              let x = f.moving.x + dx, y = f.moving.y + dy, n = 1;
              while (inB(x, y) && n <= 9) {
                mark(x, y, land + n * fPer[f.type], f.id);
                if (occ[kk(x, y)]) break;
                x += dx; y += dy; n++;
              }
            }
          } else if (f.type === 'H') {
            /* 马第一条腿只是直走一步，落点不是终点：终点在垂直方向再走一格，
               两个方向都可能，都算上。 */
            const ax = f.moving.x - f.x, ay = f.moving.y - f.y;
            if (Math.abs(ax) + Math.abs(ay) === 1) {
              const perp = ax !== 0 ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]];
              for (let q = 0; q < 2; q++) {
                const nx = f.moving.x + perp[q][0], ny = f.moving.y + perp[q][1];
                if (!inB(nx, ny)) continue;
                mark(nx, ny, land + fPer.H, f.id);
                spread(f, nx, ny, land + fPer.H + fCd.H);
              }
            }
          }
        } else {
          let base = Math.max(0, f.cdEnd - t);
          if (f.busy) base = Math.max(base, busyUntil - t + fCd.C);
          base += foeJam;
          spread(f, f.x, f.y, base);
        }
      }

      /* 敌子解冻时刻：在此之前它动不了，吃它是确定的 */
      function freeAt(f) {
        if (f.moving) return f.moving.t1 + fCd[f.type];
        let b = Math.max(t, f.cdEnd);
        if (f.busy) b = Math.max(b, busyUntil + fCd.C);
        return b + foeJam;
      }

      /* ---------- 几何 ---------- */
      function canHit(ty, gx, gy, tx, ty2, sd, star) {
        const dx = tx - gx, dy = ty2 - gy;
        if (!dx && !dy) return false;
        const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
        if (ty === 'R') return !(dx && dy) && blockers(gx, gy, tx, ty2) === 0;
        if (ty === 'C') {
          if (dx && dy) return false;
          return blockers(gx, gy, tx, ty2) === (sd === SIDE ? (api.bonds().C ? 0 : 1) : (fb.C ? 0 : 1));
        }
        if (ty === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[kk(lx, ly)];
        }
        if (ty === 'E') {
          const n = (star || 1) + 1;
          if (adx !== n || ady !== n) return false;
          if ((star || 1) < 2 && (sd === 'r' ? ty2 <= 4 : ty2 >= 5)) return false;
          const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1;
          for (let q = 1; q < n; q++) if (occ[kk(gx + sx * q, gy + sy * q)]) return false;
          return true;
        }
        if (ty === 'S') {
          const d = sd === 'r' ? -1 : 1;
          if (dx === 0 && dy === d) return true;
          return (sd === 'r' ? gy <= 4 : gy >= 5) && ady === 0 && adx === 1;
        }
        if (ty === 'A') return adx === 1 && ady === 1 && inPal(tx, ty2, sd === 'r' ? 7 : 0, sd === 'r' ? 9 : 2);
        if (ty === 'K') return adx + ady === 1 && inPal(tx, ty2, sd === 'r' ? 7 : 0, sd === 'r' ? 9 : 2);
        return false;
      }

      function hitsFrom(ty, gx, gy, star) {
        const hk = kk(gx, gy) * 7 + TIX[ty];
        const c = hitCache[hk];
        if (c >= 0) return c;
        let n = 0;
        for (let q = 0; q < FPSQ.length; q++) {
          const k = FPSQ[q];
          if (canHit(ty, gx, gy, k % 9, (k / 9) | 0, SIDE, star)) n++;
        }
        hitCache[hk] = n;
        return n;
      }
      hitCache.fill(-1);

      function arrTime(p, g) {
        const ty = p.type;
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (ty === 'C' && (g.kind === 'fire' || g.kind === 'shoot')) return (dx + dy) * myPer.C / SHOT;
        if (ty === 'R' || ty === 'C') return (dx + dy) * myPer[ty];
        if (ty === 'H') return 2 * myPer.H;
        if (ty === 'E') return dx * myPer.E;
        return myPer[ty];
      }

      /* 敌子能不能反走回我的出发格（对撞反杀）——马永远不能，两段腿破坏了对称 */
      function canSwapBack(v, px, py) {
        const ty = v.type;
        if (ty === 'H') return false;
        const dx = px - v.x, dy = py - v.y;
        const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
        if (!adx && !ady) return false;
        if (ty === 'R' || ty === 'C') return !(dx && dy) && blockers(v.x, v.y, px, py) === 0;
        if (ty === 'E') {
          const n = (v.star || 1) + 1;
          if (adx !== n || ady !== n) return false;
          if ((v.star || 1) < 2 && (FOE === 'r' ? py <= 4 : py >= 5)) return false;
          const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1;
          for (let q = 1; q < n; q++) if (occ[kk(v.x + sx * q, v.y + sy * q)]) return false;
          return true;
        }
        if (ty === 'K') return adx + ady === 1 && inPal(px, py, FO0, FO1);
        if (ty === 'A') return adx === 1 && ady === 1 && inPal(px, py, FO0, FO1);
        if (ty === 'S') {
          if (dx === 0 && dy === (FOE === 'r' ? -1 : 1)) return true;
          return (FOE === 'r' ? v.y <= 4 : v.y >= 5) && ady === 0 && adx === 1;
        }
        return false;
      }

      /* ---------- 局面大局 ---------- */
      const V = p => api.value(p.type, p.star);
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) myMat += V(mine[i]);
      for (let i = 0; i < foes.length; i++) foeMat += V(foes[i]);
      const frac = t / (cfg.maxMs || 600000);
      const lead = myMat - foeMat;
      const protect = lead > 0 && (frac > 0.85 || (frac > 0.7 && lead >= 400) || (frac > 0.55 && lead >= 900));

      const foeGuard = [];
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type === 'A' && !f.moving && inPal(f.x, f.y, FO0, FO1)) foeGuard.push(f);
      }
      let myGuardN = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'A' && !p.moving && inPal(p.x, p.y, MY0, MY1)) myGuardN++;
      }

      let intruder = null, intruderD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = palDist(f.x, f.y, MY0, MY1);
        if (d < intruderD) { intruderD = d; intruder = f; }
      }

      /* 正在瞄我将的炮线：塞一个子进去这条线就废了 */
      screenSq.fill(0);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'C' || !f.ammo || f.moving) continue;
        if (f.x !== myK.x && f.y !== myK.y) continue;
        if (blockers(f.x, f.y, myK.x, myK.y) > 1) continue;
        const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
        const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
        let x = f.x + dx, y = f.y + dy, g = 0;
        while ((x !== myK.x || y !== myK.y) && g++ < 10) { screenSq[kk(x, y)] = 1; x += dx; y += dy; }
      }

      /* ---------- 对撞反杀表：敌子正朝我的子走过来 ---------- */
      const clashOn = _clashOn;
      clashOn.fill(null);
      for (let i = 0; i < movingFoes.length; i++) {
        const f = movingFoes[i];
        const tx = f.moving.x, ty = f.moving.y;
        const v = occ[kk(tx, ty)];
        if (!v || v.side !== SIDE) continue;
        const k = kk(tx, ty);
        if (!clashOn[k] || V(f) > V(clashOn[k])) clashOn[k] = f;
      }

      function firstLeg(p, g) {
        const ty = p.type;
        if (ty === 'H') {
          const dx = g.x - p.x, dy = g.y - p.y;
          return { x: p.x + (Math.abs(dx) === 2 ? Math.sign(dx) : 0), y: p.y + (Math.abs(dy) === 2 ? Math.sign(dy) : 0) };
        }
        if (ty === 'R' || ty === 'C') {
          const dx = g.x - p.x, dy = g.y - p.y;
          if (Math.abs(dx) + Math.abs(dy) <= 1) return { x: g.x, y: g.y };
          return { x: p.x + Math.sign(dx), y: p.y + Math.sign(dy) };
        }
        return { x: g.x, y: g.y };
      }

      const idle = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving && !p.busy && t >= p.cdEnd) idle.push(p);
      }

      const kingDanger = dang[kk(myK.x, myK.y)];
      const acts = [];

      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        const ty = p.type, base = V(p), isK = ty === 'K';
        const cool = myCd[ty];
        const curK = kk(p.x, p.y);
        const curD = dang[curK];
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const gk = kk(g.x, g.y);
          const arr = arrTime(p, g);
          const landT = t + arr;
          const margin = dang[gk] - arr;

          /* ---- 对撞反杀：它走过来吃我，我后起步反走回去，它死我活 ---- */
          const fl = firstLeg(p, g);
          const swap = clashOn[curK];
          if (swap && swap.x === fl.x && swap.y === fl.y && swap.moving.t1 > t) {
            const fv = V(swap);
            let cs = fv * 1.25 + 500;
            if (isK && margin < cool + MM * 0.30) continue;
            if (margin < cool + MM * 0.08) cs -= base * 1.1;
            if (swap.type === 'K') cs = foeGuard.length ? 9000 : 1e7;
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'clash' });
            continue;
          }

          const isFire = g.kind === 'fire' || g.kind === 'shoot';
          const victim = (g.kind === 'cap' || isFire) ? occ[gk] : null;

          /* ---- 吃子 / 炮击 ---- */
          if (victim && victim.side === FOE) {
            const vv = V(victim);
            const unfreeze = freeAt(victim);
            const sure = landT < unfreeze - 40;
            const shield = victim.type === 'A' && !victim.moving && inPal(victim.x, victim.y, FO0, FO1);

            if (isFire) {
              /* 炮击：弹着时刻目标还冻着才必中；开炮后炮手原地不能动，整段弹道都是破绽 */
              const selfRisk = dang[curK];
              if (selfRisk < arr + cool + MM * 0.08) continue;
              let sc;
              if (victim.type === 'K') sc = foeGuard.length ? 9000 : 1e7;
              else sc = vv * (sure ? 1.3 : 0.22) + (shield ? 1500 : 0) + (sure ? 260 : 0);
              if (victim.type === 'C') sc += 350;
              if (palDist(victim.x, victim.y, MY0, MY1) <= 2) sc += 1200;
              if (!sure && vv < 300) continue;
              acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'eat' });
              continue;
            }

            /* 走过去吃：目标只要在我落地前解冻，它就能反走回我的出发格 ——
               后起步者赢，我死它活。freeAt 里已经含了对方名额拥堵的延迟，
               所以不能再额外要求"此刻名额满"：名额几百毫秒就空出来，
               而我的兵要走 7 秒，足够它起身反杀。 */
            const trap = !sure && canSwapBack(victim, p.x, p.y);
            if (trap && victim.type !== 'K') continue;
            if (isK && (!sure || margin < cool + MM * 0.50)) continue;

            let sc;
            if (victim.type === 'K') {
              sc = foeGuard.length ? (sure ? 9000 : 1200) : 1e7;
            } else {
              sc = vv * (sure ? 1.15 : 0.25) + (sure ? 250 : 0);
              if (shield) sc += 1400 + (foeGuard.length <= 1 ? 900 : 0);
              if (victim.type === 'C') sc += 350;
              if (!sure && (vv < base * 0.8 || margin < cool + MM * 0.10)) continue;
            }
            if (palDist(victim.x, victim.y, MY0, MY1) <= 2) sc += 1300;
            if (intruder && victim.id === intruder.id) sc += 800;
            /* 落地后被反吃 */
            let rk = dsrc[gk] === victim.id ? dang2[gk] : dang[gk];
            if (victim.moving) rk = Math.min(rk, dang2[gk]);
            if (rk - arr < cool + MM * 0.08) {
              const f = 1 - Math.max(0, rk - arr) / (cool + MM * 0.08);
              sc -= base * f * 1.3;
            }
            acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'eat' });
            continue;
          }

          /* ---- 预判落地：敌子正飞向这一格，我踩进它的冷却窗口 ---- */
          let predict = null;
          for (let m = 0; m < movingFoes.length; m++) {
            const f = movingFoes[m];
            if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
            const win = f.moving.t1 + fCd[f.type];
            if (landT > f.moving.t1 + 60 && landT < win - 60) {
              if (!predict || V(f) > V(predict)) predict = f;
            }
          }
          if (predict && !isK) {
            const fv = V(predict);
            let sc = fv * 1.1 + 300;
            if (predict.type === 'K') sc = foeGuard.length ? 8000 : 1e7;
            if (predict.type === 'A' && inPal(predict.x, predict.y, FO0, FO1)) sc += 1200;
            const rk = dsrc[gk] === predict.id ? dang2[gk] : dang[gk];
            if (rk - arr < cool + MM * 0.08) sc -= base * 0.9;
            acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'predict' });
            continue;
          }

          /* ---- 将：只在真要挨刀时动 ---- */
          if (isK) {
            if (curD > cool + MM * 1.20) continue;
            let ks = Math.min(Math.max(margin, 0), 40000) * 0.6;
            if (margin < cool + MM * 0.24) ks -= 1e6;
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + ORTH[q][0], ny = g.y + ORTH[q][1];
              if (!inPal(nx, ny, MY0, MY1) || occ[kk(nx, ny)]) continue;
              if (dang[kk(nx, ny)] < cool + MM * 0.16) continue;
              mob++;
            }
            ks += mob * 2800;
            ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 700;
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d2 = mine[q];
              if (d2.id === p.id || d2.moving || d2.busy || t < d2.cdEnd || d2.type === 'K') continue;
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y, SIDE, d2.star)) cov++;
            }
            ks += cov * 5000;
            if (myGuardN > 0) ks += 400;
            if (curD < cool + MM * 0.30) ks += 2e6;
            acts.push({ id: p.id, x: g.x, y: g.y, s: ks, tag: 'king' });
            continue;
          }

          /* ---- 士：将的额外两条命，守宫角 ---- */
          if (ty === 'A') {
            const corner = g.y === BASEY && (g.x === 3 || g.x === 5);
            const curCorner = p.y === BASEY && (p.x === 3 || p.x === 5);
            if (curD > FLEE && !(!curCorner && frac < 0.12)) continue;
            let as = inPal(g.x, g.y, MY0, MY1) ? (corner ? 700 : -350) : -40000;
            if (curD < FLEE) as += 2800;
            if (margin < cool + MM * 0.10) as -= 1800;
            acts.push({ id: p.id, x: g.x, y: g.y, s: as, tag: 'type' });
            continue;
          }

          /* ---- 象：留家触发疾行，顺便当护盾 ---- */
          if (ty === 'E') {
            let es = -4;
            if (inPal(g.x, g.y, MY0, MY1)) es += 90;
            if (SIDE === 'r' ? g.y <= 4 : g.y >= 5) es -= 450;
            if (margin < cool + MM * 0.10) es -= base * 0.85;
            if (curD < FLEE) es += 1000;
            acts.push({ id: p.id, x: g.x, y: g.y, s: es, tag: 'type' });
            continue;
          }

          /* ---- 炮 ---- */
          if (ty === 'C') {
            let cs = -6;
            if (!p.ammo) {
              const pads = api.pads(SIDE);
              let dNow = 99, dNew = 99;
              for (let q = 0; q < pads.length; q++) {
                dNow = Math.min(dNow, Math.abs(p.x - pads[q].x) + Math.abs(p.y - pads[q].y));
                dNew = Math.min(dNew, Math.abs(g.x - pads[q].x) + Math.abs(g.y - pads[q].y));
              }
              cs += (dNow - dNew) * 95;
              if (dNew === 0) cs += 300;
            }
            cs += Math.min(hitsFrom('C', g.x, g.y), 2) * 90;
            if (margin < cool + MM * 0.10) cs -= base * 0.75;
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'type' });
            continue;
          }

          /* ---- 车 / 马 / 兵 ---- */
          let ps = -6;
          const exp2 = cool + MM * 0.09;
          if (margin < exp2) ps -= base * (1 - Math.max(0, margin) / exp2) * 1.8;
          else ps += 28;
          const fleeing = curD < FLEE;
          if (fleeing) ps += base * 0.55 * (1 - curD / FLEE);
          if (!fleeing && ps < -20 && margin < exp2) continue;
          const hits = hitsFrom(ty, g.x, g.y, p.star);
          ps += Math.min(hits, 3) * (ty === 'R' ? 150 : 120);
          /* 逼将：所有胜局都是"敌将起飞后踩它的冷却窗口"赢的。
             将不动就永远吃不到（它随时可动，sure 恒为假），
             所以"能打到将"的站位价值必须高到能压过吃一个车。 */
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y, SIDE, p.star)) ps += 900;
          const dNow = palDist(p.x, p.y, FO0, FO1), dNew = palDist(g.x, g.y, FO0, FO1);
          if (protect) ps += 30 + (palDist(p.x, p.y, MY0, MY1) - palDist(g.x, g.y, MY0, MY1)) * 120;
          else ps += (dNow - dNew) * 24;
          if (screenSq[gk]) ps += 150;
          if (ty === 'S') {
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            ps += cross ? 70 : 28;
          }
          if (ty === 'R' && p.y === BASEY && g.y !== BASEY) ps += 45;
          for (let m = 0; m < movingFoes.length; m++) {
            const f = movingFoes[m];
            if (f.moving.x === g.x && f.moving.y === g.y) { ps -= base * 1.6; break; }
          }
          acts.push({ id: p.id, x: g.x, y: g.y, s: ps, tag: 'move' });
        }
      }

      /* ---------- 移动中的子：落点要挨刀就改道，落地那一下不冷却 ---------- */
      const reroute = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving || p.q > 1) continue;
        const L = p.moving, lk = kk(L.x, L.y);
        const land = Math.max(0, L.t1 - t);
        const cool = myCd[p.type];
        const d = dsrc[lk] === p.id ? dang2[lk] : dang[lk];
        if (d > land + cool + MM * 0.06) continue;
        const tg = genFrom(p, L.x, L.y);
        let best = null;
        for (let j = 0; j < tg.length; j++) {
          const g = tg[j];
          if (g.kind === 'cap') continue;
          const gk2 = kk(g.x, g.y);
          const arr = arrTime2(p, L.x, L.y, g);
          const m2 = dang[gk2] - arr;
          if (m2 < cool + MM * 0.08) continue;
          const sc = m2 - arr * 0.25;
          if (!best || sc > best.sc) best = { g, sc };
        }
        if (best) reroute.push({ id: p.id, x: best.g.x, y: best.g.y, append: false });
      }

      function arrTime2(p, fx, fy, g) {
        const ty = p.type;
        const dx = Math.abs(g.x - fx), dy = Math.abs(g.y - fy);
        if (ty === 'R' || ty === 'C') return (dx + dy) * myPer[ty];
        if (ty === 'H') return 2 * myPer.H;
        if (ty === 'E') return dx * myPer.E;
        return myPer[ty];
      }

      function genFrom(p, fx, fy) {
        const ty = p.type, out = [];
        const add = (x, y, kind) => { if (inB(x, y)) out.push({ x, y, kind }); };
        const at = (x, y) => occ[kk(x, y)];
        if (ty === 'R' || ty === 'C') {
          for (let d = 0; d < 4; d++) {
            const dx = ORTH[d][0], dy = ORTH[d][1];
            let x = fx + dx, y = fy + dy, cnt = 0;
            while (inB(x, y)) {
              const o = at(x, y);
              if (ty === 'R') {
                if (!o) { add(x, y, 'move'); x += dx; y += dy; continue; }
                if (o.side !== SIDE) add(x, y, 'cap');
                break;
              }
              if (!o) { if (cnt === 0) add(x, y, 'move'); x += dx; y += dy; continue; }
              if (cnt === 0) { cnt = 1; x += dx; y += dy; continue; }
              break;
            }
          }
        } else if (ty === 'H') {
          for (let j = 0; j < 8; j++) {
            const dx = JUMPS[j][0], dy = JUMPS[j][1];
            const x = fx + dx, y = fy + dy;
            if (!inB(x, y)) continue;
            const lx = fx + (Math.abs(dx) === 2 ? Math.sign(dx) : 0);
            const ly = fy + (Math.abs(dy) === 2 ? Math.sign(dy) : 0);
            if (at(lx, ly)) continue;
            const o = at(x, y);
            if (!o) add(x, y, 'move'); else if (o.side !== SIDE) add(x, y, 'cap');
          }
        } else if (ty === 'E') {
          const n = (p.star || 1) + 1;
          for (let j = 0; j < 4; j++) {
            const dx = DIAG[j][0], dy = DIAG[j][1];
            let ok = true;
            for (let q = 1; q < n; q++) if (!inB(fx + dx * q, fy + dy * q) || at(fx + dx * q, fy + dy * q)) { ok = false; break; }
            if (!ok) continue;
            const x = fx + dx * n, y = fy + dy * n;
            if (!inB(x, y)) continue;
            if ((p.star || 1) < 2 && (SIDE === 'r' ? y <= 4 : y >= 5)) continue;
            const o = at(x, y);
            if (!o) add(x, y, 'move'); else if (o.side !== SIDE) add(x, y, 'cap');
          }
        } else if (ty === 'S') {
          const cand = [[0, FWD]];
          if (SIDE === 'r' ? fy <= 4 : fy >= 5) { cand.push([1, 0]); cand.push([-1, 0]); }
          for (let j = 0; j < cand.length; j++) {
            const x = fx + cand[j][0], y = fy + cand[j][1];
            if (!inB(x, y)) continue;
            const o = at(x, y);
            if (!o) add(x, y, 'move'); else if (o.side !== SIDE) add(x, y, 'cap');
          }
        } else {
          const dirs = ty === 'A' ? DIAG : ORTH;
          for (let j = 0; j < 4; j++) {
            const x = fx + dirs[j][0], y = fy + dirs[j][1];
            if (!inPal(x, y, MY0, MY1)) continue;
            const o = at(x, y);
            if (!o) add(x, y, 'move'); else if (o.side !== SIDE) add(x, y, 'cap');
          }
        }
        return out;
      }

      if (!acts.length) return reroute;

      /* ---------- 名额分配 ---------- */
      let lim = slots;
      if (kingDanger < myCd.K + MM * 1.20 && slots > 1) lim = slots - 1;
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
      for (let i = 0; i < reroute.length; i++) if (!used[reroute[i].id]) out.push(reroute[i]);
      return out;
    }
  };
};