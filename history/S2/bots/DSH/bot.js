/* ============================================================================
   实时象棋 bot —— 以「毫秒」为唯一度量单位的战术引擎

   核心信条（全部来自规则本身，不是经验数字）：

   1. 移动中的子不可被吃。于是"危险"不是几何量，是时间量：
      每一格算出「敌人最快多少毫秒后能吃到站在这格上的子」，
      我落地的时刻 + 我的冷却 < 这个数，才叫安全。

   2. 破绽只有冷却。对手的子一落地就有 cdFor 毫秒动不了，
      这段时间它是**确定**的猎物：我的到达时刻 < 它的解冻时刻 ⇒ 必中。

   3. 预判落地。对手在飞的时候落点是公开的（moving.x/y + t1）。
      在 [t1, t1+cdFor] 之间踩上去，同样必中。

   4. 对撞裁决是 later：相邻两格互换时后起步者赢。
      对手正朝我某个子走过来，我从那一格反向走过去 —— 它死我活，白赚。

   5. 我落地之后同样有一个冷却窗口。所以每次选落点都要问：
      "我重新能动之前，有没有人能到这儿？"

   物理参数（每格用时/冷却比例/炮装填/弹速/并发上限）每局都不同，一律读 api.cfg。
   ========================================================================== */

module.exports = function makeBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const FOE_SIDE = FOE;
  const IS_R = SIDE === 'r';

  /* 规则常量（不随种子变） */
  const MY_Y0 = IS_R ? 7 : 0, MY_Y1 = IS_R ? 9 : 2;
  const FOE_Y0 = IS_R ? 0 : 7, FOE_Y1 = IS_R ? 2 : 9;
  const HOME_Y = IS_R ? 9 : 0;
  const FWD = IS_R ? -1 : 1;                 // 我的兵前进方向
  const FOE_FWD = -FWD;
  const E_BOND = [0.70, 0.70, 0.58, 0.46];   // 象羁绊移速，下标 = 九宫里那只象的星级

  const INF = 1e12;
  const ORTHO = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const DIAG4 = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  const KNIGHT = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];

  /* ---- 每局复用的缓冲：每回合 new 一堆数组会把 GC 顶进 50ms 预算 ---- */
  const occ = new Array(90);
  const hv = new Float64Array(90);            // 该格最快被吃时刻（绝对值）
  const hf = new Int32Array(90);              // 上述威胁来自哪个敌子
  const ha = new Float64Array(90);            // 排除该敌子后的次快值
  const cand = [];                            // 候选动作池
  const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];

  const ix = (x, y) => y * 9 + x;
  const inb = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
  const inp = (x, y, y0, y1) => x >= 3 && x <= 5 && y >= y0 && y <= y1;
  const ad = (a, b) => (a > b ? a - b : b - a);

  /* 线间阻挡数（不含两端） */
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

  function mark(k, id, tm) {
    if (tm < hv[k]) {
      const pv = hv[k], pf = hf[k];
      hv[k] = tm; hf[k] = id;
      if (pf !== id && pv < ha[k]) ha[k] = pv;
    } else if (id !== hf[k] && tm < ha[k]) {
      ha[k] = tm;
    }
  }

  /* 「如果这一格上站着我的子，最快的敌人多久能来」—— 排除某个敌子后的版本。
     用来给"吃掉这个敌子之后"的落点重新估值：凶手已经被我吃了，
     它原本对那一格构成的威胁自然不算数。 */
  function hotEx(k, id) { return hf[k] === id ? ha[k] : hv[k]; }

  /* 某个兵种从 (fx,fy) 出发，把它的杀伤范围按**绝对时刻**写进 hv/hf/ha。
     base = 它最早能起步的时刻（绝对毫秒）。 */
  function spreadFoe(id, ty, fx, fy, per, base, ammo, bondC, star, cfg) {
    if (base >= INF) return;
    if (ty === 'R') {
      for (let d4 = 0; d4 < 4; d4++) {
        const dx = ORTHO[d4][0], dy = ORTHO[d4][1];
        let x = fx + dx, y = fy + dy, d = 0;
        while (inb(x, y) && d < 9) {
          d++;
          mark(ix(x, y), id, base + d * per);
          if (occ[ix(x, y)]) break;
          x += dx; y += dy;
        }
      }
    } else if (ty === 'C') {
      const need = bondC ? 0 : 1;
      const wait = ammo ? 0 : (isPadFor(FOE_SIDE, fx, fy) ? cfg.RELOAD / 3 : cfg.RELOAD);
      for (let d4 = 0; d4 < 4; d4++) {
        const dx = ORTHO[d4][0], dy = ORTHO[d4][1];
        let x = fx + dx, y = fy + dy, d = 0, cnt = 0;
        while (inb(x, y) && d < 9) {
          d++;
          if (cnt === need) mark(ix(x, y), id, base + wait + d * per / cfg.SHOT);
          if (occ[ix(x, y)]) cnt++;
          x += dx; y += dy;
        }
      }
    } else if (ty === 'H') {
      for (let j = 0; j < 8; j++) {
        const nx = fx + KNIGHT[j][0], ny = fy + KNIGHT[j][1];
        if (!inb(nx, ny)) continue;
        const ax = KNIGHT[j][0], ay = KNIGHT[j][1];
        const lx = fx + (ax === 2 ? 1 : (ax === -2 ? -1 : 0));
        const ly = fy + (ay === 2 ? 1 : (ay === -2 ? -1 : 0));
        if (occ[ix(lx, ly)]) continue;              // 蹩马腿
        mark(ix(nx, ny), id, base + 2 * per);
      }
    } else if (ty === 'E') {
      const n = (star || 1) + 1;
      for (let j = 0; j < 4; j++) {
        const dx = DIAG4[j][0], dy = DIAG4[j][1];
        const nx = fx + dx * n, ny = fy + dy * n;
        if (!inb(nx, ny)) continue;
        if ((star || 1) < 2) {                       // 1 星象不过河
          if (IS_R ? ny >= 5 : ny <= 4) continue;
        }
        let ok = true;
        for (let k2 = 1; k2 < n; k2++) {
          if (occ[ix(fx + dx * k2, fy + dy * k2)]) { ok = false; break; }
        }
        if (ok) mark(ix(nx, ny), id, base + n * per);
      }
    } else if (ty === 'S') {
      const ny = fy + FOE_FWD;
      if (inb(fx, ny)) mark(ix(fx, ny), id, base + per);
      const crossed = FOE === 'r' ? fy <= 4 : fy >= 5;
      if (crossed) {
        if (inb(fx - 1, fy)) mark(ix(fx - 1, fy), id, base + per);
        if (inb(fx + 1, fy)) mark(ix(fx + 1, fy), id, base + per);
      }
    } else if (ty === 'A') {
      for (let j = 0; j < 4; j++) {
        const nx = fx + DIAG4[j][0], ny = fy + DIAG4[j][1];
        if (inp(nx, ny, FOE_Y0, FOE_Y1)) mark(ix(nx, ny), id, base + per);
      }
    } else if (ty === 'K') {
      for (let j = 0; j < 4; j++) {
        const nx = fx + ORTHO[j][0], ny = fy + ORTHO[j][1];
        if (inp(nx, ny, FOE_Y0, FOE_Y1)) mark(ix(nx, ny), id, base + per);
      }
    }
  }

  /* 炮位：红 (1,7)/(7,7)，黑 (1,2)/(7,2)。在位上静止装填是 3 倍速 */
  function isPadFor(side, x, y) {
    const py = side === 'r' ? 7 : 2;
    return y === py && (x === 1 || x === 7);
  }

  /* 站在 (gx,gy) 的这个兵种能不能打到 (tx,ty)（用当前占用表估线） */
  function canHit(ty, gx, gy, tx, ty2, directC) {
    const dx = tx - gx, dy = ty2 - gy;
    if (!dx && !dy) return false;
    const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
    if (ty === 'R') {
      if (dx && dy) return false;
      return blockers(gx, gy, tx, ty2) === 0;
    }
    if (ty === 'C') {
      if (dx && dy) return false;
      return blockers(gx, gy, tx, ty2) === (directC ? 0 : 1);
    }
    if (ty === 'H') {
      if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
      const lx = gx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
      const ly = gy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
      return !occ[ix(lx, ly)];
    }
    if (ty === 'S') {
      if (dx === 0 && dy === FWD) return true;
      const crossed = IS_R ? gy <= 4 : gy >= 5;
      return crossed && ay === 0 && ax === 1;
    }
    return false;
  }

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM = cfg.moveMs, CDR = cfg.cdRatio;
      const MAXMOV = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;
      const P = { RELOAD: cfg.reloadMs || 3000, SHOT: SHOT };

      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];

      let myK = null, foeK = null, foeAdvisorN = 0, myAdvisorN = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'K') myK = p;
        else if (p.type === 'A' && !p.moving && inp(p.x, p.y, MY_Y0, MY_Y1)) myAdvisorN++;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type === 'K') foeK = f;
        else if (f.type === 'A' && !f.moving && inp(f.x, f.y, FOE_Y0, FOE_Y1)) foeAdvisorN++;
      }
      if (!myK) return [];

      /* ---------------- 倍率表 ---------------- */
      const myPer = {}, myCd = {};
      const bondMe = api.bonds ? api.bonds() : { A: false, E: false, R: false, H: false, C: false, EStar: 0 };
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const r = api.rate(ty);
        myPer[ty] = MM * r.spd;
        myCd[ty] = MM * CDR * r.cd;
      }

      /* 敌方倍率：api.rate() 只给我方，敌方按基础表 + 从"站在它九宫里的敌子"推羁绊 */
      const fb = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) continue;
        if (!inp(f.x, f.y, FOE_Y0, FOE_Y1)) continue;
        if (f.type in fb) {
          fb[f.type] = 1;
          if (f.type === 'E' && (f.star || 1) > fb.EStar) fb.EStar = f.star || 1;
        }
      }
      const fPer = {}, fCd = {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const b = cfg.types[ty];
        fPer[ty] = MM * b.spd;
        fCd[ty] = MM * CDR * b.cd;
      }
      if (fb.H) {
        const a1 = fPer.R, a2 = fCd.R;
        fPer.R = fPer.H; fCd.R = fCd.H;
        fPer.H = a1; fCd.H = a2;
      }
      if (fb.E) fPer.E = MM * E_BOND[Math.max(1, Math.min(3, fb.EStar || 1))];

      /* ---------------- 占用表 ---------------- */
      for (let i = 0; i < 90; i++) occ[i] = null;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) occ[ix(p.x, p.y)] = p;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) occ[ix(f.x, f.y)] = f;
      }

      /* ---------------- 敌方威胁图 ---------------- */
      for (let i = 0; i < 90; i++) { hv[i] = INF; hf[i] = -1; ha[i] = INF; }

      let movingFoeN = 0;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) {
          movingFoeN++;
          /* 落点：落地那一下就能吃人 */
          mark(ix(f.moving.x, f.moving.y), f.id, f.moving.t1);
          /* 落地 → 冷却 → 再出发 */
          spreadFoe(f.id, f.type, f.moving.x, f.moving.y, fPer[f.type],
            f.moving.t1 + fCd[f.type], !!f.ammo, !!fb.C, f.star || 1, P);
        } else {
          const base = f.busy ? t + 2500 : (f.cdEnd > t ? f.cdEnd : t);
          spreadFoe(f.id, f.type, f.x, f.y, fPer[f.type], base,
            !!f.ammo, !!fb.C, f.star || 1, P);
        }
      }
      /* 已经在空中的炮弹是独立威胁：炮手 busy 时那一格看着安全，弹还在飞 */
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE) continue;
        if (sh.t1 > t) mark(ix(sh.x, sh.y), -2, sh.t1);
      }

      /* ---------------- 我方可动子 ---------------- */
      const idle = [];
      let movingMe = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving) { movingMe++; continue; }
        if (p.busy || p.q || t < p.cdEnd) continue;
        idle.push(p);
      }
      const slots = MAXMOV - movingMe;

      /* 将在挨打：先给将留一个名额（名额是全局的，进攻子占满 = 将跑不了） */
      const kSq = ix(myK.x, myK.y);
      const kingHot = myK.moving ? INF : hv[kSq];
      /* 一门有弹的炮正瞄着我的将 → 这一格不能待（弹几秒就到，将却起不来） */
      const kingCannon = myK.moving ? 0 : cannonHeat(myK.x, myK.y);
      const kingUrgent = kingHot - t < 11000 || (kingCannon > 0 && kingHot - t < 40000);

      if (slots <= 0) return [];

      /* ---------------- 局面量 ---------------- */
      const V = (p) => api.value(p.type, p.star);
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) myMat += V(mine[i]);
      for (let i = 0; i < foes.length; i++) foeMat += V(foes[i]);
      const maxMs = cfg.maxMs || 600000;
      const frac = t / maxMs;
      /* 领先就收工：比赛有 600s 上限，超时按子力裁决。领先时"多赚一个子"
         远不如"别丢将"。越到后面门槛越低。 */
      const lead = myMat - foeMat;
      /* 「收工」= 领先之后把目标从"继续赚子"换成"别丢将"。
         超时按子力裁决。门槛必须跟剩余时间联动：
         试过"一领先 800 就全场缩回来"，实测反而掉点 —— 缩得太早等于把
         主动权交出去，对手可以安心把子压到宫门口慢慢磨。所以只在
         时间进入后半段、领先确实能带进终局时才收工。 */
      const protect = lead > 0 &&
        (frac > 0.86 || (frac > 0.70 && lead >= 400) || (frac > 0.55 && lead >= 900));

      /* 到敌方九宫的曼哈顿距离 */
      function foePalDist(x, y) {
        const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
        const dy = y < FOE_Y0 ? FOE_Y0 - y : (y > FOE_Y1 ? y - FOE_Y1 : 0);
        return dx + dy;
      }
      function myPalDist(x, y) {
        const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
        const dy = y < MY_Y0 ? MY_Y0 - y : (y > MY_Y1 ? y - MY_Y1 : 0);
        return dx + dy;
      }

      /* 家门口的敌子：这是唯一必须"硬优先级"处理的事。
         复盘：败局几乎全是"敌车/敌炮安静地站在九宫边上，一个子都不去动它"。
         软权重永远会输给"这笔交换不划算"，所以它必须是一级优先级。 */
      let intruder = null, intruderD = 99, minFoePD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const fx = f.moving ? f.moving.x : f.x, fy = f.moving ? f.moving.y : f.y;
        const d = myPalDist(fx, fy);
        if (d < minFoePD) minFoePD = d;
        if (d <= 2 && d < intruderD) { intruderD = d; intruder = f; }
      }
      const defcon = minFoePD <= 1 ? 2 : (minFoePD <= 3 ? 1 : 0);
      const guardW = defcon === 2 ? 100 : (defcon === 1 ? 34 : 0);
      /* 将还要多久会挨刀：这个数小的时候，一切"进攻收益"都该让位 */
      const kingEta = myK.moving ? INF : kingHot - t;
      const defenseMode = defcon === 2 || kingEta < 22000;

      /* 家里还剩几个能打回来的子（兵不算） */
      let myHomeCount = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'K' || p.type === 'S') continue;
        if (!p.moving && myPalDist(p.x, p.y) <= 3) myHomeCount++;
      }

      /* 我方九宫里那只炮 → 「炮·直射」：整方炮打直线第一个敌子，不必隔子 */
      const myDirectC = !!bondMe.C;

      /* ---------------- 炮的火线 ----------------
         doFire 的判据是"中间阻挡数 == need"（普通炮 need=1，有直射羁绊 need=0）。
         所以一门有弹的炮对着我的将时：
           · 普通炮：正好 1 个阻挡 → 能开炮；0 个或 ≥2 个 → 打不着
           · 直射炮：0 或 1 个 → 能开炮
         推论（这是最便宜的防守）：往那条线上的**任意一个空格**再塞一个子，
         阻挡数变成 2，这条炮线立刻作废 —— 比挪将、比跑去吃炮都便宜。
         复盘：大半败局是将被炮打死在九宫里，而这条线本来一直有人可以站进去。 */
      function cannonHeat(x, y) {
        let n = 0;
        for (let i = 0; i < foes.length; i++) {
          const f = foes[i];
          if (f.type !== 'C' || f.moving || !f.ammo) continue;
          if (f.x !== x && f.y !== y) continue;
          const b = blockers(f.x, f.y, x, y);
          if (b === 1 || (fb.C && b === 0)) n++;
        }
        return n;
      }
      /* 这些空格塞进去就能作废一条指向我将的炮线 */
      const fireLine = new Uint8Array(90);
      {
        const kx = myK.moving ? myK.moving.x : myK.x;
        const ky = myK.moving ? myK.moving.y : myK.y;
        for (let i = 0; i < foes.length; i++) {
          const f = foes[i];
          if (f.type !== 'C' || f.moving || !f.ammo) continue;
          if (f.x !== kx && f.y !== ky) continue;
          const b = blockers(f.x, f.y, kx, ky);
          if (!(b === 1 || (fb.C && b === 0))) continue;
          const dx = f.x === kx ? 0 : (kx > f.x ? 1 : -1);
          const dy = f.y === ky ? 0 : (ky > f.y ? 1 : -1);
          let x = f.x + dx, y = f.y + dy, g = 0;
          while ((x !== kx || y !== ky) && g++ < 10) {
            if (!occ[ix(x, y)]) fireLine[ix(x, y)] = 1;
            x += dx; y += dy;
          }
        }
      }

      /* 对撞反杀表：敌子正在做"相邻一格"的位移，而它的落点上是我的子。
         我从那一格反向走到它的出发格 —— 后起步者赢（policy=later），它死我活。
         触发条件（可推）：我必须在它落地之前起步。 */
      const clash = {};
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) continue;
        const lx = f.moving.x - f.x, ly = f.moving.y - f.y;
        if (ad(0, lx) + ad(0, ly) !== 1) continue;     // 只有一格位移才可能互换
        if (t + 120 >= f.moving.t1) continue;          // 它已经落地 / 来不及起步
        const k = ix(f.moving.x, f.moving.y);
        const v = occ[k];
        if (!v || v.side !== SIDE || v.type === 'K' || v.moving || v.busy) continue;
        if (t < v.cdEnd) continue;                      // 我的子自己也在冷却，起不来
        clash[k] = { ax: f.x, ay: f.y, foe: f };
      }

      /* 敌方正在飞向的格子（预判落地用） */
      const flyingTo = {};
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) continue;
        const k = ix(f.moving.x, f.moving.y);
        const cur = flyingTo[k];
        if (!cur || V(f) > cur.v) flyingTo[k] = { f: f, v: V(f) };
      }

      /* ---------------- 候选动作 ---------------- */
      cand.length = 0;

      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        const ty = p.type;
        const isK = ty === 'K';
        const base = V(p);
        const per = myPer[ty];
        const cool = myCd[ty];
        const curSq = ix(p.x, p.y);
        const curHot = hv[curSq];
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        /* 敌方九宫覆盖：站在这一格能打到敌方九宫几个格子 */
        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const gx = g.x, gy = g.y, gk = ix(gx, gy);
          const isFire = (g.kind === 'fire' || g.kind === 'shoot');
          const dxs = ad(gx, p.x), dys = ad(gy, p.y);
          let arr;
          if (isFire) arr = (dxs + dys) * per / SHOT;
          else if (ty === 'R' || ty === 'C') arr = (dxs + dys) * per;
          else if (ty === 'H') arr = 2 * per;
          else if (ty === 'E') arr = dxs * per;
          else arr = per;
          const landT = t + arr;
          const victim = isFire ? api.at(gx, gy) : (g.kind === 'cap' ? api.at(gx, gy) : null);

          /* === 对撞反杀 === */
          const sw = clash[curSq];
          if (sw && sw.ax === gx && sw.ay === gy) {
            const fv = V(sw.foe);
            let s = fv * 1.25 + 520;
            if (sw.foe.type === 'A') s += 380;
            if (sw.foe.type === 'C') s += 260;
            const slack = hotEx(gk, sw.foe.id) - (landT + cool);
            if (slack < 400) s -= base * 1.5;
            if (protect) s -= 60;
            cand.push({ id: p.id, x: gx, y: gy, s: s, tag: 4 });
            continue;
          }

          /* === 吃子 / 炮击 === */
          if (victim && victim.side === FOE) {
            const vv = V(victim);
            const frozen = victim.cdEnd > landT + 120;   // 我到达时它还动不了 ⇒ 必中
            const vPD = myPalDist(victim.x, victim.y);
            /* 炮的弹道飞行期间目标只要起步就落空，所以炮只打"确定冻住"的靶。
               以前不设这道闸，一门炮整局都在朝移动中的子开炮，全部落空。 */
            if (isFire && !frozen && victim.type !== 'K') continue;
            if (isK) {
              /* 将亲自吃子 = 落地后有 6.4s 靶子时间，非白赚不干 */
              const ke = hotEx(gk, victim.id);
              if (!(frozen && ke - (landT + cool) > 1200) || vv < 260) continue;
            }
            let s = vv * (frozen ? 1.3 : 0.45);
            if (frozen) s += 260;
            else if (vv < base * 0.8 && vPD > 1) continue;   // 不确定又换不过就别去

            if (victim.type === 'K') {
              s = foeAdvisorN > 0 ? 42000 : 900000;
              if (!frozen) s = Math.min(s, 3000);
            }
            if (victim.type === 'A') {
              s += 700;
              if (foeAdvisorN <= 1) s += 1600;      // 拆最后一层护盾 = 将只剩一条命
            }
            if (victim.type === 'C') s += 280;      // 炮是唯一能隔空杀将的东西
            if (victim.type === 'S' && (IS_R ? victim.y >= 5 : victim.y <= 4)) s += 200;
            /* 杀到家门口的敌子：处理掉它比吃个远方的兵值钱得多 */
            if (vPD <= 1) s += 1900;
            else if (vPD <= 2) s += 800;
            if (intruder && victim.id === intruder.id) s += 700;

            if (!isFire) {
              const slack = hotEx(gk, victim.id) - (landT + cool);
              if (slack < 1400) {
                const risk = Math.min(1, (1400 - slack) / 1400);
                s -= base * 1.7 * risk;
              }
            }
            if (protect && !frozen && vPD > 1) continue;
            cand.push({ id: p.id, x: gx, y: gy, s: s, tag: vPD <= 1 ? 5 : 4 });
            continue;
          }

          /* === 预判落地：敌子正飞向这一格，我踩它落地后的冷却窗口 === */
          if (!victim) {
            const fl = flyingTo[gk];
            if (fl) {
              const f = fl.f;
              const t1 = f.moving.t1;
              const win = t1 + fCd[f.type];
              if (landT > t1 + 120 && landT < win - 120 && !isK) {
                let s = fl.v * 1.2 + 300;
                if (f.type === 'K') s = foeAdvisorN > 0 ? 40000 : 800000;
                if (f.type === 'A') s += 600;
                /* 我落地时这一格本来要被他吃掉的那个子算沉没成本 */
                const sitting = occ[gk];
                if (sitting && sitting.side === SIDE) s -= api.value(sitting.type, sitting.star) * 0.85;
                const slack = hotEx(gk, f.id) - (landT + cool);
                if (slack < 1400) s -= base * 1.6 * Math.min(1, (1400 - slack) / 1400);
                cand.push({ id: p.id, x: gx, y: gy, s: s, tag: 4 });
                continue;
              }
            }
          }

          /* === 将的走位 === */
          if (isK) {
            /* 将 6.5s/格、落地冷却 6.4s —— 一动就是十几秒的靶子，没事别动。
               但"没事"要按毫秒判：慢物理下将一格要走 9 秒，等危险到眼前才动就来不及。 */
            if (curHot - t > 14000) continue;
            const e = hv[gk];
            let ks = Math.min(Math.max(e - landT, 0), 40000) * 0.6;
            if (e - (landT + cool) < 900) ks -= 1e7;   // 落地即死
            /* 退路：落点还剩几个安全的宫内邻格 */
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = gx + ORTHO[q][0], ny = gy + ORTHO[q][1];
              if (!inp(nx, ny, MY_Y0, MY_Y1)) continue;
              if (occ[ix(nx, ny)]) continue;
              if (hv[ix(nx, ny)] - t < cool) continue;
              mob++;
            }
            ks += mob * 3000;
            ks -= (ad(gx, 4) + ad(gy, IS_R ? 8 : 1)) * 900;
            /* 己方火力覆盖：谁敢走进这一格，落地就被反吃 */
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d = mine[q];
              if (d.id === p.id || d.moving || d.busy || t < d.cdEnd) continue;
              if (d.type === 'K') continue;
              if (canHit(d.type, d.x, d.y, gx, gy, myDirectC)) cov++;
            }
            ks += cov * 4200;
            if (myAdvisorN > 0) ks += 400;
            /* 落点还在敌炮的射界里 → 换过去照样是被一炮打死 */
            if (cannonHeat(gx, gy) > 0) ks -= 30000;
            if (curHot - t < cool + 1500) ks += 80000;   // 现在就要挨打，必须挪
            if (kingCannon > 0) ks += 12000;             // 正被炮瞄着，得走
            cand.push({ id: p.id, x: gx, y: gy, s: ks, tag: 3 });
            continue;
          }

          /* === 士：守在九宫 = 给将多一条命 === */
          if (ty === 'A') {
            const corner = (gy === HOME_Y && (gx === 3 || gx === 5));
            const curCorner = (p.y === HOME_Y && (p.x === 3 || p.x === 5));
            /* 只有本格真的要挨打、或者还在开局摆位，才值得挪 */
            if (curHot - t > 2600 && !(!curCorner && frac < 0.12)) continue;
            let as;
            if (inp(gx, gy, MY_Y0, MY_Y1)) as = corner ? 900 : -200;
            else as = -40000;
            as += (curHot - t < 2600 ? 2400 : 0);
            if (hv[gk] - (landT + cool) < 500) as -= 2200;
            cand.push({ id: p.id, x: gx, y: gy, s: as, tag: 1 });
            continue;
          }

          /* === 象：留在九宫（触发疾行羁绊），不出去送 === */
          if (ty === 'E') {
            let es = 0;
            if (inp(gx, gy, MY_Y0, MY_Y1)) es += 70;
            const cross = IS_R ? gy <= 4 : gy >= 5;
            if (cross) es -= 700;
            if (hv[gk] - (landT + cool) < 500) es -= 500;
            if (curHot - t < 2600) es += 800;
            /* 残局家里只剩它一个，别乱动 */
            if (es < 40) continue;
            cand.push({ id: p.id, x: gx, y: gy, s: es, tag: 1 });
            continue;
          }

          /* === 炮 === */
          if (ty === 'C') {
            let cs = 0;
            const pads = api.pads(SIDE);
            let dn = 99, dg = 99;
            for (let q = 0; q < pads.length; q++) {
              dn = Math.min(dn, ad(p.x, pads[q].x) + ad(p.y, pads[q].y));
              dg = Math.min(dg, ad(gx, pads[q].x) + ad(gy, pads[q].y));
            }
            if (!p.ammo) {
              /* 装填要"静止且冷却结束"，炮位快 3 倍 —— 没弹药就回去 */
              cs += (dn - dg) * 120;
              if (dg === 0) cs += 340;
              if (dn === 0) cs -= 200;              // 已经在炮位上就别乱挪
            } else {
              /* 有弹药：守住炮位（装填快 + 炮位所在的行列本来就长），
                 再挑一条能打到敌将 / 敌士的线 */
              cs += (dn - dg) * 55;
              if (dn === 0) cs += 60;
              if (foeK && canHit('C', gx, gy, foeK.x, foeK.y, myDirectC)) cs += 460;
              let hit = 0;
              for (let q = 0; q < foes.length; q++) {
                const f = foes[q];
                if (canHit('C', gx, gy, f.x, f.y, myDirectC)) hit++;
              }
              cs += Math.min(hit, 3) * 85;
            }
            if (hv[gk] - (landT + cool) < 600) cs -= base * 0.9;
            if (fireLine[gk]) cs += 220;
            if (cs < 40) continue;
            cand.push({ id: p.id, x: gx, y: gy, s: cs, tag: 1 });
            continue;
          }

          /* === 车 / 马 / 兵：位置价值 === */
          let ps = 0;
          const slack = hv[gk] - (landT + cool);
          if (slack < 600) {
            ps -= base * 1.9 * Math.min(1, (600 - slack) / 600);
          } else {
            ps += 26;
          }
          /* 本格正在被人瞄：跑 */
          if (curHot - t < 5200) ps += base * 0.55 * (1 - (curHot - t) / 5200);

          /* 打到敌将 / 敌士 的线上 */
          if (foeK && canHit(ty, gx, gy, foeK.x, foeK.y, myDirectC)) {
            ps += 620;
            if (slack > 600) ps += 240;
          }
          if (foeAdvisorN > 0) {
            let hg = false;
            for (let q = 0; q < foes.length; q++) {
              const f = foes[q];
              if (f.type !== 'A' || f.moving || !inp(f.x, f.y, FOE_Y0, FOE_Y1)) continue;
              if (canHit(ty, gx, gy, f.x, f.y, myDirectC)) { hg = true; break; }
            }
            if (hg) ps += 340;
          }
          /* 站到哪一格能压住敌方九宫（覆盖比"离得近"值钱） */
          let cov = 0;
          for (let q = 0; q < 9; q++) {
            const px = 3 + (q % 3), py = FOE_Y0 + ((q / 3) | 0);
            if (px === gx && py === gy) continue;
            if (canHit(ty, gx, gy, px, py, myDirectC)) cov++;
          }
          /* 自己家九宫的覆盖：站对了位置，敌子走进宫门就被反吃 */
          let covHome = 0;
          for (let q = 0; q < 9; q++) {
            const px = 3 + (q % 3), py = MY_Y0 + ((q / 3) | 0);
            if (px === gx && py === gy) continue;
            if (canHit(ty, gx, gy, px, py, myDirectC)) covHome++;
          }
          const homeMode = (defenseMode || protect) && ty !== 'S';
          if (homeMode) {
            ps += cov * (ty === 'R' ? 45 : (ty === 'H' ? 38 : 24));
            ps += covHome * (ty === 'R' ? 85 : (ty === 'H' ? 68 : 40));
            ps += (myPalDist(p.x, p.y) - myPalDist(gx, gy)) * 130 + 15;
            /* 收工模式：不许再往前线跑，把将周围变成一张火力网 */
            if (myPalDist(gx, gy) > 3) ps -= 1400;
          } else {
            ps += cov * (ty === 'R' ? 95 : (ty === 'H' ? 75 : 45));
            ps += covHome * (ty === 'R' ? 34 : (ty === 'H' ? 26 : 18));
            ps += (foePalDist(p.x, p.y) - foePalDist(gx, gy)) * 24;
          }
          /* 敌子已经杀到宫门口：就近的强子回去护驾（软权重会输给"吃个远处的兵"） */
          if (guardW > 0 && intruder && !intruder.moving) {
            const d0 = ad(p.x, intruder.x) + ad(p.y, intruder.y);
            if (defcon === 2 || d0 <= 8) {
              const d1 = ad(gx, intruder.x) + ad(gy, intruder.y);
              ps += (d0 - d1) * guardW;
            }
          }
          /* 不许把家门彻底抽空：家里剩的人越少，越不许往外走 */
          if (myPalDist(p.x, p.y) <= 2 && myPalDist(gx, gy) > 3 && myHomeCount <= 3) ps -= 3000;
          if (fireLine[gk]) ps += 420;
          if (ty === 'S') {
            const cross = IS_R ? gy <= 4 : gy >= 5;
            ps += cross ? 80 : 30;
            if (!cross && (IS_R ? gy > p.y : gy < p.y)) ps -= 60;
          }
          if (ty === 'R') {
            if (p.y === HOME_Y && gy !== HOME_Y) ps += 50;
          }
          /* 别站到敌子正要落地的格子 */
          const fl2 = flyingTo[gk];
          if (fl2) ps -= base * 1.4;
          /* 已经有威胁在盯着这一格（但不在冷却窗口内）→ 少给点 */
          if (hv[gk] - t < 2500) ps -= base * 0.5;

          if (ps < 60) continue;
          cand.push({ id: p.id, x: gx, y: gy, s: ps, tag: 1 });
        }
      }

      if (!cand.length) return [];

      /* ---------------- 名额分配 ----------------
         固定顺序，不能用"分数比较"糊在一起：
           1. 将的保命走位（名额是全局的，进攻子占满 = 将跑不了）
           2. 对撞反杀 / 必中吃子
           3. 其余按分数
         将危险时少用掉一个名额，给下一回合的将留路。 */
      let lim = slots;
      if ((kingUrgent || kingEta < 16000 || defcon === 2) && slots >= 2 && !myK.moving) lim = slots - 1;

      cand.sort((a, b) => b.s - a.s);
      const out = [];
      const used = {};
      let n = 0;
      /* 同一回合发出的多条指令会互相打架：两个子飞向同一格、或者路径被自己人
         落地占掉，引擎会把后到的那条整条取消（"路径被己方堵死"）。复盘里这类
         取消占了指令浪费的大头 —— 一个子白跑一趟还进 800ms 冷却。所以发指令
         前先认领格子：目标格 + 直线路径上的格，被认领过就不发了。 */
      const claim = new Uint8Array(90);
      const pieceOf = {};
      for (let i = 0; i < mine.length; i++) pieceOf[mine[i].id] = mine[i];
      function take(c, force) {
        if (used[c.id]) return;
        if (!force && n >= lim) return;
        const pw = pieceOf[c.id];
        const gk2 = c.y * 9 + c.x;
        if (claim[gk2]) return;
        const occupied = occ[gk2];
        const isShot = pw && pw.type === 'C' && occupied && occupied.side === FOE;
        if (!isShot) {
          if (pw && (pw.type === 'R' || pw.type === 'C')) {
            const dx = c.x > pw.x ? 1 : (c.x < pw.x ? -1 : 0);
            const dy = c.y > pw.y ? 1 : (c.y < pw.y ? -1 : 0);
            let x = pw.x + dx, y = pw.y + dy, g = 0;
            let bad = false;
            const sqs = [];
            while ((x !== c.x || y !== c.y) && g++ < 9) {
              const k2 = y * 9 + x;
              if (claim[k2]) { bad = true; break; }
              sqs.push(k2);
              x += dx; y += dy;
            }
            if (!bad) { for (let q = 0; q < sqs.length; q++) claim[sqs[q]] = 1; }
            else if (!force) return;
          }
          if (!force) claim[gk2] = 1;
        }
        used[c.id] = 1;
        out.push({ id: c.id, x: c.x, y: c.y, append: false });
        n++;
      }

      /* 1. 将 */
      let bestK = null;
      for (let i = 0; i < cand.length; i++) {
        if (cand[i].tag === 3 && cand[i].s > -1e6 && (!bestK || cand[i].s > bestK.s)) bestK = cand[i];
      }
      if (bestK && kingUrgent) take(bestK, true);
      else if (bestK && bestK.s > 0) take(bestK);

      /* 2. 宫门口的敌子（硬优先级：软权重永远会输给"这笔交换不划算"） */
      for (let i = 0; i < cand.length && n < lim; i++) {
        if (cand[i].tag === 5) take(cand[i]);
      }
      /* 3. 击杀类 */
      for (let i = 0; i < cand.length && n < lim; i++) {
        if (cand[i].tag === 4) take(cand[i]);
      }
      /* 4. 其余 */
      for (let i = 0; i < cand.length && n < lim; i++) take(cand[i]);

      return out;
    }
  };
};
