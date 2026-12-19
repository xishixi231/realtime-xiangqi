/* ============================================================================
   dsh-bot —— 时间是对手，不是格子数。

   三条和基准不一样的地方：
     1. 所有判断都用「毫秒」而不是「格数」：读 api.cfg / api.rate 现算，
        换种子换物理参数照样成立（每格 3250~7250ms、冷却 0.58~1.02 倍）。
     2. 炮只打「必中」的靶：目标剩余冷却 > 弹道飞行时间才开火，
        否则那一炮一定是空放（对手一起步就躲掉了）。这条是主要的子力来源。
     3. 并发名额是硬约束，先保将的遁走名额，再按分数补；从九宫出发的车
        不占名额，所以它可以在名额满的时候额外出手。
   ========================================================================== */

module.exports = function dshBot(ctx) {
  const ME = (ctx && ctx.side) || 'r';
  const FOE = ME === 'r' ? 'b' : 'r';
  const INF = 1e9;
  const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const JUMPS = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
  const DIRF = { r: -1, b: 1 };

  /* ---- 权重 ---- */
  const W = {
    capMul: 1.20,        // 吃子收益系数
    tradeLoss: 0.80,     // 落地会被反吃时，自身身价的扣分
    expPen: 1.00,        // 落到「冷却期内会被吃到」的格子
    safeAdd: 0.14,       // 落到「没人赶得到」的格子
    flee: 0.65,          // 现在就在别人嘴里，跑掉
    push: 10,             // 靠近敌将（每格）
    hitKing: 1400,        // 站到能打敌将的线上
    hitKingSafe: 900,
    hitGuard: 340,       // 能打敌士
    cover: 145,          // 驻防：这一格能覆盖几个宫格
    ring: 300,
    ringBad: 220,
    pad: 55,             // 没弹药的炮回炮位（3 倍装填）
    merge: 260,
    eleCross: -380,
    shotGuarantee: 2.6,  // 必中一炮的收益 = 目标身价 × 这个数
    shotSnipe: 120,      // 击伤对方护盾（士）的额外分
    kReact: 8500,        // 将：eta 低于这个才动
    kEtaCap: 26000,
    kEta: 13,
    kCnt: 2400,
    kCenter: 800,
    kMob: 8000,
    kCover: 3600,
    kShot: 160000
  };

  function inB(x, y) { return x >= 0 && x < 9 && y >= 0 && y < 10; }
  function inPal(side, x, y) {
    if (x < 3 || x > 5) return false;
    return side === 'r' ? (y >= 7 && y <= 9) : (y >= 0 && y <= 2);
  }
  function palDist(side, x, y) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const y0 = side === 'r' ? 7 : 0, y1 = side === 'r' ? 9 : 2;
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  }
  const i9 = (x, y) => y * 9 + x;

  return {
    interval: 200,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const moveMs = cfg.moveMs, cdR = cfg.cdRatio;
      const maxMov = cfg.maxMov || 3;
      const shotSpeed = cfg.shotSpeed || 2.5;
      const maxMs = cfg.maxMs || 600000;
      const bases = cfg.types;

      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];

      /* ---------- 本方的每格耗时 / 冷却（羁绊已算进去） ---------- */
      const myPer = {}, myCd = {};
      for (const k in bases) {
        const r = api.rate(k) || bases[k];
        myPer[k] = moveMs * r.spd;
        myCd[k] = moveMs * cdR * r.cd;
      }
      const mB = api.bonds() || {};

      /* ---------- 敌方羁绊：规则是公开的，自己按站位推 ---------- */
      const fB = { A: false, E: false, R: false, H: false, C: false, ES: 0 };
      const occ = new Array(90).fill(null);
      for (const p of mine) if (!p.moving) occ[i9(p.x, p.y)] = p;
      for (const p of foes) {
        if (!p.moving) occ[i9(p.x, p.y)] = p;
        if (p.moving) continue;
        if (p.type in fB && inPal(FOE, p.x, p.y)) {
          fB[p.type] = true;
          if (p.type === 'E' && p.star > fB.ES) fB.ES = p.star;
        }
      }
      const fDirect = !!fB.C;
      const FPER = {}, FCD = {};
      for (const k in bases) {
        let spd = bases[k].spd, cd = bases[k].cd;
        if (fB.H) {
          if (k === 'R') { spd = bases.H.spd; cd = bases.H.cd; }
          else if (k === 'H') { spd = bases.R.spd; cd = bases.R.cd; }
        }
        if (k === 'E' && fB.E) {
          const st = fB.ES || 1;
          spd = (st === 2 ? 0.58 : st === 3 ? 0.46 : 0.70);
        }
        FPER[k] = moveMs * spd;
        FCD[k] = moveMs * cdR * cd;
      }

      const myKing = mine.find(p => p.type === 'K') || null;
      const foeKing = foes.find(p => p.type === 'K') || null;
      const MYVAL = p => api.value(p.type, p.star);

      /* ---------- 路径上挡了几个子（不含两端） ---------- */
      function blk(fx, fy, tx, ty) {
        let dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        let dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (occ[i9(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      }
      function pathClear(fx, fy, tx, ty) {
        let dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        let dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (occ[i9(x, y)]) return false;
          x += dx; y += dy;
        }
        return true;
      }

      /* ---------- 敌子什么时候能吃到 (gx,gy) ----------
         移动中的敌人按「先落到它的当前落点、落地冷却、再从那里过来」算；
         落点正好是目标格时落地即吃，不算冷却。 */
      function capTime(f, gx, gy) {
        let sx, sy, ready;
        if (f.moving) {
          sx = f.moving.x; sy = f.moving.y;
          if (sx === gx && sy === gy && f.moving.t1 > t) return f.moving.t1;
          ready = f.moving.t1 + FCD[f.type];
        } else {
          sx = f.x; sy = f.y;
          ready = f.cdEnd > t ? f.cdEnd : t;
        }
        if (sx === gx && sy === gy) return ready;
        const per = FPER[f.type];
        const dx = Math.abs(gx - sx), dy = Math.abs(gy - sy);
        const tp = f.type;

        if (tp === 'R') {
          if (dx && dy) return INF;
          if (!pathClear(sx, sy, gx, gy)) return INF;
          return ready + (dx + dy) * per;
        }
        if (tp === 'C') {
          if (!f.ammo || f.busy) return INF;
          if (dx && dy) return INF;
          const b = blk(sx, sy, gx, gy);
          const need = fDirect ? 0 : 1;
          if (b !== need) return INF;
          return ready + (dx + dy) * per / shotSpeed;
        }
        if (tp === 'H') {
          if (!((dx === 1 && dy === 2) || (dx === 2 && dy === 1))) return INF;
          const lx = sx + (dx === 2 ? (gx > sx ? 1 : -1) : 0);
          const ly = sy + (dy === 2 ? (gy > sy ? 1 : -1) : 0);
          if (occ[i9(lx, ly)]) return INF;
          return ready + 2 * per;
        }
        if (tp === 'E') {
          const n = f.star + 1;
          if (dx !== dy || dx !== n) return INF;
          const sgnx = gx > sx ? 1 : -1, sgny = gy > sy ? 1 : -1;
          for (let k = 1; k < n; k++) if (occ[i9(sx + sgnx * k, sy + sgny * k)]) return INF;
          if (f.star < 2 && (f.side === 'r' ? gy < 5 : gy > 4)) return INF;
          return ready + n * per;
        }
        if (tp === 'S') {
          const dir = DIRF[f.side];
          const crossed = f.side === 'r' ? sy <= 4 : sy >= 5;
          if (dx === 0 && dy === 1 && (gy - sy) === dir) return ready + per;
          if (crossed && dy === 0 && dx === 1) return ready + per;
          return INF;
        }
        if (tp === 'A') {
          if (dx === 1 && dy === 1 && inPal(f.side, gx, gy)) return ready + per;
          return INF;
        }
        if (tp === 'K') {
          if (dx + dy === 1 && inPal(f.side, gx, gy)) return ready + per;
          return INF;
        }
        return INF;
      }

      const shots = api.shots || [];
      function threatAt(gx, gy) {
        let best = INF, n = 0;
        for (let i = 0; i < foes.length; i++) {
          const e = capTime(foes[i], gx, gy);
          if (e < 12000) n++;
          if (e < best) best = e;
        }
        return { eta: best, n: n };
      }
      function shotEta(gx, gy) {   // 已经在飞、且落点是这一格的炮弹
        let best = INF;
        for (let i = 0; i < shots.length; i++) {
          const s = shots[i];
          if (s.side !== FOE) continue;
          if (s.x === gx && s.y === gy && s.t1 < best) best = s.t1;
        }
        return best;
      }

      /* ---------- 从 (gx,gy) 站一个 type 能不能打到 target ---------- */
      function canHit(tp, gx, gy, tx, ty) {
        const dx = tx - gx, dy = ty - gy;
        const adx = Math.abs(dx), ady = Math.abs(dy);
        if (!adx && !ady) return false;
        if (tp === 'R') return (dx === 0 || dy === 0) && blk(gx, gy, tx, ty) === 0;
        if (tp === 'C') return (dx === 0 || dy === 0) && blk(gx, gy, tx, ty) === 1;
        if (tp === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[i9(lx, ly)];
        }
        if (tp === 'S') {
          const d = DIRF[ME];
          if (dx === 0 && dy === d) return true;
          const crossed = ME === 'r' ? gy <= 4 : gy >= 5;
          return crossed && dy === 0 && adx === 1;
        }
        return false;
      }

      /* ---------- 材料 / 收工模式 ---------- */
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) myMat += MYVAL(mine[i]);
      for (let i = 0; i < foes.length; i++) foeMat += MYVAL(foes[i]);
      const lead = myMat - foeMat;
      const frac = t / maxMs;
      const protect = lead > 0 &&
        (frac > 0.86 || (frac > 0.72 && lead >= 400) || (frac > 0.55 && lead >= 900));
      const noGuard = !mB.A;
      const foeGuardList = foes.filter(p => p.type === 'A');

      /* ---------- 并发名额（从九宫出发的车不占名额，API 里 p.x/p.y 就是出发格） ---------- */
      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) continue;
        if (p.type === 'R' && mB.R && inPal(ME, p.x, p.y)) continue;
        movingNow++;
      }
      const slots = Math.max(0, maxMov - movingNow);

      /* ---------- 谁在威胁九宫 ---------- */
      let minPD = 99, intruder = null, intruderD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = palDist(ME, f.x, f.y);
        if (d < minPD) minPD = d;
        if (d <= 2 && d < intruderD) { intruderD = d; intruder = f; }
      }
      const defcon = minPD <= 1 ? 2 : (minPD <= 3 ? 1 : 0);

      /* ---------- 驻防配额：离九宫最近的车/马/炮 ---------- */
      const guardNeed = (protect || noGuard) ? 4 : (defcon === 2 ? 4 : defcon === 1 ? 3 : 2);
      const guardIds = {};
      {
        const cand = mine.filter(p => p.type !== 'K' && p.type !== 'S');
        cand.sort((a, b) => palDist(ME, a.x, a.y) - palDist(ME, b.x, b.y));
        for (let i = 0; i < cand.length && i < guardNeed; i++) guardIds[cand[i].id] = 1;
      }
      let homeCount = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'K') continue;
        if (ME === 'r' ? p.y >= 5 : p.y <= 4) homeCount++;
      }

      /* ---------- 必中一炮的收益：目标剩余冷却 > 弹道飞行时间 ---------- */
      function shotFlight(fromX, fromY, toX, toY) {
        const d = Math.abs(fromX - toX) + Math.abs(fromY - toY);
        return Math.max(1, d) * myPer['C'] / shotSpeed;
      }

      /* ---------- 候选动作 ---------- */
      const acts = [];
      const kingActs = [];
      const shotActs = [];


      const kingDangerNow = myKing ? Math.min(threatAt(myKing.x, myKing.y).eta, shotEta(myKing.x, myKing.y)) : INF;
      const kingAtRisk = kingDangerNow < 12000;

      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || p.q || t < p.cdEnd) continue;
        const ls = api.legal(p.id);
        if (!ls.length) continue;
        const base = MYVAL(p);
        const isKing = p.type === 'K';
        const isGuard = !!guardIds[p.id];
        const cdAfterOwn = myCd[p.type];
        const curK = i9(p.x, p.y);
        const curThreat = threatAt(p.x, p.y).eta;

        /* ===== 炮：只打必中的；没弹药就静止装填（一动装填进度清零） ===== */
        if (p.type === 'C') {
          for (let j = 0; j < ls.length; j++) {
            const g = ls[j];
            if (g.kind !== 'fire' && g.kind !== 'shoot') continue;
            const v = api.at(g.x, g.y);
            if (!v) continue;
            const fl = shotFlight(p.x, p.y, g.x, g.y);
            const left = (v.moving ? v.moving.t1 + FCD[v.type] : v.cdEnd) - t;
            const vv = api.value(v.type, v.star);
            let s = 0;
            if (left > fl + 120) {
              s = vv * W.shotGuarantee + 200;
              if (v.type === 'A') s += W.shotSnipe * 3;
              if (v.type === 'K') s = 900000;
            } else {
              /* 打不死就别浪费弹药 —— 例外：对方士/象这类基准根本不会躲的靶子 */
              continue;
            }
            shotActs.push({ id: p.id, x: g.x, y: g.y, s: s, tag: 'shot' });
          }
          continue;   // 不换位：站着装填/等必中靶
        }

        /* ===== 将 ===== */
        if (isKing) {
          let rushing = false;
          for (let j = 0; j < foes.length; j++) {
            const f = foes[j];
            if (f.moving && f.moving.x === p.x && f.moving.y === p.y) { rushing = true; break; }
          }
          const curEta = Math.min(threatAt(p.x, p.y).eta, shotEta(p.x, p.y));
          if (!rushing && curEta > W.kReact) continue;
          for (let j = 0; j < ls.length; j++) {
            const g = ls[j];
            if (g.kind !== 'move') continue;          // 将只走空位，吃子另有闸门
            const e = threatAt(g.x, g.y);
            const eta = Math.min(e.eta, shotEta(g.x, g.y));
            let ks = Math.min(eta, W.kEtaCap) * W.kEta - e.n * W.kCnt;
            ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (ME === 'r' ? 8 : 1))) * W.kCenter;
            if (shotEta(p.x, p.y) < INF) ks += W.kShot;
            /* 退路 */
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + ORTHO[q][0], ny = g.y + ORTHO[q][1];
              if (!inPal(ME, nx, ny)) continue;
              if (occ[i9(nx, ny)]) continue;
              if (threatAt(nx, ny).eta < 12000) continue;
              mob++;
            }
            ks += mob * W.kMob;
            /* 己方火力覆盖：谁敢站上来吃将，落地就被反吃 */
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d = mine[q];
              if (d.id === p.id || d.moving || d.busy || t < d.cdEnd || d.type === 'K') continue;
              if (canHit(d.type, d.x, d.y, g.x, g.y)) cov++;
            }
            ks += cov * W.kCover;
            kingActs.push({ id: p.id, x: g.x, y: g.y, s: ks, tag: 'king' });
          }
          /* 将吃子：白赚才吃 */
          for (let j = 0; j < ls.length; j++) {
            const g = ls[j];
            if (g.kind !== 'cap') continue;
            const v = api.at(g.x, g.y);
            if (!v) continue;
            const e = threatAt(g.x, g.y);
            if (e.eta < 12000 || e.n > 0) continue;
            let s = api.value(v.type, v.star) * W.capMul + e.eta * 2;
            if (v.type === 'K') s = 900000;
            kingActs.push({ id: p.id, x: g.x, y: g.y, s: s, tag: 'king' });
          }
          continue;
        }

        /* ===== 士：守九宫才有「替死」 ===== */
        if (p.type === 'A' && curThreat > t + 2000 && !kingAtRisk) {
          /* 没直接挨打就绝不离开九宫（替死是免费的命，不能自己丢了） */
          if (inPal(ME, p.x, p.y)) continue;
        }

        /* ===== 驻防子：位置站对了就待命（静止的子照样能吃走进来的敌人） =====
           炮例外：它需要挪到能形成炮线的位置，交给下面的打分决定。 */
        if (isGuard && !intruder && !kingAtRisk && palDist(ME, p.x, p.y) <= 2) continue;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const k = i9(g.x, g.y);
          const th = threatAt(g.x, g.y);
          const gEta = th.eta;
          const victim = api.at(g.x, g.y);
          const isFire = (g.kind === 'fire' || g.kind === 'shoot');
          if (isFire) continue;      // 炮的射击已经在上面的炮分支里判过「必中」

          /* 行军距离 */
          let md;
          if (p.type === 'R' || p.type === 'C') md = Math.abs(g.x - p.x) + Math.abs(g.y - p.y);
          else if (p.type === 'H') md = 2;
          else if (p.type === 'E') md = p.star + 1;
          else md = 1;
          const arrive = t + md * myPer[p.type];
          const escapeT = arrive + cdAfterOwn + 650;
          const exposed = gEta < escapeT;
          const dangerNow = curThreat < t + 400;

          let s = 0;

          /* --- 吃子 --- */
          if (g.kind === 'cap' || isFire) {
            if (!victim) continue;
            const vv = api.value(victim.type, victim.star);
            if (victim.type === 'K') {
              s = fB.A ? 60000 : 900000;
              acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: 'eat' });
              continue;
            }
            s = vv * W.capMul;
            if (exposed) s -= base * W.tradeLoss;
            if (dangerNow && victim.id !== undefined && !exposed) s += base * 0.8;
            if (victim.type === 'A' && inPal(FOE, victim.x, victim.y)) s += 2600;
            if (victim.type === 'C') s += 420;
            if (victim.type === 'S') {
              const inOurHalf = ME === 'r' ? victim.y >= 5 : victim.y <= 4;
              if (inOurHalf) s += 200;
            }
            if (protect && exposed) continue;      // 收工模式不接亏本交换
            acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: 'eat' });
            continue;
          }

          /* --- 象合并 --- */
          if (g.kind === 'merge') {
            s = W.merge - (exposed ? base * 1.2 : 0);
            acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: 'merge' });
            continue;
          }

          /* --- 纯移动 --- */
          if (exposed) s -= base * W.expPen;
          else s += base * W.safeAdd;
          if (dangerNow && !exposed) s += base * W.flee;
          if (dangerNow && exposed) s += base * 0.15;   // 挪一步总比等死强

          /* 有人正冲着这个落点来 */
          for (let q = 0; q < foes.length; q++) {
            const f = foes[q];
            if (f.moving && f.moving.x === g.x && f.moving.y === g.y) { s -= base * 1.6; break; }
          }

          /* 位置价值：站到能打敌将的线上 */
          if (foeKing && !isGuard && canHit(p.type, g.x, g.y, foeKing.x, foeKing.y)) {
            s += W.hitKing;
            if (!exposed) s += W.hitKingSafe;
          }
          if (!isGuard && foeGuardList.length) {
            for (let q = 0; q < foeGuardList.length; q++) {
              if (canHit(p.type, g.x, g.y, foeGuardList[q].x, foeGuardList[q].y)) { s += W.hitGuard; break; }
            }
          }

          if (isGuard) {
            let cov = 0;
            const ys = ME === 'r' ? [7, 8, 9] : [0, 1, 2];
            for (let a = 0; a < 3; a++) for (let x = 3; x <= 5; x++) {
              if (x === g.x && ys[a] === g.y) continue;
              if (canHit(p.type, g.x, g.y, x, ys[a])) cov++;
            }
            s += cov * W.cover;
            const dA = palDist(ME, g.x, g.y);
            if (dA === 1 || dA === 2) s += W.ring;
            else if (dA === 0) s -= W.ring * 0.8;
            else s -= W.ringBad + (dA - 2) * 80;
          } else if (foeKing && !protect && !noGuard) {
            const d0 = Math.abs(p.x - foeKing.x) + Math.abs(p.y - foeKing.y);
            const d1 = Math.abs(g.x - foeKing.x) + Math.abs(g.y - foeKing.y);
            const pw = defcon === 2 ? 0 : (defcon === 1 ? 2 : W.push);
            s += (d0 - d1) * pw;
          }
          if (protect) s += (palDist(ME, p.x, p.y) - palDist(ME, g.x, g.y)) * 120;

          /* 家里只剩这么几个子就不许全跑出去 */
          const pIn = ME === 'r' ? p.y >= 5 : p.y <= 4;
          const gIn = ME === 'r' ? g.y >= 5 : g.y <= 4;
          if (pIn && !gIn && homeCount <= 2) s -= 4000;
          if (!pIn && gIn && homeCount < 3) s += 500;

          /* 护驾 */
          if (intruder && (defcon === 2 || Math.abs(p.x - intruder.x) + Math.abs(p.y - intruder.y) <= 7)) {
            const gw = defcon === 2 ? 70 : 26;
            const d0 = Math.abs(p.x - intruder.x) + Math.abs(p.y - intruder.y);
            const d1 = Math.abs(g.x - intruder.x) + Math.abs(g.y - intruder.y);
            s += (d0 - d1) * gw;
          }

          if (p.type === 'E') {
            const cross = ME === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) s += W.eleCross;
          }
          if (p.type === 'S') {
            const crossed = ME === 'r' ? g.y <= 4 : g.y >= 5;
            s += crossed ? 45 : 15;
          }
          if (p.type === 'R') {
            const homeY = ME === 'r' ? 9 : 0;
            if (g.y !== homeY) s += 50;
          }
          if (p.type === 'A') {
            const baseY = ME === 'r' ? 9 : 0;
            s += (g.y === baseY && (g.x === 3 || g.x === 5)) ? 340 : -50;
          }


          acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: 'move' });
        }
      }

      /* ---------- 名额分配 ---------- */
      const out = [];
      const used = {};
      let count = 0;
      const lim = (kingAtRisk && slots > 1) ? slots - 1 : slots;
      function take(a, force) {
        if (!a || used[a.id]) return false;
        if (!force && count >= lim) return false;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        count++;
        return true;
      }

      /* 1. 将的让位永远第一 */
      kingActs.sort((a, b) => b.s - a.s);
      if (kingActs.length) take(kingActs[0], true);

      /* 2. 必中的炮击（不占移动名额，但仍要 pump 那一刻有名额） */
      shotActs.sort((a, b) => b.s - a.s);
      for (let i = 0; i < shotActs.length; i++) take(shotActs[i]);

      /* 3. 宫门口的敌人：硬优先级 */
      const urgent = [];
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (a.tag !== 'eat') continue;
        const v = api.at(a.x, a.y);
        if (v && palDist(ME, v.x, v.y) <= 1) urgent.push(a);
      }
      urgent.sort((a, b) => b.s - a.s);
      for (let i = 0; i < urgent.length; i++) take(urgent[i]);

      /* 4. 其余按分数 */
      acts.sort((a, b) => b.s - a.s);
      for (let i = 0; i < acts.length; i++) take(acts[i]);

      return out;
    }
  };
};
