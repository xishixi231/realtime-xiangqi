/* ============================================================================
   Qds — 即时象棋 bot

   核心只有一句话：这局棋里唯一能被杀的窗口，是**落地到下次起步之间的冷却**。
   所以所有判断都换算成毫秒，而不是"离得近不近"：

     · 我的到达时刻 < 对方解冻时刻           → 这一口是确定的
     · 对方正在飞、落点公开                  → 算准它的落地窗口去踩
     · 它正朝我走来、相邻互换                → 后起步的人赢对撞，反杀是白捡的
     · 炮不用走过去                         → 弹道在对方解冻前落地才是必中

   物理参数（每格用时 / 冷却比例 / 装填 / 弹速 / 并发）全部从 api.cfg 现算，
   并发按 0.5（兵）/1（其他）精确累加，并给将预留逃生名额。
   ========================================================================== */

module.exports = function qdsBot(ctx) {
  'use strict';

  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const HOM0 = SIDE === 'r' ? 7 : 0;      // 我方九宫 y 范围
  const HOM1 = SIDE === 'r' ? 9 : 2;
  const PAL0 = SIDE === 'r' ? 0 : 7;      // 敌方九宫 y 范围
  const PAL1 = SIDE === 'r' ? 2 : 9;
  const FWD = SIDE === 'r' ? -1 : 1;      // 我方兵前进方向
  const TY = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const INF = 1e9;
  const OR = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const JP = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const DG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const ESPD = [0.70, 0.70, 0.58, 0.46];  // 象羁绊移速，按星级下标

  const ix = (x, y) => y * 9 + x;
  const onb = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
  const inPal = (x, y, y0, y1) => x >= 3 && x <= 5 && y >= y0 && y <= y1;
  function pd(x, y, y0, y1) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  }

  return {
    interval: 100,
    onTurn(api) {
      try { return decide(api); } catch (e) { return []; }
    }
  };

  function decide(api) {
    const t = api.t;
    const cfg = api.cfg;
    const MM = cfg.moveMs;
    const CDR = cfg.cdRatio;
    const MAXMOV = cfg.maxMov || 3;
    const SHOT = cfg.shotSpeed || 2.5;
    const RELOAD = cfg.reloadMs || 3000;
    const MAXMS = cfg.maxMs || 600000;
    const policy = cfg.policy || 'later';

    const mine = api.mine();
    const foes = api.foes();
    let myK = null, foeK = null;
    for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
    for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foes[i];
    if (!myK) return [];

    /* ---------------- 1. 双方实际倍率 ---------------- */
    const myPer = {}, myCd = {};
    for (let i = 0; i < TY.length; i++) {
      const r = api.rate(TY[i]);
      myPer[TY[i]] = MM * r.spd;
      myCd[TY[i]] = MM * CDR * r.cd;
    }
    const bond = api.bonds() || {};

    /* 敌方羁绊只能从"哪些敌子静止站在它九宫里"推断，规则完全公开 */
    let fA = false, fE = false, fH = false, fC = false, fR = false, fES = 0;
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      if (f.moving || !inPal(f.x, f.y, PAL0, PAL1)) continue;
      if (f.type === 'A') fA = true;
      else if (f.type === 'E') { fE = true; if (f.star > fES) fES = f.star; }
      else if (f.type === 'H') fH = true;
      else if (f.type === 'C') fC = true;
      else if (f.type === 'R') fR = true;
    }
    const fPer = {}, fCd = {};
    for (let i = 0; i < TY.length; i++) {
      const b = cfg.types[TY[i]];
      fPer[TY[i]] = MM * b.spd;
      fCd[TY[i]] = MM * CDR * b.cd;
    }
    if (fH) {
      const s1 = fPer.R, s2 = fCd.R;
      fPer.R = fPer.H; fCd.R = fCd.H;
      fPer.H = s1; fCd.H = s2;
    }
    if (fE) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fES || 1))];

    /* ---------------- 2. 占用表（只有静止的子占格） ---------------- */
    const occ = new Array(90).fill(null);
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      if (!f.moving) occ[ix(f.x, f.y)] = f;
    }
    for (let i = 0; i < mine.length; i++) {
      const p = mine[i];
      if (!p.moving) occ[ix(p.x, p.y)] = p;
    }

    function blockers(fx, fy, tx, ty) {
      const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
      const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
      let x = fx + dx, y = fy + dy, n = 0, g = 0;
      while ((x !== tx || y !== ty) && g++ < 12) {
        if (occ[ix(x, y)]) n++;
        x += dx; y += dy;
      }
      return n;
    }

    /* ---------------- 3. 敌威胁时间图 ----------------
       dng[k] = 一个我方子此刻站在 k 上，最快多少毫秒后会挨打。
       只求"最快"，所以取所有敌子所有杀法的最小值。              */
    const dng = new Array(90).fill(INF);
    const dng2 = new Array(90).fill(INF);   // 次小值：预测落地时排除被踩的那个目标
    const dngF = new Array(90).fill(null);

    function mark(k, ms, who) {
      if (ms < dng[k]) {
        if (dngF[k] !== who) dng2[k] = dng[k];
        dng[k] = ms; dngF[k] = who;
      } else if (who !== dngF[k] && ms < dng2[k]) {
        dng2[k] = ms;
      }
    }
    function markXY(x, y, ms, who) {
      if (onb(x, y)) mark(ix(x, y), ms, who);
    }

    function foeReach(f, fx, fy, base) {
      const ty = f.type, who = f.id, per = fPer[ty];
      if (ty === 'R') {
        for (let d = 0; d < 4; d++) {
          let x = fx + OR[d][0], y = fy + OR[d][1], n = 0;
          while (onb(x, y) && n < 10) {
            n++;
            markXY(x, y, base + n * per, who);
            if (occ[ix(x, y)]) break;
            x += OR[d][0]; y += OR[d][1];
          }
        }
      } else if (ty === 'C') {
        const need = fC ? 0 : 1;
        let rw = 0;
        if (!f.ammo) {
          const pads = api.pads(FOE);
          let pad = false;
          for (let q = 0; q < pads.length; q++) if (pads[q].x === fx && pads[q].y === fy) pad = true;
          rw = pad ? RELOAD / 3 : RELOAD;
        }
        for (let d = 0; d < 4; d++) {
          let x = fx + OR[d][0], y = fy + OR[d][1], n = 0, cnt = 0;
          while (onb(x, y) && n < 10) {
            n++;
            if (cnt === need) markXY(x, y, base + rw + n * per / SHOT, who);
            if (occ[ix(x, y)]) { cnt++; if (cnt > need) break; }
            x += OR[d][0]; y += OR[d][1];
          }
        }
      } else if (ty === 'H') {
        for (let j = 0; j < 8; j++) {
          const dx = JP[j][0], dy = JP[j][1];
          const nx = fx + dx, ny = fy + dy;
          if (!onb(nx, ny)) continue;
          const lx = fx + (dx === 2 ? 1 : dx === -2 ? -1 : 0);
          const ly = fy + (dy === 2 ? 1 : dy === -2 ? -1 : 0);
          if (occ[ix(lx, ly)]) continue;
          markXY(nx, ny, base + 2 * per, who);
        }
      } else if (ty === 'E') {
        const n = (f.star || 1) + 1;
        for (let j = 0; j < 4; j++) {
          let ok = true;
          for (let q = 1; q < n; q++) {
            const mx = fx + DG[j][0] * q, my = fy + DG[j][1] * q;
            if (!onb(mx, my) || occ[ix(mx, my)]) { ok = false; break; }
          }
          if (!ok) continue;
          const nx = fx + DG[j][0] * n, ny = fy + DG[j][1] * n;
          if (!onb(nx, ny)) continue;
          if ((f.star || 1) < 2) {
            const cross = FOE === 'r' ? ny <= 4 : ny >= 5;
            if (cross) continue;
          }
          markXY(nx, ny, base + n * per, who);
        }
      } else if (ty === 'S') {
        const dir = f.turned ? -FWD : FWD;   // 敌方兵的方向正好与我的相反
        const myDir = dir * -1;              // 敌方前进 = -FWD
        markXY(fx, fy + myDir, base + per, who);
        const cross = FOE === 'r' ? fy <= 4 : fy >= 5;
        if (cross) {
          markXY(fx - 1, fy, base + per, who);
          markXY(fx + 1, fy, base + per, who);
        }
      } else if (ty === 'A') {
        for (let j = 0; j < 4; j++) {
          const nx = fx + DG[j][0], ny = fy + DG[j][1];
          if (inPal(nx, ny, PAL0, PAL1)) markXY(nx, ny, base + per, who);
        }
      } else if (ty === 'K') {
        for (let j = 0; j < 4; j++) {
          const nx = fx + OR[j][0], ny = fy + OR[j][1];
          if (inPal(nx, ny, PAL0, PAL1)) markXY(nx, ny, base + per, who);
        }
      }
    }

    /* ---------------- 4. 喂威胁图 ---------------- */
    const landing = [];       // 敌方正在飞的落点（公开信息）
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      if (f.moving) {
        const lt = f.moving.t1 > t ? f.moving.t1 - t : 0;
        landing.push({ x: f.moving.x, y: f.moving.y, t1: f.moving.t1, f: f });
        markXY(f.moving.x, f.moving.y, lt, f.id);
        foeReach(f, f.moving.x, f.moving.y, lt + fCd[f.type]);
      } else {
        let base = f.cdEnd > t ? f.cdEnd - t : 0;
        if (f.busy) base = Math.max(base, 700);
        foeReach(f, f.x, f.y, base);
      }
    }
    const shots = api.shots || [];
    for (let i = 0; i < shots.length; i++) {
      const sh = shots[i];
      if (sh.side !== FOE) continue;
      const e = sh.t1 - t;
      markXY(sh.x, sh.y, e > 0 ? e : 0, -1);
    }

    /* ---------------- 5. 将/士/入侵者/子力 ---------------- */
    let foePalA = 0, myPalA = 0, myShieldN = 0;
    const foeAs = [];
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      if (f.type !== 'A') continue;
      myShieldN += 0;
      if (!f.moving) {
        foeAs.push(f);
        if (inPal(f.x, f.y, PAL0, PAL1)) foePalA++;
      }
    }
    for (let i = 0; i < mine.length; i++) {
      const p = mine[i];
      if (p.type === 'A' && !p.moving && inPal(p.x, p.y, HOM0, HOM1)) myPalA++;
    }

    let intr = null, intrD = 99;
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      const d = pd(f.x, f.y, HOM0, HOM1);
      if (d < intrD) { intrD = d; intr = f; }
    }

    let myMat = 0, foeMat = 0;
    for (let i = 0; i < mine.length; i++) myMat += api.value(mine[i].type, mine[i].star);
    for (let i = 0; i < foes.length; i++) foeMat += api.value(foes[i].type, foes[i].star);
    const frac = t / MAXMS;
    const protect = (myMat - foeMat) > 800 && frac > 0.68;
    const thin = myPalA === 0;

    /* ---------------- 6. 炮线遮断 ---------------- */
    const screen = new Array(90).fill(0);
    const laneBlocker = new Array(90).fill(0);  // 正在用身体挡炮的格子
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      if (f.type !== 'C' || !f.ammo || f.moving) continue;
      if (f.x !== myK.x && f.y !== myK.y) continue;
      const b = blockers(f.x, f.y, myK.x, myK.y);
      if (b > 1) continue;
      const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
      const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
      let x = f.x + dx, y = f.y + dy, g = 0, blockerK = -1;
      while ((x !== myK.x || y !== myK.y) && g++ < 12) {
        const k = ix(x, y);
        screen[k] = 1;
        if (occ[k]) blockerK = k;
        x += dx; y += dy;
      }
      if (blockerK >= 0) laneBlocker[blockerK] = 1;
    }

    /* ---------------- 7. 对撞反杀机会 ----------------
       敌子当前这一腿是相邻格互换、目标是"我站着的格子"：
       我现在起步更晚，later 策略下它死、我活。                       */
    const swapIn = new Array(90).fill(null);
    if (policy === 'later' || policy === 'both') {
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) continue;
        const ax = f.moving.x, ay = f.moving.y;
        if (Math.abs(ax - f.x) + Math.abs(ay - f.y) !== 1) continue;
        const v = occ[ix(ax, ay)];
        if (!v || v.side !== SIDE) continue;
        const prev = swapIn[ix(ax, ay)];
        if (!prev || api.value(f.type, f.star) > api.value(prev.type, prev.star)) {
          swapIn[ix(ax, ay)] = f;
        }
      }
    }

    /* ---------------- 8. 我方能打到的位置 ---------------- */
    function geomHit(ty, fx, fy, tx, ty2, bondC, turned) {
      const dx = tx - fx, dy = ty2 - fy;
      if (!dx && !dy) return false;
      const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
      if (ty === 'R') return (dx === 0 || dy === 0) && blockers(fx, fy, tx, ty2) === 0;
      if (ty === 'C') return (dx === 0 || dy === 0) && blockers(fx, fy, tx, ty2) === (bondC ? 0 : 1);
      if (ty === 'H') {
        if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
        const lx = fx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
        const ly = fy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
        return !occ[ix(lx, ly)];
      }
      if (ty === 'E') {
        if (ax !== ay || ax < 2 || ax > 4) return false;
        for (let q = 1; q < ax; q++) if (occ[ix(fx + Math.sign(dx) * q, fy + Math.sign(dy) * q)]) return false;
        return true;
      }
      if (ty === 'S') {
        const dir = turned ? -FWD : FWD;
        if (dx === 0 && dy === dir) return true;
        const cr = SIDE === 'r' ? fy <= 4 : fy >= 5;
        return cr && dy === 0 && ax === 1;
      }
      if (ty === 'A') return ax === 1 && ay === 1 && inPal(tx, ty2, HOM0, HOM1);
      if (ty === 'K') return ax + ay === 1 && inPal(tx, ty2, HOM0, HOM1);
      return false;
    }

    function foeHit(ty, fx, fy, tx, ty2, star, turned) {
      const dx = tx - fx, dy = ty2 - fy;
      if (!dx && !dy) return false;
      const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
      if (ty === 'R') return (dx === 0 || dy === 0) && blockers(fx, fy, tx, ty2) === 0;
      if (ty === 'C') return (dx === 0 || dy === 0) && blockers(fx, fy, tx, ty2) === (fC ? 0 : 1);
      if (ty === 'H') {
        if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
        const lx = fx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
        const ly = fy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
        return !occ[ix(lx, ly)];
      }
      if (ty === 'E') {
        const n = (star || 1) + 1;
        if (ax !== ay || ax !== n) return false;
        if ((star || 1) < 2) {
          const cross = FOE === 'r' ? ty2 <= 4 : ty2 >= 5;
          if (cross) return false;
        }
        for (let q = 1; q < n; q++) if (occ[ix(fx + Math.sign(dx) * q, fy + Math.sign(dy) * q)]) return false;
        return true;
      }
      if (ty === 'S') {
        const d1 = FWD * -1;
        const dir = turned ? -d1 : d1;
        if (dx === 0 && dy === dir) return true;
        const cr = FOE === 'r' ? fy <= 4 : fy >= 5;
        return cr && dy === 0 && ax === 1;
      }
      if (ty === 'A') return ax === 1 && ay === 1 && inPal(tx, ty2, PAL0, PAL1);
      if (ty === 'K') return ax + ay === 1 && inPal(tx, ty2, PAL0, PAL1);
      return false;
    }

    /* 粗略的"追猎时间"：允许拐弯、分腿的多步追击。
       dng 只画直线射线，看得见"同一行/列冲过来"，看不见"先拐一格再杀"。
       将的落点必须用这把更悲观的尺子量——慢将落进冷却后就是固定靶。 */
    function chaseOne(f, fx, fy, gx, gy, base) {
      const ty = f.type;
      const dx = Math.abs(gx - fx), dy = Math.abs(gy - fy);
      const d = dx + dy;
      if (!d) return base;
      const per = fPer[ty], cd = fCd[ty];
      if (ty === 'R') return base + d * per + (dx && dy ? cd : 0);
      if (ty === 'C') {
        const need = fC ? 0 : 1;
        const sameLine = (!dx || !dy);
        const rw = f.ammo ? 0 : RELOAD;
        if (sameLine && blockers(fx, fy, gx, gy) === need) return base + rw + d * per / SHOT;
        return base + d * per + (dx && dy ? cd : 0) + rw;
      }
      if (ty === 'H') {
        const hops = Math.max(1, Math.ceil(Math.max(dx, dy) / 2));
        return base + hops * (2 * per + cd);
      }
      if (ty === 'E') {
        const hops = Math.max(1, Math.ceil(Math.max(dx, dy) / 3));
        return base + hops * (2 * per + cd);
      }
      return base + d * per + Math.max(0, d - 1) * cd;
    }

    function kingChase(gx, gy) {
      let best = INF;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        let e;
        if (f.moving) {
          const lt = f.moving.t1 > t ? f.moving.t1 - t : 0;
          e = chaseOne(f, f.moving.x, f.moving.y, gx, gy, lt + fCd[f.type]);
        } else {
          e = chaseOne(f, f.x, f.y, gx, gy, f.cdEnd > t ? f.cdEnd - t : 0);
        }
        if (e < best) best = e;
      }
      return best;
    }

    function countHitsIn(ty, gx, gy, y0, y1) {
      let n = 0;
      for (let y = y0; y <= y1; y++) {
        for (let x = 3; x <= 5; x++) {
          if (x === gx && y === gy) continue;
          if (geomHit(ty, gx, gy, x, y, !!bond.C, false)) n++;
        }
      }
      return n;
    }
    function countPalaceHits(ty, gx, gy) { return countHitsIn(ty, gx, gy, PAL0, PAL1); }

    /* 守卫：离九宫最近的 2~3 个重子，平时待命，有人闯宫就迎上去 */
    let guardIds = {};
    {
      const cand = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type !== 'R' && p.type !== 'H' && p.type !== 'C' && p.type !== 'E') continue;
        cand.push(p);
      }
      cand.sort((a, b) => pd(a.x, a.y, HOM0, HOM1) - pd(b.x, b.y, HOM0, HOM1));
      const want = (thin || protect) ? 4 : 3;
      for (let i = 0; i < cand.length && i < want; i++) guardIds[cand[i].id] = 1;
    }

    /* ---------------- 9. 候选动作 ---------------- */
    const acts = [];
    let baseWeight = 0;
    for (let i = 0; i < mine.length; i++) {
      const p = mine[i];
      if (!p.moving) continue;
      let w = p.type === 'S' ? 0.5 : 1;
      if (p.type === 'R' && bond.R && inPal(p.x, p.y, HOM0, HOM1)) w = 0;
      baseWeight += w;
    }

    for (let i = 0; i < mine.length; i++) {
      const p = mine[i];
      if (p.moving || p.busy || p.q || t < p.cdEnd) continue;
      const ty = p.type;
      const ls = api.legal(p.id);
      if (!ls.length) continue;

      const base = api.value(ty, p.star);
      const cool = myCd[ty];
      const curK = ix(p.x, p.y);
      const curD = dng[curK];
      const isK = ty === 'K', isA = ty === 'A', isE = ty === 'E';
      const isS = ty === 'S', isC = ty === 'C', isR = ty === 'R';
      const isGuard = !!guardIds[p.id];
      const swap = swapIn[curK];
      const turned = !!p.turned;

      for (let j = 0; j < ls.length; j++) {
        const g = ls[j];
        if (g.kind === 'merge') continue;
        const gk = ix(g.x, g.y);

        let travel;
        const ddx = Math.abs(g.x - p.x), ddy = Math.abs(g.y - p.y);
        if (isC && (g.kind === 'fire' || g.kind === 'shoot')) travel = (ddx + ddy) * myPer.C / SHOT;
        else if (isR || isC) travel = (ddx + ddy) * myPer[ty];
        else if (ty === 'H') travel = 2 * myPer.H;
        else if (ty === 'E') travel = Math.max(ddx, ddy) * myPer.E;
        else travel = myPer[ty];

        const margin = dng[gk] - travel;
        const cost = isS ? 0.5 : 1;
        let tier = 2;

        /* ---- 对撞反杀 ---- */
        if (swap && g.x === swap.x && g.y === swap.y &&
            Math.abs(g.x - p.x) + Math.abs(g.y - p.y) === 1 && ty !== 'H' && ty !== 'E') {
          const fv = api.value(swap.type, swap.star);
          if (policy === 'later') {
            let cs = 380 + fv * 1.15;
            if (swap.type === 'K') { cs = fA ? 26000 : 400000; tier = 0; }
            else tier = 1;
            if (margin < cool + 300) cs -= base * 0.6;
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tier: tier, cost: cost, tag: 'clash' });
            continue;
          }
          if (policy === 'both' && fv > base + 120) {
            acts.push({ id: p.id, x: g.x, y: g.y, s: fv - base, tier: 2, cost: cost, tag: 'clash' });
            continue;
          }
        }

        /* ---- 吃子 / 炮击 ----
           吃子必须"确定"：到达时刻早于对方解冻。对方能起步的话，
           它反手走进我的出发格就是一次对撞——后起步者赢，死的是我。
           这条规则把上面那局"将追着车去吃、被对撞打死"的根挖掉了。 */
        const victim = (g.kind === 'cap' || g.kind === 'fire' || g.kind === 'shoot') ? api.at(g.x, g.y) : null;
        if (victim) {
          const vv = api.value(victim.type, victim.star);
          const sure = travel < victim.cdEnd - t - 30;
          const isFire = g.kind !== 'cap';

          if (victim.type === 'K') {
            const lethal = !fA;      // 敌方九宫没士 = 这一口直接赢
            let ks;
            if (sure) ks = lethal ? 400000 : 26000;
            else ks = lethal ? 9000 : 2500;   // 不确定就去逼它动，动了就进冷却
            if (isK) continue;
            acts.push({ id: p.id, x: g.x, y: g.y, s: ks, tier: sure ? 0 : 2, cost: cost, tag: 'eat' });
            continue;
          }

          let eff = vv;
          if (victim.type === 'A') {
            eff += 1400;
            if (inPal(victim.x, victim.y, PAL0, PAL1)) eff += 1200 + (foePalA <= 1 ? 1200 : 0);
          }
          if (victim.type === 'C') eff += 240;
          if (victim.type === 'S') {
            const dp = pd(victim.x, victim.y, HOM0, HOM1);
            eff = dp <= 3 ? 520 : 40;    // 远处的兵会复活，不值得追
          }
          if (intr && victim.id === intr.id) eff += 850;
          if (foeHit(victim.type, victim.x, victim.y, myK.x, myK.y, victim.star, !!victim.turned)) eff += 450;

          if (isFire) {
            /* 炮弹最坏只是打空，赌一脚可以接受；但太便宜的靶子不浪费弹 */
            let cs = sure ? eff + 140 : eff * 0.22;
            if (victim.type === 'S' && pd(victim.x, victim.y, HOM0, HOM1) > 3) cs = -1;
            if (cs > 4) acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tier: 1, cost: cost, tag: 'shot' });
            continue;
          }

          if (!sure) continue;      // 走过去的吃子：不确定就是送
          let cs = eff + 100;
          if (margin < cool + 260) {
            const openFrac = Math.max(0, margin) / (cool + 260);
            cs -= base * 1.7 * (1 - openFrac);
          }
          if (cs > 4) acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tier: 1, cost: cost, tag: 'eat' });
          continue;
        }

        /* ---- 预判落地：踩它解冻前的那段窗口 ---- */
        let pred = null;
        for (let q = 0; q < landing.length; q++) {
          const L = landing[q];
          if (L.x !== g.x || L.y !== g.y) continue;
          if (travel <= L.t1 - t + 60) continue;
          if (travel >= L.t1 - t + fCd[L.f.type] - 60) continue;
          const fv = api.value(L.f.type, L.f.star);
          if (!pred || fv > pred.v) pred = { v: fv, f: L.f };
        }
        if (pred && !isK && !isC) {
          const pty = pred.f.type;
          const rel = (pty === 'K' || pty === 'S' || pty === 'A') ? 1 : ((pty === 'R' || pty === 'C') ? 0.7 : 0.45);
          let ps;
          if (pty === 'K') ps = (fA ? 30000 : 400000) * rel;
          else ps = pred.v * 1.15 * rel + 150 * rel;
          if (pty === 'A' && inPal(pred.f.moving.x, pred.f.moving.y, PAL0, PAL1)) ps += 900;
          const m2 = (dngF[gk] === pred.f.id ? dng2[gk] : dng[gk]) - travel;
          if (m2 < cool + 300) ps -= base * 0.9;
          if (ps > 4) {
            acts.push({ id: p.id, x: g.x, y: g.y, s: ps, tier: pty === 'K' ? 0 : 1, cost: cost, tag: 'pred' });
          }
          continue;
        }

        /* ---- 将的走位 ----
           将一动就是 (travel + 冷却) 的暴露期，所以只在必要时走，
           而且落点必须扛得住整个冷却窗口。                              */
        if (isK) {
          /* 用"追猎尺"决定要不要动：敌子可以拐弯、分腿追过来，
             只看当前射线会等到它贴脸才反应。 */
          const curKC = Math.min(curD, kingChase(p.x, p.y));
          if (curKC > cool + 4000) continue;
          const km = Math.min(margin, kingChase(g.x, g.y) - travel);
          const safe = km >= cool + myPer.K * 0.5;
          let ks = safe ? 4000 + Math.min(km, 50000) * 0.25
                        : -40000 + Math.min(Math.max(km, 0), 40000) * 0.4;
          let mob = 0;
          for (let q = 0; q < 4; q++) {
            const nx = g.x + OR[q][0], ny = g.y + OR[q][1];
            if (!inPal(nx, ny, HOM0, HOM1) || occ[ix(nx, ny)]) continue;
            if (dng[ix(nx, ny)] < cool + 700) continue;
            mob++;
          }
          ks += mob * 1600;
          const cy = SIDE === 'r' ? 8 : 1;
          ks -= (Math.abs(g.x - 4) + Math.abs(g.y - cy)) * 520;
          let cov = 0;
          for (let q = 0; q < mine.length; q++) {
            const d = mine[q];
            if (d.id === p.id || d.moving || d.busy || t < d.cdEnd || d.type === 'K') continue;
            if (geomHit(d.type, d.x, d.y, g.x, g.y, !!bond.C, !!d.turned)) cov++;
          }
          ks += cov * 700;
          for (let q = 0; q < landing.length; q++) {
            const L = landing[q];
            if (L.x === g.x && L.y === g.y && L.t1 - t < travel + cool + 400) { ks -= 7000; break; }
          }
          acts.push({ id: p.id, x: g.x, y: g.y, s: ks, tier: 0, cost: 1, tag: 'king', safe: safe, m: margin });
          continue;
        }

        /* ---- 士：站在九宫就是将的一条命，没事别动 ----
           只有在"自己被瞄准"或开局归位时才挪。                          */
        if (isA) {
          if (!inPal(g.x, g.y, HOM0, HOM1)) continue;
          const dangerNow = curD < cool + 600;
          if (!dangerNow && frac > 0.1) continue;
          if (margin < cool + 350) continue;      // 跑不到安全格就别白占名额
          let as = 20;
          const by = SIDE === 'r' ? 9 : 0;
          if (g.y === by && (g.x === 3 || g.x === 5)) as += 160;
          if (dangerNow) as += 700;
          if (screen[gk]) as += 320;
          if (as > 5) acts.push({ id: p.id, x: g.x, y: g.y, s: as, tier: 3, cost: 1, tag: 'type' });
          continue;
        }

        /* ---- 象：留在家，过河不值；不挡路就不动 ---- */
        if (isE) {
          const dangerNow = curD < cool + 700;
          if (!dangerNow && frac > 0.15) continue;
          let es = inPal(g.x, g.y, HOM0, HOM1) ? 60 : -70;
          const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
          if (cross) es -= 450;
          if (margin < cool + 300) es -= 600;
          if (dangerNow) es += 400;
          if (es > 8) acts.push({ id: p.id, x: g.x, y: g.y, s: es, tier: 3, cost: 1, tag: 'type' });
          continue;
        }

        /* ---- 炮的走位 ---- */
        if (isC) {
          let cs = -8;
          if (!p.ammo) {
            const pads = api.pads(SIDE);
            let dn = 99, df = 99;
            for (let q = 0; q < pads.length; q++) {
              dn = Math.min(dn, Math.abs(p.x - pads[q].x) + Math.abs(p.y - pads[q].y));
              df = Math.min(df, Math.abs(g.x - pads[q].x) + Math.abs(g.y - pads[q].y));
            }
            cs += (dn - df) * 85 + (df === 0 ? 240 : 0);
          } else {
            const hits = countPalaceHits('C', g.x, g.y);
            cs += Math.min(hits, 3) * 80;
            if (foeK && geomHit('C', g.x, g.y, foeK.x, foeK.y, !!bond.C, false)) cs += 170;
            cs -= 12;
          }
          if (margin < cool + 300) cs -= base * 0.8;
          if (curD < cool + 800) cs += 340;
          if (screen[gk]) cs += 260;
          if (cs > 4) acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tier: 2, cost: 1, tag: 'mv' });
          continue;
        }

        /* ---- 车 / 马 / 兵：位置价值 ---- */
        let sc = 0;
        const expo = cool + 350;
        if (margin < expo) sc -= base * (1 - Math.max(0, margin) / expo) * 1.7;
        else sc += 13;

        if (curD < 4800) sc += base * 0.42 * (1 - curD / 4800);
        for (let q = 0; q < landing.length; q++) {
          const L = landing[q];
          if (L.x === g.x && L.y === g.y && L.t1 - t < travel + cool) { sc -= base * 1.35; break; }
        }

        const hits = countPalaceHits(ty, g.x, g.y);
        sc += Math.min(hits, 3) * (isR ? 65 : ty === 'H' ? 55 : 12);
        if (foeK && geomHit(ty, g.x, g.y, foeK.x, foeK.y, !!bond.C, turned)) sc += 210;
        for (let q = 0; q < foeAs.length; q++) {
          if (geomHit(ty, g.x, g.y, foeAs[q].x, foeAs[q].y, !!bond.C, turned)) { sc += 120; break; }
        }

        const d0 = pd(p.x, p.y, PAL0, PAL1), d1 = pd(g.x, g.y, PAL0, PAL1);
        if (protect || thin) {
          sc += (pd(p.x, p.y, HOM0, HOM1) - pd(g.x, g.y, HOM0, HOM1)) * 55;
        } else {
          sc += (d0 - d1) * 17;
        }

        if (intr && intrD <= 3) {
          const di0 = Math.abs(p.x - intr.x) + Math.abs(p.y - intr.y);
          const di1 = Math.abs(g.x - intr.x) + Math.abs(g.y - intr.y);
          if (di0 <= 9) sc += (di0 - di1) * 55;
        }

        if (isGuard) {
          if (intr && intrD <= 4) {
            /* 有人压到家门口：守卫收缩、迎向入侵者，别再去对面换子 */
            const di0 = Math.abs(p.x - intr.x) + Math.abs(p.y - intr.y);
            const di1 = Math.abs(g.x - intr.x) + Math.abs(g.y - intr.y);
            sc += (di0 - di1) * 70;
            const dg = pd(g.x, g.y, HOM0, HOM1);
            if (dg > 4) sc -= 260;
          } else {
            const dg = pd(g.x, g.y, HOM0, HOM1);
            if (dg <= 2) sc += 34; else sc -= (dg - 2) * 60;
            sc += countHitsIn(ty, g.x, g.y, HOM0, HOM1) * 55;  // 能覆盖几个宫格
            sc -= 25;   // 守卫不轻易离开岗位
          }
        }
        if (intrD <= 2 && !isGuard) {
          /* 敌人已经进宫门：所有能回防的子都往回靠 */
          sc += (pd(p.x, p.y, HOM0, HOM1) - pd(g.x, g.y, HOM0, HOM1)) * 45;
        }

        if (screen[gk]) sc += 130;
        if (laneBlocker[curK] && !laneBlocker[gk]) sc -= 320;

        if (isS) {
          const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
          sc += cross ? 38 : 14;
          if (!turned) {
            const back = SIDE === 'r' ? g.y > p.y : g.y < p.y;
            if (back) sc -= 60;
          }
        }
        if (isR) {
          const hy = SIDE === 'r' ? 9 : 0;
          if (p.y === hy && g.y !== hy) sc += 30;
        }
        if (sc >= 12) {
          acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tier: 2, cost: cost, tag: 'mv' });
        }
      }
    }

    if (!acts.length) return [];

    /* ---------------- 10. 将的候选去留 ----------------
       有安全落点：敌人在 4 秒内会到才走（越晚走，情报越新）。
       没有安全落点：敌人 1.5 秒内就到才走——起步就无敌，比原地等死强。   */
    {
      let best = null, bestI = -1;
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (a.tag !== 'king') continue;
        if (!best || a.s > best.s) { best = a; bestI = i; }
      }
      if (best) {
        const curD = Math.min(dng[ix(myK.x, myK.y)], kingChase(myK.x, myK.y));
        let keep = false;
        if (best.safe) keep = curD < 5000;
        else keep = curD < 2000;
        for (let i = acts.length - 1; i >= 0; i--) {
          if (acts[i].tag === 'king' && (i !== bestI || !keep)) acts.splice(i, 1);
        }
        if (keep) {
          for (let i = 0; i < acts.length; i++) {
            if (acts[i].tag === 'king') { acts[i].force = true; break; }
          }
        }
      }
    }

    /* ---------------- 11. 名额分配 ----------------
       命令按数组顺序逐条 pump：炮弹先出膛才不会被新移动占满名额；
       将的逃生在冷却里也要提前排队，名额给它留一个。               */
    acts.sort((a, b) => (a.tier - b.tier) || (b.s - a.s));

    const out = [];
    const used = {};
    let weight = baseWeight;

    /* 冷却中的将：只在一个很窄的窗口里提前排队——
       解冻之后马上就要挨打、而且落点真的安全。太早排队等于闭眼跳。  */
    if (!myK.moving && !myK.busy && myK.q === 0 && t < myK.cdEnd) {
      const dNow = dng[ix(myK.x, myK.y)];
      const untilFree = myK.cdEnd - t;
      if (dNow >= untilFree && dNow < untilFree + 700) {
        const lsK = api.legal(myK.id);
        let bestK = null;
        for (let j = 0; j < lsK.length; j++) {
          const g = lsK[j];
          if (g.kind !== 'move' && g.kind !== 'cap') continue;
          const m = Math.min(dng[ix(g.x, g.y)], kingChase(g.x, g.y)) - myPer.K;
          if (!bestK || m > bestK.m) bestK = { x: g.x, y: g.y, m: m };
        }
        if (bestK && bestK.m > myCd.K + 600) {
          out.push({ id: myK.id, x: bestK.x, y: bestK.y, append: false });
          used[myK.id] = 1;
        }
      }
    }

    /* 将的名额预留：炮的杀着是"不用走过来、随时能开火"，
       将空闲时如果正躺在某门炮的射线上，必须留一个名额随时闪。
       将冷却/移动中时，只要落地后大概率要跑，也提前留。              */
    let reserve = 0;
    {
      const kingIdle = !myK.moving && !myK.busy && myK.q === 0 && t >= myK.cdEnd;
      const kingSoon = !myK.moving && !myK.busy && myK.q === 0 && t < myK.cdEnd && myK.cdEnd - t < 2000;
      let lane = false;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'C' || f.moving) continue;
        if (f.x !== myK.x && f.y !== myK.y) continue;
        if (blockers(f.x, f.y, myK.x, myK.y) > 1) continue;
        lane = true;
        break;
      }
      const kCur = Math.min(dng[ix(myK.x, myK.y)], kingChase(myK.x, myK.y));
      if (myK.q > 0 && !myK.moving) reserve = 1;
      else if ((kingIdle || kingSoon) && (lane || kCur < myCd.K + myPer.K * 1.5)) reserve = 1;
    }
    const limit = Math.max(0, MAXMOV - reserve);

    /* 第一遍：炮击（瞬时出手，只要此刻还有空位就能打出去） */
    for (let i = 0; i < acts.length; i++) {
      const a = acts[i];
      if (a.tag !== 'shot') continue;
      if (used[a.id]) continue;
      if (weight >= MAXMOV - 1e-9) break;
      if (a.s < 8) continue;
      used[a.id] = 1;
      out.push({ id: a.id, x: a.x, y: a.y, append: false });
    }

    /* 第二遍：其余动作，按 tier + 分数，严格按名额排 */
    for (let i = 0; i < acts.length; i++) {
      const a = acts[i];
      if (used[a.id]) continue;
      if (a.tag === 'shot') continue;
      if (out.length >= 60) break;
      if (a.force || weight + a.cost <= limit + 1e-9) {
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        weight += a.cost;
      }
    }
    return out;
  }
};
