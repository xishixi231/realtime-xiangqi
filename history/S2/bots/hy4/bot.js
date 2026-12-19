/* ============================================================================
   hy4 · 即时象棋 bot

   一切判断都换算成「毫秒」。物理参数每局浮动，所以每个耗时都从 api.cfg 现算，
   绝不写死 5000ms 之类的常数。

   三条骨架：
   1) dang[k] 威胁图：从现在起，最快多少毫秒后会有敌子能吃掉站在 k 格上的我子。
      用真实几何（车线阻挡 / 炮架 / 马腿 / 象眼 / 九宫边界）铺开，而不是 api.legal，
      因为 legal 只回答「现在能打到谁」，回答不了「我把子落到空格上之后谁打得着我」。
   2) 冷却是唯一破绽：我落地后有 myCd 毫秒动不了。落点安全 <=> dang > 到达时刻 + myCd。
      反过来，敌子在冷却里（或正在飞、落地窗口已知）就是确定的猎物。
   3) 全部对局都死于「将」被吃，不是子力。所以进攻的终点是拆掉两隻士、再摸将；
      防守的第一要务是让将永远有一个能跑的名额与一条能跑的格。
   ========================================================================== */
module.exports = function hy4(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const MP0 = SIDE === 'r' ? 7 : 0, MP1 = SIDE === 'r' ? 9 : 2;   // 我方九宫行
  const FP0 = SIDE === 'r' ? 0 : 7, FP1 = SIDE === 'r' ? 2 : 9;   // 敌方九宫行
  const FWD = SIDE === 'r' ? -1 : 1;                               // 我方兵前进方向
  const FFWD = -FWD;                                               // 敌方兵前进方向
  const BASEY = SIDE === 'r' ? 9 : 0;
  const INF = 1e9;
  const TY = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const TIX = { R: 0, H: 1, C: 2, E: 3, A: 4, K: 5, S: 6 };
  const ESPD = [0.70, 0.70, 0.58, 0.46];
  const D4 = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const J8 = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const DG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

  const ix = (x, y) => y * 9 + x;
  const inB = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
  const inP = (x, y, y0, y1) => x >= 3 && x <= 5 && y >= y0 && y <= y1;
  const md = (ax, ay, bx, by) => Math.abs(ax - bx) + Math.abs(ay - by);

  /* ---------------- 可调权重（所有数字判断集中在这里） ---------------- */
  const W = {
    react: 5000,        // 将：当前格危险早于 myCd+这个值才考虑挪
    kHard: 900,         // 将：落点在 myCd+这个值内会被打到 → 直接否
    kEta: 0.62,         // 将：落点安全时长权重
    kCap: 45000,        // 将：eta 封顶
    kMob: 2600,         // 将：每个安全邻格
    kCov: 5200,         // 将：每个己方能还手的子
    kCenter: 800,       // 将：偏离宫中心
    kShield: 300,       // 将：宫里还有士
    kNow: 60000,        // 将：此刻正在挨打，必须动
    capSure: 1.3,       // 确定命中的吃子倍率
    capGamble: 0.35,    // 不确定命中的吃子倍率（炮击专用为主）
    capSureBonus: 220,  // 确定命中额外分
    capCannon: 320,     // 吃掉敌炮
    capIntruder: 1500,  // 吃掉杀到我家门口的敌子
    capPawnHome: 220,   // 吃掉进入我半场的敌兵
    capShield: 4600,    // 拆敌方士
    capKingWin: 200000, // 无士时将 = 直接赢
    capKingShield: 40000, // 有士时将 = 拆一层命
    predMul: 1.05,      // 预判落地倍率
    predBonus: 260,
    clashMul: 0.9,      // 对撞反杀
    clashBonus: 300,
    riskMul: 1.25,      // 落地被反吃的惩罚
    safePen: 1.7,       // 落点不安全的惩罚系数（×自身身价）
    safeBonus: 26,
    fleeBonus: 0.5,     // 当前格危险时逃走的加分
    hitsR: 78,          // 从落点能打到敌方九宫几格（车）
    hits: 62,           // 其他兵种
    hitKing: 300,       // 能打到敌将
    hitShield: 260,     // 能打到敌士
    push: 22,           // 朝敌方九宫压
    pushS: 40,          // 兵额外压
    screen: 130,        // 用身体挡炮线
    bondC: 340,         // 炮走进九宫开「直射」羁绊
    minMove: 12,        // 位置分低于此就不动
    minType: 10,
    mergeBonus: 520     // 双象汇合（白赚的升星 + 腾出补象位）
  };

  /* ---------------- 复用缓冲（避免每回合制造大量垃圾） ---------------- */
  const OCC = new Array(90).fill(null);
  const DANG = new Float64Array(90);
  const SCR = new Uint8Array(90);
  const LAND = new Float64Array(90);      // 移动中敌子的落地时刻（相对 ms）
  const LANDW = new Float64Array(90);     // 落地窗口结束
  const LANDV = new Float64Array(90);     // 落地敌子身价
  const LANDT = new Int8Array(90);        // 落地敌子兵种码
  const CHSRC = new Int16Array(90);       // 对撞反杀：我该去的出发格，-1 无
  const CHVAL = new Float64Array(90);
  const HC = new Int16Array(90 * 7);      // hitsFrom 缓存

  const FPSQ = [];
  for (let y = FP0; y <= FP1; y++) for (let x = 3; x <= 5; x++) FPSQ.push(ix(x, y));
  const MPSQ = [];
  for (let y = MP0; y <= MP1; y++) for (let x = 3; x <= 5; x++) MPSQ.push(ix(x, y));

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t, cfg = api.cfg;
      const MM = cfg.moveMs, CDR = cfg.cdRatio;
      const MAXMOV = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;
      const RELOAD = cfg.reloadMs || 3000;
      const MAXMS = cfg.maxMs || 600000;

      const mine = api.mine(), foes = api.foes();
      let myK = null, foeK = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foeK || foes[i];
      if (!myK) return [];

      /* ---------- 1. 双方真实倍率 ---------- */
      const MPER = {}, MCD = {};
      for (let i = 0; i < TY.length; i++) {
        const r = api.rate(TY[i]) || { spd: 1, cd: 1 };
        MPER[TY[i]] = MM * r.spd;
        MCD[TY[i]] = MM * CDR * r.cd;
      }
      const FB = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || !inP(f.x, f.y, FP0, FP1)) continue;
        if (f.type === 'A' || f.type === 'E' || f.type === 'R' ||
            f.type === 'H' || f.type === 'C') FB[f.type] = 1;
        if (f.type === 'E' && f.star > FB.EStar) FB.EStar = f.star;
      }
      const FPER = {}, FCD = {};
      for (let i = 0; i < TY.length; i++) {
        const b = cfg.types[TY[i]] || { spd: 1, cd: 1 };
        FPER[TY[i]] = MM * b.spd;
        FCD[TY[i]] = MM * CDR * b.cd;
      }
      if (FB.H) {
        let a = FPER.R; FPER.R = FPER.H; FPER.H = a;
        a = FCD.R; FCD.R = FCD.H; FCD.H = a;
      }
      if (FB.E) FPER.E = MM * ESPD[Math.max(1, Math.min(3, FB.EStar || 1))];

      const MYB = api.bonds() || {};
      const foePads = api.pads(FOE);
      const myPads = api.pads(SIDE);

      /* ---------- 2. 占用表（只有静止的子占格） ---------- */
      OCC.fill(null);
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) OCC[ix(p.x, p.y)] = p;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) OCC[ix(f.x, f.y)] = f;
      }

      const lineBlock = (fx, fy, tx, ty) => {
        const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (OCC[ix(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      };

      /* ---------- 3. 威胁图 ---------- */
      DANG.fill(INF);
      SCR.fill(0);
      LAND.fill(INF); LANDW.fill(-1); LANDV.fill(0); LANDT.fill(0);
      CHSRC.fill(-1); CHVAL.fill(0);
      HC.fill(-1);

      function mark(x, y, e) {
        if (x < 0 || x > 8 || y < 0 || y > 9) return;
        const k = ix(x, y);
        if (e < DANG[k]) DANG[k] = e;
      }

      /* 以 (fx,fy) 为原点，假设敌子 base 毫秒后能行动，把它所有杀着写进 DANG */
      function spread(f, fx, fy, base) {
        const ty = f.type, per = FPER[ty], st = f.star || 1;
        if (ty === 'R') {
          for (let d = 0; d < 4; d++) {
            const dx = D4[d][0], dy = D4[d][1];
            let x = fx + dx, y = fy + dy, n = 0;
            while (inB(x, y) && n < 10) {
              n++;
              mark(x, y, base + n * per);
              if (OCC[ix(x, y)]) break;
              x += dx; y += dy;
            }
          }
        } else if (ty === 'C') {
          /* 装填等待：无弹药时按是否站在炮位估算 */
          let rate = 1;
          for (let q = 0; q < foePads.length; q++) {
            if (foePads[q].x === fx && foePads[q].y === fy) { rate = 3; break; }
          }
          const rw = f.ammo ? 0 : RELOAD / rate;
          for (let d = 0; d < 4; d++) {
            const dx = D4[d][0], dy = D4[d][1];
            let x = fx + dx, y = fy + dy, n = 0, cnt = 0, g = 0;
            while (inB(x, y) && g++ < 10) {
              n++;
              if (FB.C ? (cnt === 0 || cnt === 1) : cnt === 1) {
                mark(x, y, base + rw + n * per / SHOT);
              }
              if (OCC[ix(x, y)]) cnt++;
              x += dx; y += dy;
            }
          }
        } else if (ty === 'H') {
          for (let j = 0; j < 8; j++) {
            const dx = J8[j][0], dy = J8[j][1];
            const nx = fx + dx, ny = fy + dy;
            if (!inB(nx, ny)) continue;
            const lx = fx + (dx === 2 ? 1 : dx === -2 ? -1 : 0);
            const ly = fy + (dy === 2 ? 1 : dy === -2 ? -1 : 0);
            if (OCC[ix(lx, ly)]) continue;
            mark(nx, ny, base + 2 * per);
          }
        } else if (ty === 'E') {
          const n = st + 1;
          for (let j = 0; j < 4; j++) {
            const dx = DG[j][0], dy = DG[j][1];
            const nx = fx + dx * n, ny = fy + dy * n;
            if (!inB(nx, ny)) continue;
            if (st < 2) {
              const cross = FOE === 'r' ? ny <= 4 : ny >= 5;
              if (cross) continue;
            }
            let ok = true;
            for (let q = 1; q < n; q++) {
              if (OCC[ix(fx + dx * q, fy + dy * q)]) { ok = false; break; }
            }
            if (ok) mark(nx, ny, base + n * per);
          }
        } else if (ty === 'A') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + DG[j][0], ny = fy + DG[j][1];
            if (inP(nx, ny, FP0, FP1)) mark(nx, ny, base + per);
          }
        } else if (ty === 'K') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + D4[j][0], ny = fy + D4[j][1];
            if (inP(nx, ny, FP0, FP1)) mark(nx, ny, base + per);
          }
        } else if (ty === 'S') {
          mark(fx, fy + FFWD, base + per);
          const cross = FOE === 'r' ? fy <= 4 : fy >= 5;
          if (cross) { mark(fx - 1, fy, base + per); mark(fx + 1, fy, base + per); }
        }
      }

      const movingFoes = [];
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) {
          movingFoes.push(f);
          const tx = f.moving.x, ty = f.moving.y;
          const landIn = Math.max(0, f.moving.t1 - t);
          const k = ix(tx, ty);
          mark(tx, ty, landIn);                      // 落地那一下就在吃人
          if (landIn < LAND[k]) {
            LAND[k] = landIn;
            LANDW[k] = landIn + FCD[f.type];
            LANDV[k] = api.value(f.type, f.star);
            LANDT[k] = TIX[f.type] + 1;
          }
          spread(f, tx, ty, landIn + FCD[f.type]);   // 解冻后再出手
          /* 对撞反杀：相邻互换，我后起步必胜（policy=later） */
          const ax = f.x, ay = f.y;
          if (md(ax, ay, tx, ty) === 1) {
            const v = OCC[k];
            if (v && v.side === SIDE && v.type !== 'K') {
              const src = ix(ax, ay);
              if (CHVAL[k] < api.value(f.type, f.star)) {
                CHSRC[k] = src;
                CHVAL[k] = api.value(f.type, f.star);
              }
            }
          }
        } else {
          let base = f.busy ? 2600 : Math.max(0, f.cdEnd - t);
          spread(f, f.x, f.y, base);
        }
      }

      /* 已经出膛的弹：炮手 busy 了，威胁图看不见，弹却照飞 */
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE) continue;
        const e = sh.t1 - t;
        if (e > 0) mark(sh.x, sh.y, e);
      }

      /* 挡炮线：站到敌炮与我将之间，那条线立刻废掉 */
      {
        let foeAmmo = false;
        for (let i = 0; i < foes.length; i++) if (foes[i].type === 'C' && foes[i].ammo) foeAmmo = true;
        if (foeAmmo) {
          for (let i = 0; i < foes.length; i++) {
            const f = foes[i];
            if (f.type !== 'C' || !f.ammo || f.moving) continue;
            if (f.y !== myK.y && f.x !== myK.x) continue;
            if (lineBlock(f.x, f.y, myK.x, myK.y) > 1) continue;
            const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
            const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
            let x = f.x + dx, y = f.y + dy, g = 0;
            while ((x !== myK.x || y !== myK.y) && g++ < 10) {
              SCR[ix(x, y)] = 1;
              x += dx; y += dy;
            }
          }
        }
      }

      /* ---------- 4. 站位几何 ---------- */
      function canHit(ty, gx, gy, tx, ty2) {
        const dx = tx - gx, dy = ty2 - gy;
        if (!dx && !dy) return false;
        const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
        if (ty === 'R') return (dx === 0 || dy === 0) && lineBlock(gx, gy, tx, ty2) === 0;
        if (ty === 'C') {
          if (dx && dy) return false;
          const b = lineBlock(gx, gy, tx, ty2);
          return MYB.C ? (b === 0 || b === 1) : b === 1;
        }
        if (ty === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !OCC[ix(lx, ly)];
        }
        if (ty === 'S') {
          if (dx === 0 && dy === FWD) return true;
          const cross = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return cross && ady === 0 && adx === 1;
        }
        if (ty === 'E') {
          const n = 2; /* 只用于粗略评估，按 1 星算 */
          return adx === n && ady === n;
        }
        return false;
      }

      function hitsFrom(ty, gx, gy) {
        const hk = ix(gx, gy) * 7 + TIX[ty];
        const c = HC[hk];
        if (c >= 0) return c;
        let n = 0;
        for (let q = 0; q < FPSQ.length; q++) {
          const k = FPSQ[q];
          if (canHit(ty, gx, gy, k % 9, (k / 9) | 0)) n++;
        }
        HC[hk] = n;
        return n;
      }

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

      /* ---------- 5. 大局 ---------- */
      const foeShields = [];
      let myShieldN = 0;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type === 'A' && !f.moving && inP(f.x, f.y, FP0, FP1)) foeShields.push(f);
      }
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'A' && !p.moving && inP(p.x, p.y, MP0, MP1)) myShieldN++;
      }
      let intruderD = 99;
      for (let i = 0; i < foes.length; i++) {
        const d = mpalDist(foes[i].x, foes[i].y);
        if (d < intruderD) intruderD = d;
      }
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) myMat += api.value(mine[i].type, mine[i].star);
      for (let i = 0; i < foes.length; i++) foeMat += api.value(foes[i].type, foes[i].star);
      const frac = t / MAXMS;
      const protect = myMat - foeMat > 900 && frac > 0.78;

      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].moving) movingNow++;
      let slots = Math.max(0, MAXMOV - movingNow);
      const kingD = DANG[ix(myK.x, myK.y)];

      /* ---------- 6. 行动耗时 / 解冻时刻 ---------- */
      function arrTime(p, g) {
        const ty = p.type;
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (ty === 'C' && (g.kind === 'fire' || g.kind === 'shoot')) {
          return (dx + dy) * MPER.C / SHOT;
        }
        if (ty === 'R' || ty === 'C') return (dx + dy) * MPER[ty];
        if (ty === 'H') return 2 * MPER.H;
        if (ty === 'E') return dx * MPER.E;
        return MPER[ty];
      }
      function freeIn(p) {
        if (p.moving) return Math.max(0, p.moving.t1 - t) + FCD[p.type];
        return Math.max(0, p.cdEnd - t);
      }

      /* ---------- 7. 双象汇合（同一回合各下一令 → 同时落地 → 升星） ---------- */
      let mergePair = null;
      {
        const es = [];
        for (let i = 0; i < mine.length; i++) {
          const p = mine[i];
          if (p.type !== 'E' || p.star >= 3 || p.moving || p.busy || p.q || t < p.cdEnd) continue;
          es.push(p);
        }
        for (let a = 0; a < es.length && !mergePair; a++) {
          for (let b = a + 1; b < es.length; b++) {
            if (es[a].star !== es[b].star) continue;
            const la = api.legal(es[a].id), lb = api.legal(es[b].id);
            const setB = {};
            for (let j = 0; j < lb.length; j++) if (lb[j].kind === 'move') setB[ix(lb[j].x, lb[j].y)] = lb[j];
            for (let j = 0; j < la.length; j++) {
              const g = la[j];
              if (g.kind !== 'move') continue;
              const k = ix(g.x, g.y);
              if (!setB[k]) continue;
              mergePair = { a: es[a], b: es[b], x: g.x, y: g.y };
              break;
            }
            if (mergePair) break;
          }
        }
      }

      /* ---------- 8. 候选动作打分 ---------- */
      const acts = [];
      const idle = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || p.q || t < p.cdEnd) continue;
        idle.push(p);
      }

      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        const ty = p.type;
        const base = api.value(ty, p.star);
        const isK = ty === 'K';
        const myCool = MCD[ty];
        const curK = ix(p.x, p.y);
        const curD = DANG[curK];
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const gk = ix(g.x, g.y);
          const arr = arrTime(p, g);
          const margin = DANG[gk] - arr;         // 落地后还有多久才被打到
          const expo = myCool + 500;
          let s = 0, tag = 'move';

          /* 8a. 对撞反杀：敌子正飞进我这一格，我后起步去它的出发格 */
          if (CHSRC[curK] >= 0 && ix(g.x, g.y) === CHSRC[curK] && ty !== 'A' && ty !== 'E') {
            const fv = CHVAL[curK];
            let cs = fv * W.clashMul + W.clashBonus;
            if (fv >= 300) cs += fv * 0.4;
            if (margin < myCool + 600) cs -= base * 0.9;
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'clash' });
            continue;
          }

          /* 8b. 吃子 / 炮击 */
          const victim = (g.kind === 'cap' || g.kind === 'fire' || g.kind === 'shoot')
            ? OCC[gk] : null;
          if (victim && victim.side === FOE) {
            const vv = api.value(victim.type, victim.star);
            const fin = freeIn(victim);
            const sure = arr + 40 < fin;
            const isShot = g.kind === 'fire' || g.kind === 'shoot';
            if (isK && !sure && margin < 12000) continue;
            if (!sure && !isShot && victim.type !== 'K' && victim.type !== 'A' &&
                (vv < base * 0.85 || margin < myCool + 600)) continue;

            const isShield = victim.type === 'A' && inP(victim.x, victim.y, FP0, FP1);
            let sc;
            if (victim.type === 'K') {
              sc = foeShields.length ? W.capKingShield : W.capKingWin;
              if (!sure) sc = Math.min(sc, 2600);
            } else if (isShield) {
              sc = W.capShield + (foeShields.length <= 1 ? 1400 : 0);
            } else {
              sc = vv * (sure ? W.capSure : W.capGamble);
            }
            if (sure) sc += W.capSureBonus;
            if (victim.type === 'C') sc += W.capCannon;
            if (mpalDist(victim.x, victim.y) <= 2) sc += W.capIntruder;
            if (victim.type === 'S') {
              const inOurHalf = SIDE === 'r' ? victim.y >= 5 : victim.y <= 4;
              if (inOurHalf) sc += W.capPawnHome;
            }
            if (protect && margin < myCool + 500) continue;
            if (margin < myCool + 500) {
              sc -= base * (1 - Math.max(0, margin) / (myCool + 500)) * W.riskMul;
            }
            acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'eat' });
            continue;
          }

          /* 8c. 预判落地：空格里，敌子马上要落进来，我踩它的冷却窗口 */
          if (LAND[gk] < INF && !isK && ty !== 'E' &&
              arr > LAND[gk] + 40 && arr < LANDW[gk] - 40) {
            const fv = LANDV[gk];
            let sc = fv * W.predMul + W.predBonus;
            if (LANDT[gk] - 1 === TIX.K) sc = foeShields.length ? 30000 : 200000;
            if (margin < myCool + 400) sc -= base * 0.7;
            acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'predict' });
            continue;
          }

          /* 8d. 将：只在真要挨打时才挪，落点按"能活多久"打分 */
          if (isK) {
            if (curD > myCool + W.react) continue;
            if (margin < myCool + W.kHard) continue;
            let ks = Math.min(Math.max(margin, 0), W.kCap) * W.kEta;
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + D4[q][0], ny = g.y + D4[q][1];
              if (!inP(nx, ny, MP0, MP1)) continue;
              if (OCC[ix(nx, ny)]) continue;
              if (DANG[ix(nx, ny)] < myCool) continue;
              mob++;
            }
            ks += mob * W.kMob;
            ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * W.kCenter;
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d2 = mine[q];
              if (d2.id === p.id || d2.moving || d2.busy || t < d2.cdEnd || d2.type === 'K') continue;
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y)) cov++;
            }
            ks += cov * W.kCov;
            if (myShieldN > 0) ks += W.kShield;
            if (curD < myCool + 1200) ks += W.kNow;
            acts.push({ id: p.id, x: g.x, y: g.y, s: ks, tag: 'king' });
            continue;
          }

          /* 8e. 士：待在九宫角上当替死护盾，没事别动 */
          if (ty === 'A') {
            const isCorner = (g.y === BASEY && (g.x === 3 || g.x === 5));
            const curCorner = (p.y === BASEY && (p.x === 3 || p.x === 5));
            if (curD > 2600 && !(!curCorner && frac < 0.15)) continue;
            let as = inP(g.x, g.y, MP0, MP1) ? (isCorner ? 600 : -400) : -30000;
            if (curD < 2600) as += 2600;
            if (margin < myCool + 500) as -= 1500;
            acts.push({ id: p.id, x: g.x, y: g.y, s: as, tag: 'type' });
            continue;
          }

          /* 8f. 象：守家触发羁绊，别过河送 */
          if (ty === 'E') {
            let es = -3;
            if (inP(g.x, g.y, MP0, MP1)) es += 60;
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) es -= 400;
            if (margin < myCool + 500) es -= base * 0.8;
            if (curD < 2600) es += 900;
            acts.push({ id: p.id, x: g.x, y: g.y, s: es, tag: 'type' });
            continue;
          }

          /* 8g. 炮：没弹回炮位（×3 装填）；有弹找线，顺手开「直射」羁绊 */
          if (ty === 'C') {
            let cs = -6;
            if (!p.ammo) {
              let dNow = 99, dNew = 99;
              for (let q = 0; q < myPads.length; q++) {
                dNow = Math.min(dNow, md(p.x, p.y, myPads[q].x, myPads[q].y));
                dNew = Math.min(dNew, md(g.x, g.y, myPads[q].x, myPads[q].y));
              }
              cs += (dNow - dNew) * 90;
              if (dNew === 0) cs += 260;
            }
            cs += Math.min(hitsFrom('C', g.x, g.y), 2) * 80;
            if (foeK && canHit('C', g.x, g.y, foeK.x, foeK.y)) cs += 200;
            for (let q = 0; q < foeShields.length; q++) {
              if (canHit('C', g.x, g.y, foeShields[q].x, foeShields[q].y)) { cs += 100; break; }
            }
            if (!MYB.C && inP(g.x, g.y, MP0, MP1)) cs += W.bondC;
            if (margin < myCool + 500) cs -= base * 0.7;
            if (curD < 3000) cs += base * 0.4;
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'type' });
            continue;
          }

          /* 8h. 车 / 马 / 兵：位置价值 */
          let ps = -6;
          if (margin < expo) ps -= base * (1 - Math.max(0, margin) / expo) * W.safePen;
          else ps += W.safeBonus;
          const fleeing = curD < 4200;
          if (fleeing) ps += base * W.fleeBonus * (1 - Math.max(0, curD) / 4200);
          ps += Math.min(hitsFrom(ty, g.x, g.y), 3) * (ty === 'R' ? W.hitsR : W.hits);
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y)) ps += W.hitKing;
          for (let q = 0; q < foeShields.length; q++) {
            if (canHit(ty, g.x, g.y, foeShields[q].x, foeShields[q].y)) {
              ps += W.hitShield; break;
            }
          }
          const dNow = fpalDist(p.x, p.y), dNew = fpalDist(g.x, g.y);
          if (protect) ps += 30 + (mpalDist(p.x, p.y) - mpalDist(g.x, g.y)) * 120;
          else ps += (dNow - dNew) * (ty === 'S' ? W.pushS : W.push);
          if (SCR[gk]) ps += W.screen;
          if (ty === 'S') {
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            ps += cross ? 60 : 26;
            if (dNew === 0) ps += 60;
          }
          if (ty === 'R' && p.y === BASEY && g.y !== BASEY) ps += 40;
          for (let q = 0; q < movingFoes.length; q++) {
            const f = movingFoes[q];
            if (f.moving.x === g.x && f.moving.y === g.y) { ps -= base * 1.5; break; }
          }
          acts.push({ id: p.id, x: g.x, y: g.y, s: ps, tag: 'move' });
        }
      }

      /* ---------- 9. 名额分配 ---------- */
      const out = [];
      const used = {};
      let count = 0;
      let lim = slots;
      if (kingD < 12000 && slots > 1) lim = slots - 1;

      function take(a) {
        if (!a || count >= lim || used[a.id]) return false;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        count++;
        return true;
      }

      /* 双象汇合要同时占两个名额，且必须排在最前面一起下达 */
      if (mergePair && slots >= 2 && kingD > MCD.K * 0.7 && lim >= 2 &&
          !used[mergePair.a.id] && !used[mergePair.b.id]) {
        out.push({ id: mergePair.a.id, x: mergePair.x, y: mergePair.y, append: false });
        out.push({ id: mergePair.b.id, x: mergePair.x, y: mergePair.y, append: false });
        used[mergePair.a.id] = 1; used[mergePair.b.id] = 1;
        count += 2;
      }

      /* 将的让位永远最优先 */
      let bestKing = null;
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (a.tag === 'king' && (!bestKing || a.s > bestKing.s)) bestKing = a;
      }
      if (bestKing) take(bestKing);

      acts.sort((a, b) => b.s - a.s);
      for (let i = 0; i < acts.length && count < lim; i++) {
        const a = acts[i];
        if (a.tag === 'king') continue;
        if ((a.tag === 'move' && a.s < W.minMove) ||
            (a.tag === 'type' && a.s < W.minType)) continue;
        take(a);
      }
      return out;
    }
  };
};
