/* ============================================================================
   dsh2 —— 实时象棋 bot

   设计主线（都是引擎里真实存在的机制，不是经验参数）：

   1. 【唯一破绽 = 冷却】移动中的子不可被吃。一个子落地后有 cdFor 毫秒不能动，
      这段时间它是**确定的**猎物。所以"能不能吃"不是几何问题，是时间问题：
      我的到达时刻 < 目标的解冻时刻 ⇒ 这一口必中，对方再聪明也躲不掉。

   2. 【预判落地】对方正在移动时，落点是公开的（moving.x/y + t1）。
      在 [t1, t1 + fCd] 这个窗口里落子，等于在它解冻之前踩上去 —— 也是确定命中。
      这招对"刚起步的将"特别好使。

   3. 【对撞反杀】later 策略：相邻两格互换时，**起步晚的一方赢**。
      对方朝我的子走过来（o.from→o.to 正好和我互换），我后起步就能白杀它，
      而且我的子还活着。基线 AI（包括 hunter）完全不看对撞，这是白送的钱。

   4. 【炮是时间武器】炮不移动，隔一个炮架就能打；飞行时间 = 距离 × per / shotSpeed。
      同一行/列的炮 = 定时炸弹，随时可能把我将的落地窗口变成死期。

   所以本程序不写"离敌人几格"这种几何判断，全部换成**毫秒**：
   每个格子算"最快多少毫秒之后会有敌子能打到这一格"，落点安全 = 这个数
   大于我落地后的冷却时长。
   ========================================================================== */

module.exports = function dsh2Bot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';

  /* 九宫与象羁绊倍率是规则常量（不随种子浮动），物理参数一律从 api.cfg 读 */
  const MP0 = SIDE === 'r' ? 7 : 0, MP1 = SIDE === 'r' ? 9 : 2;   // 我方九宫 y
  const FP0 = SIDE === 'r' ? 0 : 7, FP1 = SIDE === 'r' ? 2 : 9;   // 敌方九宫 y
  const FWD = SIDE === 'r' ? -1 : 1;
  const ESPD = [0.70, 0.70, 0.58, 0.46];        // 象羁绊移速（按九宫象星级）
  const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const INF = 1e9;

  const ix = (x, y) => y * 9 + x;
  const inB = (x, y) => x >= 0 && x <= 8 && y >= 0 && y <= 9;
  const inPal = (x, y, y0, y1) => x >= 3 && x <= 5 && y >= y0 && y <= y1;
  const DIRS = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const JUMPS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

  /* 每局复用同一批临时缓冲：每回合都 new 90 长度数组 + 几百个动作对象，
     6000 回合下来会把 GC 顶到 50ms 预算里去（实测出现过 41ms 的尖峰）。 */
  const _dang = new Array(90).fill(INF);
  const _occ = new Array(90).fill(null);
  const _hit = new Int16Array(90 * 7);        // 缓存 hitsFrom(type, square)
  const FPSQ = [];
  for (let yy = FP0; yy <= FP1; yy++) for (let xx = 3; xx <= 5; xx++) FPSQ.push(xx + yy * 9);

  /* 到敌方九宫矩形的最短曼哈顿距离 */
  function fpalDist(x, y) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < FP0 ? FP0 - y : (y > FP1 ? y - FP1 : 0);
    return dx + dy;
  }

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM = cfg.moveMs;                 // 每格基准（每局浮动）
      const CDR = cfg.cdRatio;               // 冷却比例（每局浮动）
      const MAXMOV = cfg.maxMov || 3;        // 并发上限（每局浮动，2~5）
      const SHOT = cfg.shotSpeed || 2.5;     // 弹速（每局浮动）
      const RELOAD = cfg.reloadMs || 3000;   // 炮装填（每局浮动）

      const mine = api.mine();
      const foes = api.foes();
      let myK = null, foeK = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foes[i];
      if (!myK) return [];

      /* ---------------- 1. 双方兵种实际倍率 ----------------
         我方的用 api.rate()（羁绊已算进去）；敌方拿不到 rate，就用基础表 +
         自己从"敌方哪些子静止站在它九宫里"推出的羁绊。 */
      const myPer = {}, myCd = {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const r = api.rate(ty);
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
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const b = cfg.types[ty];
        fPer[ty] = MM * b.spd;
        fCd[ty] = MM * CDR * b.cd;
      }
      if (fb.H) {   // 车马对调：整方换表
        const a1 = fPer.R, a2 = fCd.R;
        fPer.R = fPer.H; fCd.R = fCd.H;
        fPer.H = a1; fCd.H = a2;
      }
      if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.EStar || 1))];

      /* ---------------- 2. 棋盘占用（只有静止的子占格） ---------------- */
      const occ = _occ; occ.fill(null);
      const allP = mine.concat(foes);
      for (let i = 0; i < allP.length; i++) {
        const p = allP[i];
        if (!p.moving) occ[ix(p.x, p.y)] = p;
      }
      _hit.fill(-1);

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

      /* ---------------- 3. 敌方威胁图 ----------------
         dang[k] = "如果这一格上有我的子，最快多少毫秒后会被吃掉"（从 t 起算）。
         这个数是所有决策的唯一安全性依据。                                    */
      const dang = _dang; dang.fill(INF);

      function mark(x, y, e) {
        if (x < 0 || x > 8 || y < 0 || y > 9) return;
        const k = y * 9 + x;
        if (e < dang[k]) dang[k] = e;
      }

      /* 从 (fx,fy) 出发、假设敌子从 base 毫秒后开始行动，把它的杀着写进 dang。
         逐兵种用**真实几何**（车线阻挡 / 马腿 / 象眼 / 九宫边界）——不用 api.legal，
         因为 legal 只回答"现在能打到谁"，回答不了"我把子放到空格上之后它能不能打"。*/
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
          const need = fb.C ? 0 : 1;      // 「炮·直射」羁绊：0 个炮架也能打
          const rw = f.ammo ? 0 : RELOAD * 0.55;
          for (let d4 = 0; d4 < 4; d4++) {
            const dx = DIRS[d4][0], dy = DIRS[d4][1];
            let x = fx + dx, y = fy + dy, d = 0, cnt = 0;
            while (inB(x, y) && d < 10) {
              d++;
              if (cnt === need) mark(x, y, base + rw + d * per / SHOT);
              if (occ[ix(x, y)]) cnt++;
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
            if (occ[ix(lx, ly)]) continue;               // 蹩马腿
            mark(nx, ny, base + 2 * per);
          }
        } else if (ty === 'E') {
          const n = st + 1;
          for (let j = 0; j < 4; j++) {
            const dx = DIAG[j][0], dy = DIAG[j][1];
            const nx = fx + dx * n, ny = fy + dy * n;
            if (!inB(nx, ny)) continue;
            if (st < 2) {
              const cross = FOE === 'b' ? ny >= 5 : ny <= 4;   // 敌方的"过河"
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
          if (crossed) { mark(fx - 1, fy, base + per); mark(fx + 1, fy, base + per); }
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
          /* 落点本身就是最危险的：它落地那一下就能吃人 */
          mark(f.moving.x, f.moving.y, Math.max(0, f.moving.t1 - t));
          /* 落地、冷却结束、再出发 */
          spread(f, f.moving.x, f.moving.y,
                 Math.max(0, f.moving.t1 - t) + fCd[f.type]);
        } else {
          let base = f.busy ? 2600 : Math.max(0, f.cdEnd - t);
          spread(f, f.x, f.y, base);
        }
      }

      /* 已在空中的炮弹是**独立**的威胁：炮手打完就 busy 了，威胁图里那一格
         会显得安全，可弹还在飞。上一版就是漏了这条，一局被炮打死 6~8 个子。
         弹到 t1 命中，目标只要在 t1 之前起步就落空 —— 所以这是"最晚多久必须动"。 */
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE) continue;
        const e = sh.t1 - t;
        if (e > 0) mark(sh.x, sh.y, e);
      }

      /* 我方可动的子 */
      const idle = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || t < p.cdEnd) continue;
        idle.push(p);
      }

      /* 并发名额：在途的子占位。别把名额全用光——将随时可能要跑。 */
      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].moving) movingNow++;
      let slots = Math.max(0, MAXMOV - movingNow);

      /* ---------------- 4. 值的表 ---------------- */
      const V = (p) => api.value(p.type, p.star);

      /* 目标子"解冻"时刻：在此之前它动不了，吃掉它是确定的 */
      function freeAt(p) {
        if (p.moving) return p.moving.t1 + fCd[p.type];
        return p.cdEnd > t ? p.cdEnd : t;
      }

      /* 我到达 (gx,gy) 需要多久（从 t 起算） */
      function arrTime(p, g) {
        const ty = p.type;
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (ty === 'C' && (g.kind === 'fire' || g.kind === 'shoot')) {
          return (dx + dy) * myPer.C / SHOT;          // 弹道飞行时间
        }
        if (ty === 'R' || ty === 'C') return (dx + dy) * myPer[ty];
        if (ty === 'H') return 2 * myPer.H;
        if (ty === 'E') return dx * myPer.E;
        return myPer[ty];
      }

      /* 站在 (gx,gy) 的这个兵种，能不能打到 (tx,ty) —— 用来评价"站位价值" */
      function canHit(ty, gx, gy, tx, ty2) {
        const dx = tx - gx, dy = ty2 - gy;
        if (!dx && !dy) return false;
        const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
        if (ty === 'R') {
          if (dx && dy) return false;
          return lineBlockers(gx, gy, tx, ty2) === 0;
        }
        if (ty === 'C') {
          if (dx && dy) return false;
          return lineBlockers(gx, gy, tx, ty2) === (fb.C ? 0 : 1);
        }
        if (ty === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[ix(lx, ly)];
        }
        if (ty === 'B' || ty === 'S') {
          const d = SIDE === 'r' ? -1 : 1;
          if (dx === 0 && dy === d) return true;
          const crossed = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return crossed && ady === 0 && adx === 1;
        }
        return false;
      }

      /* 敌方九宫九个格子（编码成 k = y*9+x） */
      const TIX = { R: 0, H: 1, C: 2, E: 3, A: 4, K: 5, S: 6 };
      function hitsFrom(ty, gx, gy) {
        const hk = ix(gx, gy) * 7 + TIX[ty];
        const cached = _hit[hk];
        if (cached >= 0) return cached;
        let n = 0;
        for (let q = 0; q < FPSQ.length; q++) {
          const k = FPSQ[q];
          if (canHit(ty, gx, gy, k % 9, (k / 9) | 0)) n++;
        }
        _hit[hk] = n;
        return n;
      }

      /* 从 (x,y) 到己方九宫矩形的最短曼哈顿距离 */
      function mpalDist(x, y) {
        const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
        const dy = y < MP0 ? MP0 - y : (y > MP1 ? y - MP1 : 0);
        return dx + dy;
      }

      /* ---- 局面大局：子力差 / 时间进度 / 家门口的入侵者 ----
         复盘数据：多数败局不是"子力不够"，而是"子力领先 2000 还把将丢了"。
         所以领先时要把目标从"继续赚"换成"别丢将"。 */
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) myMat += V(mine[i]);
      for (let i = 0; i < foes.length; i++) foeMat += V(foes[i]);
      const frac = t / ((cfg.maxMs || 600000) || 600000);
      const lead = myMat - foeMat;
      const protect = lead > 900 && frac > 0.75;

      /* 家门口有没有敌子：这是"该不该收手回防"的唯一判据 */
      let intruder = null, intruderD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = mpalDist(f.x, f.y);
        if (d < intruderD) { intruderD = d; intruder = f; }
      }

      /* 敌方正在瞄我九宫的炮：往这条线上塞一个子，这条线立刻作废 */
      const screen = new Array(90).fill(0);
      {
        let haveC = false;
        for (let i = 0; i < foes.length; i++) if (foes[i].type === 'C' && foes[i].ammo) haveC = true;
        if (haveC) {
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
        }
      }

      /* ---------------- 5. 候选动作 ---------------- */
      const acts = [];
      const foeGuard = [];        // 敌方九宫里的士（将的护盾）
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type === 'A' && !f.moving && inPal(f.x, f.y, FP0, FP1)) foeGuard.push(f);
      }
      const myGuardN = (() => {
        let n = 0;
        for (let i = 0; i < mine.length; i++) {
          const p = mine[i];
          if (p.type === 'A' && !p.moving && inPal(p.x, p.y, MP0, MP1)) n++;
        }
        return n;
      })();

      /* 5a. 对撞反杀：敌子正朝我的某个子走来（相邻互换），我后起步就赢 */
      const clashDst = {};        // 我方可反杀的目标格 -> 敌方子
      for (let i = 0; i < movingFoes.length; i++) {
        const f = movingFoes[i];
        const tx = f.moving.x, ty = f.moving.y;
        const v = occ[ix(tx, ty)];
        if (!v || v.side !== SIDE || v.type === 'K') continue;
        const ax = f.x, ay = f.y;               // 它这一腿的起点
        const adx = Math.abs(tx - ax), ady = Math.abs(ty - ay);
        if (adx + ady !== 1) continue;          // 只有相邻互换才触发对撞
        /* 我方的子必须能从 (tx,ty) 走到 (ax,ay)：一格的直走 */
        if (!(adx === 1 || ady === 1)) continue;
        clashDst[ix(tx, ty)] = { from: { x: ax, y: ay }, foe: f };
      }

      /* ---------------- 6. 打分 ---------------- */
      const usedSlotForKing = { v: false };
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
          const margin = dang[gk] - arr;      // 落地后多久会被打到
          let s = 0;

          /* ---- 对撞反杀 ----
             clashDst[我的格子] 存在 = 有敌子正朝我这一格飞过来。
             它这一腿是相邻互通，我从自己这格走到它的出发格，就是标准互换；
             我起步更晚 → later 策略判我赢，它死、我活。 */
          const swap = clashDst[curK];
          if (swap && swap.from.x === g.x && swap.from.y === g.y && ty !== 'A') {
            const fv = api.value(swap.foe.type, swap.foe.star);
            let cs = fv * 0.9 + 300;
            /* 落地后会不会被反吃 */
            if (margin < myCool + 600) cs -= base * 0.9;
            if (fv >= 300) cs += fv * 0.4;     // 杀掉重子是白赚
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'clash' });
            continue;
          }

          /* ---- 吃子 / 炮击 ---- */
          const victim = (g.kind === 'cap' || g.kind === 'fire' || g.kind === 'shoot')
            ? occ[gk] : null;
          if (victim && victim.side === FOE) {
            const vv = api.value(victim.type, victim.star);
            const ffree = freeAt(victim);
            const sure = landT < ffree - 30;
            if (isK && (margin < 12000 || !sure)) continue;   // 将亲自吃子要额外小心

            /* 九宫里的士不只是 200 分：它是将的一条命。拆掉两个士，
               敌将就只剩一条命，残局里这条比任何子都值钱。 */
            const isShield = (victim.type === 'A' && !victim.moving &&
                              inPal(victim.x, victim.y, FP0, FP1));
            const effV = vv + (isShield ? 1500 : 0);

            let sc = effV * (sure ? 1.0 : 0.3);
            /* 不确定命中就别去：走过去要好几秒，对方一起步就白跑一趟，
               还把自己暴露成一个冷却中的靶子。只在落点安全、且换得过时才赌。
               炮不同——炮不移动，打空只是浪费一发弹。 */
            if (!sure && victim.type !== 'K' && !isShield &&
                (effV < base * 0.85 || (g.kind === 'cap' && margin < myCool + 600))) continue;
            if (sure) sc += 220;                              // 确定命中，值得用掉一个名额
            if (victim.type === 'K') {
              sc = foeGuard.length ? 42000 : 240000;          // 有士→只是换命；没士→直接赢
              if (!sure) sc = 2600;                           // 赌一把不太值
            }
            if (isShield) sc += 900 + (foeGuard.length <= 1 ? 1400 : 0);
            if (victim.type === 'C') sc += 320;               // 炮是唯一隔空杀将的东西
            /* 已经杀进我家门口的敌子，处理掉它比吃个远方的兵值钱得多 */
            if (mpalDist(victim.x, victim.y) <= 2) sc += 1500;
            if (intruder && victim.id === intruder.id) sc += 900;
            /* 落地会不会被反吃 */
            if (margin < myCool + 500) {
              const rk = 1 - Math.max(0, margin) / (myCool + 500);
              sc -= base * rk * 1.25;
            }
            acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'eat' });
            continue;
          }

          /* ---- 预判落地：敌子正在飞向这一格，我踩它的落地窗口 ----
             窗口 = [t1, t1 + fCd]。太早到（小于 t1）会被它落地吃掉。 */
          let predict = null;
          for (let m = 0; m < movingFoes.length; m++) {
            const f = movingFoes[m];
            if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
            const win = f.moving.t1 + fCd[f.type];
            if (landT > f.moving.t1 + 40 && landT < win - 40) {
              const fv = api.value(f.type, f.star);
              if (!predict || fv > predict.v) predict = { v: fv, f: f };
            }
          }
          if (predict && !isK) {
            const fv = predict.v;
            let sc = fv * 1.05 + 260;
            if (predict.f.type === 'K') sc = foeGuard.length ? 30000 : 200000;
            if (margin < myCool + 400) sc -= base * 0.7;
            acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'predict' });
            continue;
          }

          /* ---- 将的走位：只问"落地后还能安全多久" ----
             将 6.5s/格、落地冷却 6.4s，一动就是 13 秒的靶子。
             所以"没事别动"：只在当前格真的要被吃时才考虑换位。 */
          if (isK) {
            if (curD > myCool + 1500) continue;
            const expose = myCool;
            let ks = Math.min(Math.max(margin, 0), 45000) * 0.62;
            if (margin < expose + 900) ks -= 1e6;             // 落地即死，直接否掉
            /* 退路：落点还剩几个安全的宫内邻格 */
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + DIRS[q][0], ny = g.y + DIRS[q][1];
              if (!inPal(nx, ny, MP0, MP1)) continue;
              if (occ[ix(nx, ny)]) continue;
              if (dang[ix(nx, ny)] < expose) continue;
              mob++;
            }
            ks += mob * 2600;
            /* 别站在宫中心之外太远——保留退路 */
            ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 800;
            /* 己方火力覆盖：有几个我的子能反吃走进这一格的敌人 */
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d2 = mine[q];
              if (d2.id === p.id || d2.moving || d2.busy || t < d2.cdEnd) continue;
              if (d2.type === 'K') continue;
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y)) cov++;
            }
            ks += cov * 5200;
            /* 宫里还有士 → 将死一次能转生，别自己跑出护盾范围 */
            if (myGuardN > 0) ks += 300;
            /* 现在就已经在挨打：必须动 */
            if (curD < 1e9 && curD < myCool + 1200) ks += 60000;
            acts.push({ id: p.id, x: g.x, y: g.y, s: ks, tag: 'king' });
            continue;
          }

          /* ---- 士：将的额外两条命 ----
             士在九宫 = 「士·替死」= 将多一条命。这比用士去换子值钱得多，
             所以只在本格真的要被吃、或开局摆位阶段才动。 */
          if (ty === 'A') {
            const baseY = SIDE === 'r' ? 9 : 0;
            const isCorner = (g.y === baseY && (g.x === 3 || g.x === 5));
            const curCorner = (p.y === baseY && (p.x === 3 || p.x === 5));
            if (curD > 2600 && !(!curCorner && frac < 0.15)) continue;
            const stay = inPal(g.x, g.y, MP0, MP1);
            let as = stay ? (isCorner ? 600 : -400) : -30000;
            if (curD < 2600) as += 2600;          // 正在被瞄准：可以跑
            if (margin < myCool + 500) as -= 1500;
            acts.push({ id: p.id, x: g.x, y: g.y, s: as, tag: 'type' });
            continue;
          }

          /* ---- 象：留在家里（它的价值是护盾/补位，不是进攻） ---- */
          if (ty === 'E') {
            let es = -3;
            const home = inPal(g.x, g.y, MP0, MP1) ? 1 : 0;
            es += home ? 60 : 0;
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) es -= 400;
            if (margin < myCool + 500) es -= base * 0.8;
            if (curD < 2600) es += 900;
            acts.push({ id: p.id, x: g.x, y: g.y, s: es, tag: 'type' });
            continue;
          }

          /* ---- 炮：没弹药回炮位（装填 ×3）；有弹药就找线 ---- */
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
            let hits = hitsFrom('C', g.x, g.y);
            cs += Math.min(hits, 2) * 80;
            if (margin < myCool + 500) cs -= base * 0.7;
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'type' });
            continue;
          }

          /* ---- 车 / 马 / 兵：普通位置价值 ---- */
          let ps = -6;
          /* 落点安全度：落地后有冷却，这段窗口决定生死 */
          const exp2 = myCool + 500;
          if (margin < exp2) ps -= base * (1 - Math.max(0, margin) / exp2) * 1.7;
          else ps += 26;
          /* 现在就在别人嘴里（含已经在飞的炮弹）：跑 */
          const fleeing = curD < 4200;
          if (fleeing) ps += base * 0.5 * (1 - curD / 4200);
          /* 没理由就不动：动一下等于自曝一个冷却窗口，还占掉一个名额 */
          if (!fleeing && ps < -20 && margin < exp2) continue;
          /* 进攻价值：从这一格能打到敌方九宫几格 */
          const hits = hitsFrom(ty, g.x, g.y);
          ps += Math.min(hits, 3) * (ty === 'R' ? 78 : 62);
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y)) ps += 300;
          /* 往敌方九宫压；但子力领先且过半局之后，目标换成"把领先带到终局" */
          const dNow = fpalDist(p.x, p.y), dNew = fpalDist(g.x, g.y);
          if (protect) ps += 30 + (mpalDist(p.x, p.y) - mpalDist(g.x, g.y)) * 120;
          else ps += (dNow - dNew) * 22;
          /* 往正在瞄我将的那门炮和将之间塞一个子，这条线立刻废掉 */
          if (screen[gk]) ps += 130;
          if (ty === 'S') {
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            ps += cross ? 60 : 26;
            if (!cross && g.y > p.y) ps -= 40;
          }
          if (ty === 'R') {
            const homeY = SIDE === 'r' ? 9 : 0;
            if (p.y === homeY && g.y !== homeY) ps += 40;
          }
          /* 别站到敌人马上要落地的格子上 */
          for (let m = 0; m < movingFoes.length; m++) {
            const f = movingFoes[m];
            if (f.moving.x === g.x && f.moving.y === g.y) { ps -= base * 1.5; break; }
          }
          acts.push({ id: p.id, x: g.x, y: g.y, s: ps, tag: 'move' });
        }
      }

      if (!acts.length) return [];

      /* ---------------- 7. 名额分配 ---------------- */
      /* 将危险时必须留一个名额给它；这是 hunter 复盘里最常见的一种死法。 */
      let lim = slots;
      if (kingDanger < 12000 && slots > 1) lim = slots - 1;

      acts.sort((a, b) => b.s - a.s);

      const out = [];
      const used = {};
      let count = 0;
      for (let i = 0; i < acts.length; i++) {
        if (count >= lim) break;
        const a = acts[i];
        if (used[a.id]) continue;
        /* 位置分太低就不动：动一下等于自曝一个冷却窗口，没理由就别动 */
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
