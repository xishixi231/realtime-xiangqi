/* ============================================================================
   zzds —— 即时象棋 bot

   两条主线：

   A.「续飞」：引擎里一条指令走完最后一条腿才落地进冷却。如果棋子还在飞的时候
      用 append:false 换一条新指令，落地那一帧 queue[0] 已经不是它当初的指令，
      引擎就**跳过落地冷却**，同一帧直接起飞下一腿。于是连续每回合续一条 →
      棋子永远在移动 = 永远不可被吃（移动中的子不占格、不可被吃、不可被挡）。
      这条流只给两个角色：冲将的攻击手（一路吃到对方九宫），和需要保命的将。

   B.「毫秒威胁图」：所有决策都用时间，不用格数。eta[格] = 敌方最快多少毫秒后
      能吃掉站在这格上的子（车线阻挡、马腿、象眼、炮架、九宫边界、飞行中的
      炮弹、以及"对方正在飞、t1 落地就吃"全部折进去）。落地安全 = eta > 我的
      落地时间 + 我的冷却。能不能吃 = 我的到达时刻 < 对方的解冻时刻。

   物理参数一律从 api.cfg 读（每颗种子一套），没有硬编码的 5000 / 3。
   ========================================================================== */

module.exports = function zzdsBot(ctx) {
  'use strict';

  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const FWD = SIDE === 'r' ? -1 : 1;                  // 我方向前
  const FDIR = SIDE === 'r' ? 1 : -1;                 // 敌方（对手）向前
  const MPAL = SIDE === 'r' ? [7, 9] : [0, 2];        // 我方九宫 y 区间
  const FPAL = SIDE === 'r' ? [0, 2] : [7, 9];        // 敌方九宫 y 区间
  const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const ESPD = [0.70, 0.70, 0.58, 0.46];              // 象羁绊移速（按星级，规则常量）
  const ALWAYS_CHAIN_KING = true;                     // 将全程续飞（见下）
  const ATK2_SLOTS = 3;                               // 并发 >= 这个值时开第二攻击手

  const DIR4 = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const JUMP8 = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const DIAG4 = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const INF = 1e9;

  const ix = (x, y) => y * 9 + x;
  const inB = (x, y) => x >= 0 && x <= 8 && y >= 0 && y <= 9;
  const inPal = (x, y, p) => x >= 3 && x <= 5 && y >= p[0] && y <= p[1];
  const md = (a, b, c, d) => Math.abs(a - c) + Math.abs(b - d);
  const sgn = v => (v > 0 ? 1 : v < 0 ? -1 : 0);
  /* 到某个九宫矩形的最短曼哈顿距离 */
  const palDist = (x, y, p) =>
    (x < 3 ? 3 - x : x > 5 ? x - 5 : 0) + (y < p[0] ? p[0] - y : y > p[1] ? y - p[1] : 0);

  /* ---------------- 跨回合记忆（一局内一直保留） ---------------- */
  const chain = {};          // id -> 1：该子正在执行「续飞」
  const lastTgt = {};        // id -> 上一条指令的目标格（续飞的锚点）
  let kingChain = false;     // 将是否处于续飞状态
  const kHist = [];          // 将最近落过的格子（避免可预测的来回摆动）
  let missionId = 0;         // 攻击手 id
  let missionId2 = 0;        // 第二攻击手 id
  let foeMoveN = 0;          // 敌方将连续移动的回合数
  let foeChained = false;    // 判断：对方也在玩续飞（将杀不掉）→ 改打子力
  let mode = 0;              // 0 = 正常, 1 = 收官守成

  const _prev = new Int32Array(90);   // BFS 前缀缓冲

  return { interval: 100, onTurn };

  function onTurn(api) {
    try { return decide(api); } catch (e) { return []; }
  }

  /* ====================================================================== */
  function decide(api) {
    const t = api.t;
    const cfg = api.cfg;
    const MM = cfg.moveMs;                       // 每格基准（种子浮动）
    const CDR = cfg.cdRatio;                     // 冷却比例（种子浮动）
    const MAXM = cfg.maxMov || 3;                // 并发上限（2~5，种子浮动）
    const SHOT = cfg.shotSpeed || 2.5;           // 弹速（种子浮动）
    const RELOAD = cfg.reloadMs || 3000;         // 炮装填（种子浮动）
    const MAXMS = cfg.maxMs || 600000;

    const mine = api.mine();
    const foes = api.foes();
    const all = api.pieces;
    let i, j, k, p, f, q;

    let myK = null, foeK = null;
    for (i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
    for (i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foes[i];
    if (!myK) return [];
    if (!foeK) return [];

    /* ---------- 兵种实际倍率：我方带羁绊，敌方按规则从盘面推 ---------- */
    const myPer = {}, myCd = {};
    for (i = 0; i < TYPES.length; i++) {
      const ty = TYPES[i], r = api.rate(ty);
      myPer[ty] = MM * r.spd;
      myCd[ty] = MM * CDR * r.cd;
    }
    const fb = { A: false, E: false, R: false, H: false, C: false, EStar: 0 };
    for (i = 0; i < foes.length; i++) {
      f = foes[i];
      if (f.moving || !inPal(f.x, f.y, FPAL)) continue;
      if (f.type === 'A') fb.A = true;
      else if (f.type === 'E') { fb.E = true; if (f.star > fb.EStar) fb.EStar = f.star; }
      else if (f.type === 'R') fb.R = true;
      else if (f.type === 'H') fb.H = true;
      else if (f.type === 'C') fb.C = true;
    }
    const fPer = {}, fCd = {};
    for (i = 0; i < TYPES.length; i++) {
      const ty = TYPES[i], b = cfg.types[ty];
      fPer[ty] = MM * b.spd;
      fCd[ty] = MM * CDR * b.cd;
    }
    if (fb.H) {   // 对方有「马·车马对调」：整方换表
      const a1 = fPer.R, a2 = fCd.R;
      fPer.R = fPer.H; fCd.R = fCd.H;
      fPer.H = a1; fCd.H = a2;
    }
    if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.EStar || 1))];

    /* ---------- 占用表：只有静止的子占格 ---------- */
    const occ = new Array(90).fill(null);
    for (i = 0; i < all.length; i++) {
      p = all[i];
      if (!p.moving) occ[ix(p.x, p.y)] = p;
    }
    global_occ = occ;      // 给 BFS / 将走位用
    global_recent = kHist;

    /* ---------- 威胁图 ---------- */
    const eta = new Array(90).fill(INF);
    function mark(x, y, e) {
      if (!inB(x, y)) return;
      const kk = ix(x, y);
      if (e < eta[kk]) eta[kk] = e;
    }

    /* 从 (fx,fy) 起、base 毫秒后能动，把它的所有吃子落点写进 eta */
    function spread(ty, fx, fy, base, star, ammo) {
      let x, y, d, o;
      if (ty === 'R') {
        for (d = 0; d < 4; d++) {
          x = fx + DIR4[d][0]; y = fy + DIR4[d][1];
          let n = 0;
          while (inB(x, y) && n++ < 10) {
            mark(x, y, base + n * fPer.R);
            if (occ[ix(x, y)]) break;
            x += DIR4[d][0]; y += DIR4[d][1];
          }
        }
      } else if (ty === 'C') {
        const need = fb.C ? 0 : 1;              // 对方「炮·直射」时不需要炮架
        const rw = ammo ? 0 : RELOAD * 0.6;     // 没弹的炮还要装填
        for (d = 0; d < 4; d++) {
          x = fx + DIR4[d][0]; y = fy + DIR4[d][1];
          let n = 0, cnt = 0;
          while (inB(x, y) && n++ < 10) {
            if (cnt === need) mark(x, y, base + rw + n * fPer.C / SHOT);
            if (occ[ix(x, y)]) cnt++;
            x += DIR4[d][0]; y += DIR4[d][1];
          }
        }
      } else if (ty === 'H') {
        for (d = 0; d < 8; d++) {
          const nx = fx + JUMP8[d][0], ny = fy + JUMP8[d][1];
          if (!inB(nx, ny)) continue;
          const lx = fx + (JUMP8[d][0] === 2 ? 1 : JUMP8[d][0] === -2 ? -1 : 0);
          const ly = fy + (JUMP8[d][1] === 2 ? 1 : JUMP8[d][1] === -2 ? -1 : 0);
          if (occ[ix(lx, ly)]) continue;                  // 蹩马腿
          mark(nx, ny, base + 2 * fPer.H);
        }
      } else if (ty === 'E') {
        const n = star + 1;
        for (d = 0; d < 4; d++) {
          const nx = fx + DIAG4[d][0] * n, ny = fy + DIAG4[d][1] * n;
          if (!inB(nx, ny)) continue;
          if (star < 2) {
            const cross = FOE === 'r' ? ny <= 4 : ny >= 5;
            if (cross) continue;
          }
          let clear = true;
          for (let s2 = 1; s2 < n; s2++) if (occ[ix(fx + DIAG4[d][0] * s2, fy + DIAG4[d][1] * s2)]) { clear = false; break; }
          if (clear) mark(nx, ny, base + n * fPer.E);
        }
      } else if (ty === 'A') {
        for (d = 0; d < 4; d++) {
          const nx = fx + DIAG4[d][0], ny = fy + DIAG4[d][1];
          if (inPal(nx, ny, FPAL)) mark(nx, ny, base + fPer.A);
        }
      } else if (ty === 'K') {
        for (d = 0; d < 4; d++) {
          const nx = fx + DIR4[d][0], ny = fy + DIR4[d][1];
          if (inPal(nx, ny, FPAL)) mark(nx, ny, base + fPer.K);
        }
      } else if (ty === 'S') {
        mark(fx, fy + FDIR, base + fPer.S);
        const crossed = FOE === 'r' ? fy <= 4 : fy >= 5;
        if (crossed) { mark(fx - 1, fy, base + fPer.S); mark(fx + 1, fy, base + fPer.S); }
      }
    }

    for (i = 0; i < foes.length; i++) {
      f = foes[i];
      if (f.moving) {
        const e0 = Math.max(0, f.moving.t1 - t);
        mark(f.moving.x, f.moving.y, e0);                  // 落地那一下就能吃
        spread(f.type, f.moving.x, f.moving.y, e0 + fCd[f.type], f.star || 1, true);
      } else {
        const base = Math.max(0, f.cdEnd - t);
        spread(f.type, f.x, f.y, base, f.star || 1, f.ammo);
      }
    }
    /* 已经出膛的炮弹是独立威胁：落点那一格在 t1 被命中 */
    const shots = api.shots || [];
    for (i = 0; i < shots.length; i++) {
      const sh = shots[i];
      if (sh.side !== FOE) continue;
      const e = sh.t1 - t;
      if (e > 0) mark(sh.x, sh.y, e);
    }
    global_eta = eta;      // 给 BFS / 将走位用
    global_kingFlight = myPer.K;

    /* ---------- 我方资产 ---------- */
    let myMat = 0, foeMat = 0;
    for (i = 0; i < mine.length; i++) myMat += api.value(mine[i].type, mine[i].star);
    for (i = 0; i < foes.length; i++) foeMat += api.value(foes[i].type, foes[i].star);
    const lead = myMat - foeMat;
    const frac = t / MAXMS;
    mode = (lead > 900 && frac > 0.72) ? 1 : 0;

    /* 对方将是不是"永远在路上"：连续几十个回合都在飞 = 对方也会续飞。
       这种情况下踩它的落点永远踩不到（它落地那一帧就起飞），继续拿子去换将
       是白送，改成吃它的子——终局按子力裁决。 */
    if (foeK.moving) foeMoveN++; else foeMoveN = Math.max(0, foeMoveN - 2);
    if (!foeChained && foeMoveN > 120 && t > 30000) foeChained = true;

    const myGuardN = (() => {           // 我方九宫里的士 = 将的多余命
      let n = 0;
      for (i = 0; i < mine.length; i++) {
        p = mine[i];
        if (p.type === 'A' && !p.moving && inPal(p.x, p.y, MPAL)) n++;
      }
      return n;
    })();
    let foeGuardN = 0;                  // 对方九宫里的士 = 要先拆掉几条命
    for (i = 0; i < foes.length; i++) {
      f = foes[i];
      if (f.type === 'A' && !f.moving && inPal(f.x, f.y, FPAL)) foeGuardN++;
    }

    /* ---------- 局面小工具 ---------- */
    const victimAt = (x, y) => occ[ix(x, y)];
    function freeAt(v) {                 // 该子最早还能自己行动的时刻
      if (v.moving) return v.moving.t1 + fCd[v.type];
      return Math.max(v.cdEnd, t);
    }
    function myArr(p, g, kind) {         // 我执行这条令的到达耗时
      const ty = p.type;
      const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
      if (ty === 'C' && (kind === 'fire' || kind === 'shoot')) return (dx + dy) * myPer.C / SHOT;
      if (ty === 'R' || ty === 'C') return (dx + dy) * myPer[ty];
      if (ty === 'H') return 2 * myPer.H;
      if (ty === 'E') return dx * myPer.E;
      return myPer[ty];
    }
    /* 站在 (gx,gy) 的 x 种兵能不能打到 (tx,ty)（只用于给"站位"打分） */
    function reach(ty, gx, gy, tx, ty2) {
      const dx = tx - gx, dy = ty2 - gy;
      if (!dx && !dy) return false;
      const ax = Math.abs(dx), ay = Math.abs(dy);
      if (ty === 'R') {
        if (dx && dy) return false;
        return blockers(gx, gy, tx, ty2) === 0;
      }
      if (ty === 'C') {
        if (dx && dy) return false;
        return blockers(gx, gy, tx, ty2) === (myBondC ? 0 : 1);
      }
      if (ty === 'H') {
        if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
        const lx = gx + (ax === 2 ? sgn(dx) : 0);
        const ly = gy + (ay === 2 ? sgn(dy) : 0);
        return !occ[ix(lx, ly)];
      }
      if (ty === 'S') {
        if (dx === 0 && dy === FWD) return true;
        const crossed = SIDE === 'r' ? gy <= 4 : gy >= 5;
        return crossed && ay === 0 && ax === 1;
      }
      return false;
    }
    function blockers(fx, fy, tx, ty2) {
      const dx = sgn(tx - fx), dy = sgn(ty2 - fy);
      let x = fx + dx, y = fy + dy, n = 0, g = 0;
      while ((x !== tx || y !== ty2) && g++ < 12) { if (occ[ix(x, y)]) n++; x += dx; y += dy; }
      return n;
    }

    const myBond = api.bonds();
    const myBondC = !!myBond.C;
    const palCells = [];
    for (let yy = FPAL[0]; yy <= FPAL[1]; yy++) for (let xx = 3; xx <= 5; xx++) palCells.push([xx, yy]);
    function hitsPal(ty, gx, gy) {      // 从这一格能压到敌方九宫几格
      let n = 0;
      for (let a = 0; a < palCells.length; a++) if (reach(ty, gx, gy, palCells[a][0], palCells[a][1])) n++;
      return n;
    }

    /* ---------- 对撞反杀表：敌子正沿相邻格朝我某个子飞去 ---------- */
    const swap = {};                    // 我的格子 -> {fx,fy,foe}
    for (i = 0; i < foes.length; i++) {
      f = foes[i];
      if (!f.moving) continue;
      const tx = f.moving.x, ty = f.moving.y;
      if (Math.abs(tx - f.x) + Math.abs(ty - f.y) !== 1) continue;   // 只处理一步互换
      const v = occ[ix(tx, ty)];
      if (!v || v.side !== SIDE) continue;
      swap[ix(tx, ty)] = { fx: f.x, fy: f.y, foe: f };
    }

    /* ================= 1. 续飞指令（不占新名额，先发） ================= */
    const orders = [];
    const took = {};

    /* 续飞必须在"这条腿的落点 == 上一条令的终点"时才能换，否则引擎按上一条令的
       终点规划路径、而棋子实际从别处起飞，会飞出鬼腿。 */
    function chainable(p) {
      if (!p.moving) return p.q === 0;
      const g = lastTgt[p.id];
      return !!g && g.x === p.moving.x && g.y === p.moving.y;
    }
    function anchorOf(p) {
      if (p.moving && chainable(p)) return { x: p.moving.x, y: p.moving.y };
      return { x: p.x, y: p.y };
    }

    /* 1a. 将的续飞：只在真正需要的时候开，一旦开了就每回合续一条 */
    const palEta = (() => {             // 我方九宫最危险的一格
      let m = INF;
      for (let yy = MPAL[0]; yy <= MPAL[1]; yy++) for (let xx = 3; xx <= 5; xx++) {
        const e = eta[ix(xx, yy)];
        if (e < m) m = e;
      }
      return m;
    })();
    const kingNowEta = eta[ix(myK.x, myK.y)];
    /* 将一旦长期静止，就是一个可以被"算准落地时刻"杀掉的靶子：它走一格 6.5s、
       落地冷却 6.4s，任何会算时间的对手都能在这个窗口里踩死它。所以默认全程续飞
       —— 移动中的将不可被吃、也不占格，除了对撞没有第二种死法。 */
    if (!kingChain && (ALWAYS_CHAIN_KING || palEta < myCd.K + 4200 || kingNowEta < myCd.K + 1200)) kingChain = true;
    if (kingChain && !ALWAYS_CHAIN_KING && palEta > 26000 && kingNowEta > 14000) kingChain = false;

    if (kingChain && chainable(myK)) {
      const step = kingStep(myK, anchorOf(myK));
      if (step) {
        orders.push({ id: myK.id, x: step.x, y: step.y, append: false });
        took[myK.id] = 1;
        lastTgt[myK.id] = { x: step.x, y: step.y };
        kHist.push(ix(step.x, step.y));
        if (kHist.length > 3) kHist.shift();
      }
    }

    /* 1b. 攻击手续飞：选一只车（没有车就马、兵）一路飞向对方将 */
    let atk = null;
    if (missionId) {
      for (i = 0; i < all.length; i++) if (all[i].id === missionId && all[i].side === SIDE) { atk = all[i]; break; }
    }
    if (!atk) { atk = pickAttacker([myK.id]); missionId = atk ? atk.id : 0; }
    if (atk && chainable(atk)) {
      const from = anchorOf(atk);
      const step = stepToward(atk.type, from, missionGoal(), atk.id, atk.star || 1);
      if (step) {
        orders.push({ id: atk.id, x: step.x, y: step.y, append: false });
        took[atk.id] = 1;
        lastTgt[atk.id] = { x: step.x, y: step.y };
        chain[atk.id] = 1;
      }
    }

    /* 1c. 并发宽裕时开第二攻击手：弥补第一只被挡/被对撞换掉的空窗 */
    let atk2 = null;
    if (MAXM >= ATK2_SLOTS) {
      if (missionId2) {
        for (i = 0; i < all.length; i++) if (all[i].id === missionId2 && all[i].side === SIDE) { atk2 = all[i]; break; }
      }
      if (!atk2) { atk2 = pickAttacker([myK.id, missionId]); missionId2 = atk2 ? atk2.id : 0; }
      if (atk2 && chainable(atk2)) {
        const from2 = anchorOf(atk2);
        const step2 = stepToward(atk2.type, from2, missionGoal(), atk2.id, atk2.star || 1);
        if (step2) {
          orders.push({ id: atk2.id, x: step2.x, y: step2.y, append: false });
          took[atk2.id] = 1;
          lastTgt[atk2.id] = { x: step2.x, y: step2.y };
          chain[atk2.id] = 1;
        }
      }
    }

    /* 攻击手的攻击目标：正常是对方将；对方将杀不掉时改成吃它的子 */
    function missionGoal() {
      if (!foeChained) {
        return foeK.moving ? { x: foeK.moving.x, y: foeK.moving.y } : { x: foeK.x, y: foeK.y };
      }
      let best = null, bv = -1;
      for (let a = 0; a < foes.length; a++) {
        f = foes[a];
        if (f.type === 'K') continue;
        const v = api.value(f.type, f.star) + (f.moving ? 0 : 260);
        if (v > bv) { bv = v; best = f; }
      }
      if (!best) return { x: foeK.x, y: foeK.y };
      return { x: best.x, y: best.y };
    }

    function pickAttacker(excl) {
      const pref = ['R', 'R', 'H', 'S'];
      for (let a = 0; a < pref.length; a++) {
        let best = null, bd = INF;
        for (i = 0; i < mine.length; i++) {
          p = mine[i];
          if (p.type !== pref[a]) continue;
          if (excl.indexOf(p.id) >= 0) continue;
          const d = palDist(p.x, p.y, FPAL);
          if (d < bd) { bd = d; best = p; }
        }
        if (best) return best;
      }
      return null;
    }

    /* ================= 2. 普通候选动作 ================= */
    const cands = [];
    const slotChain = (kingChain ? 1 : 0) + (atk ? 1 : 0) + (atk2 ? 1 : 0);
    let othersMoving = 0;
    for (i = 0; i < mine.length; i++) {
      p = mine[i];
      if (!p.moving) continue;
      if (p.id === myK.id && kingChain) continue;
      if (atk && p.id === atk.id) continue;
      if (atk2 && p.id === atk2.id) continue;
      othersMoving++;
    }
    let freeSlots = Math.max(0, MAXM - slotChain - othersMoving);
    if (freeSlots < 0) freeSlots = 0;

    for (i = 0; i < mine.length; i++) {
      p = mine[i];
      if (p.moving || p.busy || p.q > 0 || t < p.cdEnd) continue;
      if (took[p.id]) continue;
      if (p.type === 'K' && kingChain) continue;
      const isK = p.type === 'K';
      const ls = api.legal(p.id);
      if (!ls.length) continue;

      const curK = ix(p.x, p.y);
      const curE = eta[curK];
      const cool = myCd[p.type];
      const bv = api.value(p.type, p.star);
      const swp = swap[curK];
      const exposed = cool + 420;

      for (j = 0; j < ls.length; j++) {
        const g = ls[j];
        const kind = g.kind;
        if (kind === 'merge') continue;
        const gk = ix(g.x, g.y);
        const arr = myArr(p, g, kind);
        const landT = t + arr;
        const margin = eta[gk] - arr;         // 落地后多久会挨打
        const vic = (kind === 'cap' || kind === 'fire' || kind === 'shoot') ? occ[gk] : null;

        if (vic) {
          const vv = api.value(vic.type, vic.star);
          const ff = freeAt(vic);
          const sure = landT + 30 < ff;
          let s;

          if (vic.type === 'K') {
            s = fb.A ? 2400 : 6e6;            // 有士只是换掉一条命，没士直接结束
            if (!sure) s *= 0.42;
            if (isK) s *= 0.9;
          } else {
            s = vv * (sure ? 1.0 : 0.34) + (sure ? 170 : 0);
            const shield = (vic.type === 'A' && !vic.moving && inPal(vic.x, vic.y, FPAL));
            if (shield) s += 900 + (foeGuardN <= 1 ? 1400 : 0);
            if (vic.type === 'C') s += 240;                       // 炮是唯一的隔空杀手
            if (palDist(vic.x, vic.y, MPAL) <= 2) s += 1300;      // 已经杀到家门口
            if (!sure && vv < bv * 0.8 && kind === 'cap') continue;  // 亏本又没把握，不去
            if (isK) {
              /* 将亲自吃子：走一格 6.5s + 冷却 6.4s，风险极高 */
              if (margin < cool + 2500 || !sure) continue;
              s *= 0.8;
            }
            if (kind !== 'cap') s += 60;      // 炮击不用走到人家脸上
          }

          /* 落地后会不会被反吃 */
          if (margin < exposed) {
            const rk = 1 - Math.max(0, margin) / exposed;
            s -= (isK ? 4e6 : bv * 1.35 + 160) * rk;
          }
          cands.push({ id: p.id, x: g.x, y: g.y, s, tag: 'eat' });
          continue;
        }

        /* ---- 对撞反杀：它正朝我这格飞，我后起步走它的出发格 → 它死我活 ---- */
        if (swp && swp.fx === g.x && swp.fy === g.y && p.type !== 'A') {
          const fvv = api.value(swp.foe.type, swp.foe.star);
          let s = fvv * 1.15 + (swp.foe.type === 'K' ? 6e6 : 520);
          if (margin < exposed) s -= bv * 0.8;
          cands.push({ id: p.id, x: g.x, y: g.y, s, tag: 'clash' });
          continue;
        }

        /* ---- 预判落地：敌子正飞向这格，我在它冷却窗口踩下去 = 必杀 ---- */
        let pred = null;
        for (k = 0; k < foes.length; k++) {
          f = foes[k];
          if (!f.moving || f.moving.x !== g.x || f.moving.y !== g.y) continue;
          const win = f.moving.t1 + fCd[f.type];
          if (landT > f.moving.t1 + 25 && landT < win - 25) {
            const fvv = api.value(f.type, f.star);
            if (!pred || fvv > pred.v) pred = { v: fvv, f };
          }
        }
        if (pred && !isK) {
          let s = pred.v * 1.25 + 460;
          if (pred.f.type === 'K') s = fb.A ? 3000 : 6e6;
          if (margin < exposed) s -= bv * 0.9;
          if (fb.A === false && pred.f.type === 'K') s = 6e6;
          cands.push({ id: p.id, x: g.x, y: g.y, s, tag: 'pred' });
          continue;
        }

        /* ---- 将：没事别动；只有真的要被吃才换位 ---- */
        if (isK) {
          if (curE > cool + 1600) continue;
          const escape = eta[gk];
          let s = Math.min(Math.max(escape, 0), 40000) * 0.55;
          if (escape < cool + 700) s -= 3e5;          // 落地即死，否掉
          let mob = 0;                                 // 落点还剩几个安全邻格
          for (k = 0; k < 4; k++) {
            const nx = g.x + DIR4[k][0], ny = g.y + DIR4[k][1];
            if (!inPal(nx, ny, MPAL)) continue;
            if (occ[ix(nx, ny)]) continue;
            if (eta[ix(nx, ny)] < cool) continue;
            mob++;
          }
          s += mob * 2400;
          if (curE < cool + 1200) s += 60000;
          cands.push({ id: p.id, x: g.x, y: g.y, s, tag: 'king' });
          continue;
        }

        /* ---- 士：留在九宫就是给将多一条命，别拿它换子 ---- */
        if (p.type === 'A') {
          const homeY = SIDE === 'r' ? 9 : 0;
          const corner = (g.y === homeY && (g.x === 3 || g.x === 5));
          if (curE > 2800 && p.y === homeY) continue;   // 在家且没被打：不动
          let s = inPal(g.x, g.y, MPAL) ? (corner ? 520 : -260) : -40000;
          if (curE < 2600) s += 2200;
          if (eta[gk] < exposed) s -= 1600;
          cands.push({ id: p.id, x: g.x, y: g.y, s, tag: 'type' });
          continue;
        }

        /* ---- 象：守家（羁绊）比过河有用 ---- */
        if (p.type === 'E') {
          let s = -40;
          if (inPal(g.x, g.y, MPAL)) s += 70;
          const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
          if (cross) s -= 500;
          if (eta[gk] < exposed) s -= bv * 0.8;
          if (curE < 2600) s += 900;
          cands.push({ id: p.id, x: g.x, y: g.y, s, tag: 'type' });
          continue;
        }

        /* ---- 炮：没弹回炮位装填（×3），有弹就找线 ---- */
        if (p.type === 'C') {
          let s = -30;
          if (!p.ammo) {
            const pads = api.pads(SIDE);
            let dNow = 99, dNew = 99;
            for (k = 0; k < pads.length; k++) {
              dNow = Math.min(dNow, md(p.x, p.y, pads[k].x, pads[k].y));
              dNew = Math.min(dNew, md(g.x, g.y, pads[k].x, pads[k].y));
            }
            s += (dNow - dNew) * 85;
            if (dNew === 0) s += 240;
          }
          s += Math.min(hitsPal('C', g.x, g.y), 2) * 75;
          if (eta[gk] < exposed) s -= bv * 0.75;
          if (curE < 2600) s += bv * 0.5;
          cands.push({ id: p.id, x: g.x, y: g.y, s, tag: 'type' });
          continue;
        }

        /* ---- 车 / 马 / 兵 ---- */
        let s = -30;
        const expo = cool + 480;
        if (margin < expo) {
          s -= bv * (1 - Math.max(0, margin) / expo) * 1.7;
        } else s += 26;
        const fleeing = curE < 4200;
        if (fleeing) s += bv * 0.5 * (1 - curE / 4200);
        if (!fleeing && margin < expo && s < -25) continue;
        const hits = hitsPal(p.type, g.x, g.y);
        s += Math.min(hits, 3) * (p.type === 'R' ? 82 : 60);
        if (foeK && reach(p.type, g.x, g.y, foeK.x, foeK.y)) s += 280;
        const dNow = palDist(p.x, p.y, FPAL), dNew = palDist(g.x, g.y, FPAL);
        if (mode === 1) s += 30 + (palDist(p.x, p.y, MPAL) - palDist(g.x, g.y, MPAL)) * 110;
        else s += (dNow - dNew) * 21;
        if (p.type === 'S') {
          const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
          s += cross ? 62 : 24;
        }
        if (p.type === 'R') {
          const homeY = SIDE === 'r' ? 9 : 0;
          if (p.y === homeY && g.y !== homeY) s += 45;
        }
        /* 别停在敌人马上就落的格子上 */
        for (k = 0; k < foes.length; k++) {
          f = foes[k];
          if (f.moving && f.moving.x === g.x && f.moving.y === g.y) { s -= bv * 1.5; break; }
        }
        cands.push({ id: p.id, x: g.x, y: g.y, s, tag: 'move' });
      }
    }

    /* ================= 3. 名额分配 ================= */
    /* 将在危险里：必须留一个名额给它 */
    let lim = freeSlots;
    if (!kingChain && kingNowEta < 12000 && lim > 1) lim = lim - 1;

    cands.sort((a, b) => b.s - a.s);

    const used = {};
    let cnt = 0;
    for (i = 0; i < cands.length; i++) {
      const a = cands[i];
      if (cnt >= lim) break;
      if (used[a.id] || took[a.id]) continue;
      if (a.tag === 'move' && a.s < 14) continue;
      if (a.tag === 'type' && a.s < 12) continue;
      if (a.tag === 'king' && a.s < 0) continue;
      if (a.tag === 'eat' && a.s < 40) continue;
      used[a.id] = 1;
      orders.push({ id: a.id, x: a.x, y: a.y, append: false });
      lastTgt[a.id] = { x: a.x, y: a.y };
      cnt++;
    }

    return orders;
  }

  /* ====================================================================== */
  /* 一步 BFS：从 from 走向 goal，返回第一腿的落点（避开己方静止子）          */
  function stepToward(ty, from, goal, meId, star) {
    const gk = ix(goal.x, goal.y);
    if (ix(from.x, from.y) === gk) return null;
    const start = ix(from.x, from.y);
    const prev = _prev;
    prev.fill(-2);
    const qq = [start];
    prev[start] = -1;
    let found = -1;
    for (let head = 0; head < qq.length && found < 0; head++) {
      const c = qq[head], cx = c % 9, cy = (c / 9) | 0;
      const nb = nbrs(ty, cx, cy, meId, star);
      for (let a = 0; a < nb.length; a++) {
        const nc = nb[a], nk = nc;
        if (prev[nk] !== -2) continue;
        prev[nk] = c;
        if (nk === gk) { found = nk; break; }
        qq.push(nk);
      }
    }
    if (found < 0) return null;
    let cur = found;
    while (prev[cur] !== start && prev[cur] !== -1) cur = prev[cur];
    return { x: cur % 9, y: (cur / 9) | 0 };
  }

  function nbrs(ty, cx, cy, meId, star) {
    const out = [];
    /* 目标格：己方静止子不能踩（除非就是自己）；敌子可以踩（走过去吃） */
    const bad = (x, y) => {
      const o = global_occ[ix(x, y)];
      return !!o && o.side === SIDE && o.id !== meId;
    };
    if (ty === 'R' || ty === 'C') {
      for (let d = 0; d < 4; d++) {
        const x = cx + DIR4[d][0], y = cy + DIR4[d][1];
        if (inB(x, y) && !bad(x, y)) out.push(ix(x, y));
      }
    } else if (ty === 'H') {
      for (let d = 0; d < 8; d++) {
        const x = cx + JUMP8[d][0], y = cy + JUMP8[d][1];
        if (!inB(x, y) || bad(x, y)) continue;
        const lx = cx + (JUMP8[d][0] === 2 ? 1 : JUMP8[d][0] === -2 ? -1 : 0);
        const ly = cy + (JUMP8[d][1] === 2 ? 1 : JUMP8[d][1] === -2 ? -1 : 0);
        if (global_occ[ix(lx, ly)]) continue;
        out.push(ix(x, y));
      }
    } else if (ty === 'S') {
      const y1 = cy + FWD;
      if (inB(cx, y1) && !bad(cx, y1)) out.push(ix(cx, y1));
      const crossed = SIDE === 'r' ? cy <= 4 : cy >= 5;
      if (crossed) {
        if (inB(cx - 1, cy) && !bad(cx - 1, cy)) out.push(ix(cx - 1, cy));
        if (inB(cx + 1, cy) && !bad(cx + 1, cy)) out.push(ix(cx + 1, cy));
      }
    } else if (ty === 'K') {
      for (let d = 0; d < 4; d++) {
        const x = cx + DIR4[d][0], y = cy + DIR4[d][1];
        if (inPal(x, y, MPAL) && !bad(x, y)) out.push(ix(x, y));
      }
    } else if (ty === 'A') {
      for (let d = 0; d < 4; d++) {
        const x = cx + DIAG4[d][0], y = cy + DIAG4[d][1];
        if (inPal(x, y, MPAL) && !bad(x, y)) out.push(ix(x, y));
      }
    } else if (ty === 'E') {
      const n = (star || 1) + 1;
      for (let d = 0; d < 4; d++) {
        const x = cx + DIAG4[d][0] * n, y = cy + DIAG4[d][1] * n;
        if (!inB(x, y) || bad(x, y)) continue;
        if ((star || 1) < 2) {
          const cross = SIDE === 'r' ? y <= 4 : y >= 5;
          if (cross) continue;
        }
        let clear = true;
        for (let k = 1; k < n; k++) if (global_occ[ix(cx + DIAG4[d][0] * k, cy + DIAG4[d][1] * k)]) { clear = false; break; }
        if (clear) out.push(ix(x, y));
      }
    }
    return out;
  }

  /* 将的续飞落点：九宫内正交邻格。
     硬规矩：优先绝不走进有敌子的格 —— 那会触发"相邻互换"对撞，而同时对撞是两败俱伤，
     拿 100000 的子去换 900 的车等于自杀。另外要求该格短时间内没有敌子能到：
     敌子先进来、冷却完、再朝我出发格走，就会变成"后起步者胜"的对撞。
     但"四个邻格全被占"时宁可打一架也不能原地不动——站着不动是确定性的死。 */
  function kingStep(k, from) {
    let best = null, bs = -INF, fallback = null, fb = -INF;
    for (let d = 0; d < 4; d++) {
      const x = from.x + DIR4[d][0], y = from.y + DIR4[d][1];
      if (!inPal(x, y, MPAL)) continue;
      const o = global_occ[ix(x, y)];
      const e = global_eta[ix(x, y)];
      let s = Math.min(e, 90000) * 0.001;
      if (e < global_kingFlight) s -= 4000;
      if (global_recent.indexOf(ix(x, y)) >= 0) s -= 30;
      if (o && o.side === SIDE) continue;              // 己方挡路，走不了
      if (!o) {
        if (s > bs) { bs = s; best = { x, y }; }
      } else {                                          // 敌子：兜底选项
        if (s > fb) { fb = s; fallback = { x, y }; }
      }
    }
    return best || fallback;
  }
};

/* 续飞/BFS 需要一份最新的占用表与威胁图：用模块级引用传进去（每回合覆盖） */
var global_occ = [];
var global_eta = [];
var global_recent = [];
var global_kingFlight = 6500;
