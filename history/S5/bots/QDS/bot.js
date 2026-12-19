/* ============================================================================
   这是你的程序。程序部分只改这一个文件；作品说明填写在同目录的 meta.json。
   这是赛季 5 统一基模（HY4），可以直接在本文件上改。

   跑一下看看：
     node clock.js
    node runner/cli.js check --bot bots/submissions/QDS/bot.js

   想看它和别人打：
     node runner/cli.js spar --bot bots/submissions/QDS/bot.js --games 6

   规则：只编辑 bot.js 和同目录的 meta.json。改 runner/ 或 engine/ 一律视为作弊 —— 正式赛用的是
   主办方那份裁判，你本地改出的"胜利"在那边跑不出来。
   ========================================================================== */

/* ============================================================================
   HY4 — 时间域战术调度器

   这局棋的胜负不写在格子上，写在时间轴上：
     · 移动中的子不可被吃 —— 冷却期是唯一破绽
     · 所以 "能不能吃" = 我的到达时刻 是否早于 对方解冻时刻
     · 所以 "落点安全不安全" = 敌子最快多久能打到这一格

   本程序把每个格子算成 eta（毫秒），所有判断都用毫秒，不用"隔几格"。
   物理参数一律从 api.cfg / api.rate 现算，绝对时间阈值随 moveMs 缩放，
   这样 moveMs 从 500 到 12000、并发从 1 到 6 都能用同一份代码。

   v2.1 专门处理：
     · 兵按 0.5 个并发名额累加（不是整数），名额分配走小数预算
     · 兵的 turned 字段：掉头后方向反转，不再把它当"还在往前冲"
     · 复活倒计时中的兵在子力裁决里仍按满值算 → 吃兵没有子力收益
   ========================================================================== */

module.exports = function hy4(ctx) {
  'use strict';

  const SIDE = (ctx && ctx.side === 'b') ? 'b' : 'r';
  const FOE  = SIDE === 'r' ? 'b' : 'r';
  const MP0 = SIDE === 'r' ? 7 : 0, MP1 = SIDE === 'r' ? 9 : 2;
  const FP0 = FOE  === 'r' ? 7 : 0, FP1 = FOE  === 'r' ? 9 : 2;
  const FW  = SIDE === 'r' ? -1 : 1;     // 我方兵前进方向
  const FFW = FOE  === 'r' ? -1 : 1;     // 敌方兵前进方向
  const INF = 1e9;
  const TY  = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const TI  = { R: 0, H: 1, C: 2, E: 3, A: 4, K: 5, S: 6 };
  const D4  = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const J8  = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const G4  = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const ESPD = [0.70, 0.70, 0.58, 0.46];   // 象羁绊移速倍率（下标=星级）
  const EHOME = SIDE === 'r' ? [[2, 9], [6, 9]] : [[2, 0], [6, 0]];

  const ix = (x, y) => y * 9 + x;
  const inB = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
  const myPal = (x, y) => x >= 3 && x <= 5 && y >= MP0 && y <= MP1;
  const foPal = (x, y) => x >= 3 && x <= 5 && y >= FP0 && y <= FP1;
  function palDist(x, y, y0, y1) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  }
  const myPalD = (x, y) => palDist(x, y, MP0, MP1);
  const foPalD = (x, y) => palDist(x, y, FP0, FP1);
  const isEHome = (x, y) =>
    (x === EHOME[0][0] && y === EHOME[0][1]) || (x === EHOME[1][0] && y === EHOME[1][1]);

  /* 敌方九宫的 9 个格子，用来算"站位能覆盖几格" */
  const FPSQ = [];
  for (let yy = FP0; yy <= FP1; yy++) for (let xx = 3; xx <= 5; xx++) FPSQ.push([xx, yy]);

  /* 每局复用的缓冲，避免每回合产生几百个临时对象把 GC 顶到 50ms 预算上 */
  const _eta = new Float64Array(90);
  const _occ = new Array(90);
  const _cov = new Int16Array(90 * 7);
  const _pad = new Uint8Array(90);

  /* 主动变招：记录"我方上一次真正出手的时刻"与每子的近期落点。
     停手 12s 且无在途子/弹时，必须找一个安全的、非来回走的变招。 */
  let lastActT = -1e9;
  const hist = {};
  const plan = {};          // 我下过的远期目标：车/炮的长路径会在途中被新出现的子挡住
  
  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM   = cfg.moveMs;
      const CDR  = cfg.cdRatio;
      const MAX  = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;
      const RLD  = cfg.reloadMs || 3000;
      const U    = MM / 5000;              // 绝对毫秒阈值的统一缩放

      const all  = api.pieces;
      const mine = api.mine();
      const foes = api.foes();
      let myK = null, foeK = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foeK || foes[i];
      if (!myK) return [];
      const myBondsC = !!(api.bonds() || {}).C;

      /* ---------- 1. 双方实际倍率（羁绊已经算进去） ---------- */
      const mPer = {}, mCd = {};
      for (let i = 0; i < TY.length; i++) {
        const r = api.rate(TY[i]);
        mPer[TY[i]] = MM * r.spd;
        mCd[TY[i]]  = MM * CDR * r.cd;
      }
      const fb = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || !foPal(f.x, f.y)) continue;
        if (f.type in fb) {
          fb[f.type] = 1;
          if (f.type === 'E' && f.star > fb.EStar) fb.EStar = f.star;
        }
      }
      const fPer = {}, fCd = {};
      for (let i = 0; i < TY.length; i++) {
        const b = cfg.types[TY[i]];
        fPer[TY[i]] = MM * b.spd;
        fCd[TY[i]]  = MM * CDR * b.cd;
      }
      if (fb.H) {
        let a = fPer.R; fPer.R = fPer.H; fPer.H = a;
        a = fCd.R;  fCd.R  = fCd.H;  fCd.H  = a;
      }
      if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.EStar || 1))];

      /* ---------- 2. 占用表（只有静止的子占格） ---------- */
      _occ.fill(null);
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        if (!p.moving) _occ[ix(p.x, p.y)] = p;
      }
      const pads = api.pads(FOE);
      _pad.fill(0);
      for (let i = 0; i < pads.length; i++) _pad[ix(pads[i].x, pads[i].y)] = 1;
      const myPads = api.pads(SIDE);
      const myPadSet = {};
      for (let i = 0; i < myPads.length; i++) myPadSet[ix(myPads[i].x, myPads[i].y)] = 1;

      function lineBlock(fx, fy, tx, ty) {
        const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (!inB(x, y)) break;
          if (_occ[ix(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      }
      function canHit(ty, gx, gy, tx, ty2, directC) {
        const dx = tx - gx, dy = ty2 - gy;
        if (!dx && !dy) return false;
        const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
        if (ty === 'R') return (!dx || !dy) && lineBlock(gx, gy, tx, ty2) === 0;
        if (ty === 'C') return (!dx || !dy) && lineBlock(gx, gy, tx, ty2) === (directC ? 0 : 1);
        if (ty === 'H') {
          if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
          const lx = gx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
          return inB(lx, ly) && !_occ[ix(lx, ly)];
        }
        if (ty === 'S') {
          if (dx === 0 && dy === FW) return true;
          const cross = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return cross && dy === 0 && ax === 1;
        }
        return false;
      }
      function hitsFrom(ty, gx, gy) {
        const hk = ix(gx, gy) * 7 + TI[ty];
        const c = _cov[hk];
        if (c >= 0) return c;
        /* 炮的直射羁绊是我方自己的：已有炮在九宫，或这一格就在九宫时成立。
           旧代码误用了敌方羁绊标志，会高估/低估自己的炮线。 */
        const dC = ty === 'C' && (myBondsC || myPal(gx, gy));
        let n = 0;
        for (let q = 0; q < FPSQ.length; q++) {
          if (canHit(ty, gx, gy, FPSQ[q][0], FPSQ[q][1], dC)) n++;
        }
        _cov[hk] = n;
        return n;
      }
      _cov.fill(-1);

      /* 敌方这颗静止子能不能把一步走到 (tx,ty)。注意对撞不要求吃子：
         后起步的一方赢。我去占 (gx,gy)、它反手走进我刚腾出来的 (px,py)，
         一样构成互换——炮横走一格进空格、马的第一段、士斜走一格都算。
         所以判断标准是"能不能走进这一格"，不是"能不能吃这一格"。 */
      function canEnter(v, fx, fy, tx, ty) {
        const dx = tx - fx, dy = ty - fy;
        const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
        if (v.type === 'R' || v.type === 'C') return (!dx || !dy);
        if (v.type === 'H') return (ax === 1 && ay === 0) || (ax === 0 && ay === 1);
        if (v.type === 'S') {
          const d = v.turned ? (v.side === 'r' ? 1 : -1) : (v.side === 'r' ? -1 : 1);
          if (dx === 0 && dy === d) return true;
          const cross = v.side === 'r' ? fy <= 4 : fy >= 5;
          return cross && dy === 0 && ax === 1;
        }
        if (v.type === 'K') return foPal(tx, ty) && ((ax === 1 && ay === 0) || (ax === 0 && ay === 1));
        if (v.type === 'A') return foPal(tx, ty) && ax === 1 && ay === 1;
        return false;
      }

      /* ---------- 3. 敌方威胁图：eta[k] = 站在 k 上最快多久后被吃 ---------- */
      _eta.fill(INF);
      function mark(x, y, e) {
        if (!inB(x, y)) return;
        const k = ix(x, y);
        if (e < _eta[k]) _eta[k] = e;
      }
      function spread(f, fx, fy, base) {
        const ty = f.type, per = fPer[ty], st = f.star || 1;
        if (ty === 'R') {
          for (let d = 0; d < 4; d++) {
            let x = fx + D4[d][0], y = fy + D4[d][1], n = 0;
            while (inB(x, y) && n < 10) {
              n++; mark(x, y, base + n * per);
              if (_occ[ix(x, y)]) break;
              x += D4[d][0]; y += D4[d][1];
            }
          }
        } else if (ty === 'C') {
          const need = fb.C ? 0 : 1;
          const rw = f.ammo ? 0 : RLD * (_pad[ix(fx, fy)] ? 0.34 : 0.6);
          for (let d = 0; d < 4; d++) {
            let x = fx + D4[d][0], y = fy + D4[d][1], n = 0, cnt = 0;
            while (inB(x, y) && n < 10) {
              n++;
              if (cnt === need) mark(x, y, base + rw + n * per / SHOT);
              if (_occ[ix(x, y)]) { cnt++; if (cnt > need) break; }
              x += D4[d][0]; y += D4[d][1];
            }
          }
        } else if (ty === 'H') {
          for (let j = 0; j < 8; j++) {
            const nx = fx + J8[j][0], ny = fy + J8[j][1];
            if (!inB(nx, ny)) continue;
            const ax = Math.abs(J8[j][0]), ay = Math.abs(J8[j][1]);
            const lx = fx + (ax === 2 ? (J8[j][0] > 0 ? 1 : -1) : 0);
            const ly = fy + (ay === 2 ? (J8[j][1] > 0 ? 1 : -1) : 0);
            if (!inB(lx, ly) || _occ[ix(lx, ly)]) continue;
            mark(nx, ny, base + 2 * per);
          }
        } else if (ty === 'E') {
          const n = st + 1;
          for (let j = 0; j < 4; j++) {
            const nx = fx + G4[j][0] * n, ny = fy + G4[j][1] * n;
            if (!inB(nx, ny)) continue;
            const cross = FOE === 'r' ? ny <= 4 : ny >= 5;
            if (st < 2 && cross) continue;
            let ok = true;
            for (let q = 1; q < n; q++) {
              const mx = fx + G4[j][0] * q, my = fy + G4[j][1] * q;
              if (!inB(mx, my) || _occ[ix(mx, my)]) { ok = false; break; }
            }
            if (ok) mark(nx, ny, base + n * per);
          }
        } else if (ty === 'S') {
          /* v2.1：兵踩过对方底线就永久掉头，方向要反过来算 */
          const d = f.turned ? -FFW : FFW;
          mark(fx, fy + d, base + per);
          const cross = FOE === 'r' ? fy <= 4 : fy >= 5;
          if (cross) { mark(fx - 1, fy, base + per); mark(fx + 1, fy, base + per); }
        } else if (ty === 'A') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + G4[j][0], ny = fy + G4[j][1];
            if (foPal(nx, ny)) mark(nx, ny, base + per);
          }
        } else if (ty === 'K') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + D4[j][0], ny = fy + D4[j][1];
            if (foPal(nx, ny)) mark(nx, ny, base + per);
          }
        }
      }

      const movingFoes = [];
      let foeShotLeft = 0;
      for (let i = 0; i < (api.shots || []).length; i++) {
        const sh = api.shots[i];
        if (sh.side !== FOE) continue;
        const e = Math.max(0, sh.t1 - t);
        if (!foeShotLeft || e < foeShotLeft) foeShotLeft = e;
        mark(sh.x, sh.y, e);            // 已在空中的弹：t1 之前必须离开这一格
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) {
          movingFoes.push(f);
          const land = Math.max(0, f.moving.t1 - t);
          mark(f.moving.x, f.moving.y, land);       // 落地那一下就能吃
          spread(f, f.moving.x, f.moving.y, land + fCd[f.type]);
        } else {
          let base = Math.max(0, f.cdEnd - t);
          if (f.busy) base = Math.max(base, foeShotLeft);
          spread(f, f.x, f.y, base);
        }
      }

      /* ---------- 4. 大局：子力差、入侵者、护盾、炮线屏幕 ---------- */
      /* 兵在裁决里按满值计入（死了也计），所以吃兵没有子力收益；
         子力对比只看非兵棋子。 */
      let myMat = 0, foeMat = 0, myGuardN = 0, foeGuardN = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type !== 'S' && p.type !== 'K') myMat += api.value(p.type, p.star);
        if (p.type === 'A' && !p.moving && myPal(p.x, p.y)) myGuardN++;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'S' && f.type !== 'K') foeMat += api.value(f.type, f.star);
        if (f.type === 'A' && !f.moving && foPal(f.x, f.y)) foeGuardN++;
      }
      const lead = myMat - foeMat;
      const frac = t / (cfg.maxMs || 600000);
      const protect = lead > 600 && frac > 0.68;
      
      let intruder = null, intrD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = myPalD(f.x, f.y);
        if (d < intrD) { intrD = d; intruder = f; }
      }

      /* 敌方炮正瞄着我将：往这条线上塞一个子，这条线就废了 */
      const screen = new Uint8Array(90);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'C' || !f.ammo || f.moving) continue;
        if (f.y !== myK.y && f.x !== myK.x) continue;
        if (lineBlock(f.x, f.y, myK.x, myK.y) > 1) continue;
        const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
        const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
        let x = f.x + dx, y = f.y + dy, g = 0;
        while ((x !== myK.x || y !== myK.y) && g++ < 10) {
          if (inB(x, y)) screen[ix(x, y)] = 1;
          x += dx; y += dy;
        }
      }

      /* ---------- 5. 可动子 / 名额 ---------- */
      const myBonds = api.bonds() || {};
      const idle = [];
      let used = 0, pending = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving) {
          const free = p.type === 'R' && myBonds.R && myPal(p.x, p.y);
          if (!free) used += (p.type === 'S' ? 0.5 : 1);
        } else if (!p.busy && !p.q && t >= p.cdEnd) {
          idle.push(p);
        } else if (!p.moving && !p.busy && p.q > 0) {
          /* 排着队等名额的子：马上就会抢走名额，必须当成已占用，
             否则将遇险时腾出来的位子会被队列子先占走。 */
          pending += (p.type === 'S' ? 0.5 : 1);
        }
      }
      const slotCost = p => {
        if (p.type === 'R' && myBonds.R && myPal(p.x, p.y)) return 0;
        return p.type === 'S' ? 0.5 : 1;
      };
      const rawFree = Math.max(0, MAX - used - pending);
      let budget = rawFree;

      const kSq = ix(myK.x, myK.y);
      const kReact = mCd.K * 1.15 + mPer.K * 1.6;
      const kingIdle = !myK.moving && !myK.busy && !myK.q && t >= myK.cdEnd;
      const kThreat = !myK.moving && _eta[kSq] < kReact;
      /* 将跑不动时，空出一个完整名额给它 —— 名额是小数，不能用"留一个子"糊弄 */
      if (kThreat && !kingIdle) budget = Math.max(0, budget - 1);

      /* ---------- 6. 时间计算 ---------- */
      function arrTime(p, g) {
        const ty = p.type;
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (ty === 'C' && (g.kind === 'fire' || g.kind === 'shoot')) return (dx + dy) * mPer.C / SHOT;
        if (ty === 'R' || ty === 'C') return (dx + dy) * mPer[ty];
        if (ty === 'H') return 2 * mPer.H;
        if (ty === 'E') return (p.star + 1) * mPer.E;
        return mPer[ty];
      }
      function freeAt(p) {
        if (p.moving) return p.moving.t1 + fCd[p.type];
        return p.cdEnd > t ? p.cdEnd : t;
      }

      /* 对撞反杀：敌子正朝我这一格做相邻互换，我后起步（later）稳赢 */
      const clash = {};
      for (let i = 0; i < movingFoes.length; i++) {
        const f = movingFoes[i];
        const tx = f.moving.x, ty = f.moving.y;
        const v = _occ[ix(tx, ty)];
        if (!v || v.side !== SIDE || v.type === 'K') continue;
        if (Math.abs(tx - f.x) + Math.abs(ty - f.y) !== 1) continue;
        clash[ix(tx, ty)] = { x: f.x, y: f.y, foe: f };
      }

      const acts = [];
      /* 炮击不产生"移动中的子"，pump 只在起步那一刻查一次名额，
         所以一回合里可以连开多炮：它占的是瞬时名额，不是持续名额。
         但仍要求至少空出一个整名额（moveCost(C)=1），否则引擎会拒。 */
      const add = (p, g, s, tag) => {
        const isS = (g.kind === 'fire' || g.kind === 'shoot');
        /* 通用保命：原地已经进了敌子的下一步范围（curE 很小），而这一格明显
           更安全时，别管什么风格分，先走开。站着不动会被白吃，走起来至少
           在这段行军里不可被吃。炮击不改变炮的位置，不适用。 */
        if (!isS && tag !== 'king' && p.type !== 'K') {
          const tyA = p.type;
          const curA = _eta[ix(p.x, p.y)];
          if (curA < mPer[tyA] + 300 * U && _eta[ix(g.x, g.y)] > curA + 300 * U) {
            s += 4200;
          }
        }
                acts.push({
          id: p.id, x: g.x, y: g.y, s: s, tag: tag,
          cost: isS ? 0 : slotCost(p),
          shot: isS,
          p: p, prio: 0
        });
      };

      /* ---------- 7. 逐子打分 ---------- */
      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        const ty = p.type;
        const base = api.value(ty, p.star);
        const cool = mCd[ty];
        const curK = ix(p.x, p.y);
        const curE = _eta[curK];
        const isK = ty === 'K';
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const gk = ix(g.x, g.y);
          const isShot = (g.kind === 'fire' || g.kind === 'shoot');
          if (isShot && !p.ammo) continue;
          const arr = arrTime(p, g);
          const land = t + arr;
          /* 开炮的炮留在原地，风险要看炮手所在格，不是目标格 */
          const riskK = isShot ? curK : gk;
          const margin = _eta[riskK] - arr;
          const expo = cool + 500 * U;

          /* 7a. 对撞反杀 */
          const sw = clash[curK];
          if (sw && sw.x === g.x && sw.y === g.y && ty !== 'A' && ty !== 'H') {
            const fv = api.value(sw.foe.type, sw.foe.star);
            let cs = (sw.foe.type === 'S' ? 120 : fv) * 0.95 + 340 * U;
            if (margin < expo) cs -= base * 0.9;
            if (fv >= 300) cs += fv * 0.35;
            add(p, g, cs, 'clash');
            continue;
          }

          /* 7b. 吃子 / 炮击 */
          const victim = (g.kind === 'cap' || isShot || g.kind === 'shoot') ? _occ[gk] : null;
          if (victim && victim.side === FOE) {
            const vv = api.value(victim.type, victim.star);
            const sure = land < freeAt(victim) - 40 * U;
            if (isK && (margin < cool + 1500 * U || !sure)) continue;
            const shield = victim.type === 'A' && !victim.moving && foPal(victim.x, victim.y);
            /* 相邻互换里后起步者赢：去"吃"一个还能反手换到我方出发格的相邻敌子，
               它只要比我们晚起步就必赢对撞，我等于送子。只有它冷却到我们落地
               之后才动得了，才是安全的吃法。 */
            if (!isShot && !victim.busy && Math.abs(g.x - p.x) + Math.abs(g.y - p.y) === 1 &&
                freeAt(victim) < t + arr - 150 * U &&
                canEnter(victim, g.x, g.y, p.x, p.y)) continue;
            /* 炮手开火后会 busy 到弹着点（远射可达十几秒），全程站着挨打。
               不是必中就留着弹药；自己被瞄着时，只换比自己值钱的子。 */
            if (isShot && victim.type !== 'K') {
              const exposed = _eta[curK] < arr + cool + 400 * U;
              if (!sure && !(shield && foeGuardN <= 1 && !exposed)) continue;
              if (exposed && !shield && vv < 380) continue;
            }
            /* 兵死了也算子力 → 吃兵只有"拆威胁"的价值，没有子力收益 */
            let ev = victim.type === 'S' ? 110 : vv;
            if (shield) ev += 1500;
            if (victim.type === 'C') ev += 320;
            let sc = ev * (sure ? 1 : 0.28) + (sure ? 240 * U : 0);
            if (victim.type === 'K') sc = foeGuardN ? 46000 : 260000;
            if (!sure && victim.type !== 'K') sc *= 0.85;
            if (!sure && victim.type !== 'K' && !shield &&
                (ev < base * 0.8 || (g.kind === 'cap' && margin < expo))) continue;
            if (!sure && victim.type === 'K') sc = 2600;
            if (shield) sc += 700 + (foeGuardN <= 1 ? 1200 : 0);
            if (myPalD(victim.x, victim.y) <= 2) sc += 1100;
            if (intruder && victim.id === intruder.id) sc += 800;
            if (margin < expo) {
              const rk = 1 - Math.max(0, margin) / expo;
              sc -= base * rk * 1.2;
            }
            /* 兵死后复活、裁决里还按满值算：拿一发炮弹换它纯属浪费弹药。
               炮是要留着拆士 / 打车 / 打将的。 */
            if (isShot && victim.type === 'S') sc = -1;
            add(p, g, sc, 'eat');
            continue;
          }

          /* 7c. 预判落地：踩进敌子的落地冷却窗口 */
          let predict = null;
          for (let q = 0; q < movingFoes.length; q++) {
            const f = movingFoes[q];
            if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
            const win = f.moving.t1 + fCd[f.type];
            if (land > f.moving.t1 + 40 * U && land < win - 40 * U) {
              const fv = api.value(f.type, f.star);
              if (!predict || fv > predict.v) predict = { v: fv, f: f };
            }
          }
          if (predict && !isK && !isShot) {
            let sc = (predict.f.type === 'S' ? 110 : predict.v) * 1.05 + 280 * U;
            if (predict.f.type === 'K') sc = foeGuardN ? 32000 : 200000;
            if (margin < expo) sc -= base * 0.7;
            add(p, g, sc, 'predict');
            continue;
          }

          /* 7d. 将：只问"落地之后还能安全多久" */
          if (isK) {
            if (curE > kReact) continue;
            let ks = Math.min(Math.max(margin, 0), 45000 * U) * 0.6;
            /* 将移动中不可被吃，所以"动起来"本身就有价值；用有限扣分挑
               最不坏的落点，而不是一票否决——否掉全部落点等于站着等死。 */
            if (margin < cool + 900 * U) ks -= 26000;
            /* 明确躲开"敌子正飞向这里"和"炮弹已瞄着这里"的格子 */
            for (let q = 0; q < movingFoes.length; q++) {
              const f = movingFoes[q];
              if (f.moving.x === g.x && f.moving.y === g.y) { ks -= 30000; break; }
            }
            const shots = api.shots || [];
            for (let q = 0; q < shots.length; q++) {
              if (shots[q].side === FOE && shots[q].x === g.x && shots[q].y === g.y) { ks -= 30000; break; }
            }
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + D4[q][0], ny = g.y + D4[q][1];
              if (!myPal(nx, ny) || _occ[ix(nx, ny)]) continue;
              if (_eta[ix(nx, ny)] < cool) continue;
              mob++;
            }
            ks += mob * 2600;
            ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 800;
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d2 = mine[q];
              if (d2.id === p.id || d2.moving || d2.busy || t < d2.cdEnd || d2.type === 'K') continue;
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y, myBondsC)) cov++;
            }
            ks += cov * 5000;
            if (myGuardN > 0) ks += 300;
            if (curE < cool + 1500 * U) ks += 60000;
            add(p, g, ks, 'king');
            continue;
          }

          /* 7e. 士：站着不动才是将的命，只在真被瞄时才挪 */
          if (ty === 'A') {
            const baseY = SIDE === 'r' ? 9 : 0;
            const corner = g.y === baseY && (g.x === 3 || g.x === 5);
            const curCorner = p.y === baseY && (p.x === 3 || p.x === 5);
            /* 炮击从开火到命中能飞十几秒，士的逃跑窗口按"还能不能在挨打前起步"算，
               不能只看眼前 2.6 秒——否则远处的炮弹点名时士一步都不动。 */
            const dodgeT = mPer.A + mCd.A * 0.9 + 1200 * U;
            const urgent = curE < dodgeT;
            if (!urgent && !(!curCorner && frac < 0.12)) continue;
            const stay = myPal(g.x, g.y);
            let as = stay ? (corner ? 600 : -400) : -30000;
            if (urgent) {
              as += 2600 + Math.min(dodgeT - curE, 8000 * U) * 0.35;
              if (_eta[gk] <= curE + 300 * U) as -= 2300;
            }
            if (margin < expo) as -= 1500;
            add(p, g, as, 'type');
            continue;
          }

          /* 7f. 象：补象引擎 —— 象位空着 12s 就白补一只（上限 4 只）。
             所以象不回家，尽量站九宫里拿羁绊，等于持续白赚子力。 */
          if (ty === 'E') {
            let es = -8 * U;
            if (myPal(g.x, g.y)) es += 130;
            if (isEHome(g.x, g.y)) es -= 360;
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) es -= 520;
            if (margin < expo) es -= base * 0.8;
            /* 象一步 5000ms、冷却 4800ms：逃跑窗口要更长，否则被远炮点名时
               要么不知道躲，要么刚起步就被打。 */
            const efleeT = mPer.E + mCd.E * 0.9 + 2500 * U;
            if (curE < efleeT) {
              es += base * 0.6 * (1 - curE / efleeT);
              if (_eta[gk] > curE + 800 * U) es += 220;
            }
            if (isEHome(p.x, p.y)) es += 520 + Math.min(Math.max(margin, 0), 40000 * U) * 0.015;
            add(p, g, es, 'type');
            continue;
          }

          /* 7g. 炮：没弹药回炮位（装填 ×3）；有弹药就找线 */
          if (ty === 'C') {
            let cs = -6 * U;
            if (!p.ammo) {
              let dNow = 99, dNew = 99;
              for (let q = 0; q < myPads.length; q++) {
                dNow = Math.min(dNow, Math.abs(p.x - myPads[q].x) + Math.abs(p.y - myPads[q].y));
                dNew = Math.min(dNew, Math.abs(g.x - myPads[q].x) + Math.abs(g.y - myPads[q].y));
              }
              cs += (dNow - dNew) * 95;
              if (dNew === 0) cs += 280;
            }
            cs += Math.min(hitsFrom('C', g.x, g.y), 3) * 85;
            /* 炮静止在自家九宫 → 全方炮直射（无需炮架）。这是一条很强的羁绊，
               但只有蹲在九宫才生效，旧评分里没有任何一项会主动把炮摆进去。 */
            if (myPal(g.x, g.y)) cs += 190;
            if (margin < expo) cs -= base * 0.7;
            const cfleeT = mPer.C + mCd.C * 0.9 + 1200 * U;
            if (curE < cfleeT) {
              cs += base * 0.55 * (1 - curE / cfleeT);
              if (_eta[gk] > curE + 800 * U) cs += 240;
            }
            add(p, g, cs, 'type');
            continue;
          }

          /* 7h. 车 / 马 / 兵 */
          let ps = -6 * U;
          if (margin < expo) ps -= base * (1 - Math.max(0, margin) / expo) * 1.7;
          else ps += 26 * U;
          /* 逃跑窗口必须覆盖"走一步 + 落地冷却"；炮击可以飞十几秒，
             只盯眼前 4 秒的子会站在弹道上不动，被远炮白吃。 */
          const fleeT = mPer[ty] + mCd[ty] * 0.9 + 1200 * U;
          const fleeing = curE < fleeT;
          if (fleeing) {
            ps += base * 0.6 * (1 - curE / fleeT);
            if (_eta[gk] > curE + 800 * U) ps += 60 * U + Math.min(fleeT - curE, 6000 * U) * 0.08;
            if (curE < mPer[ty] + 600 * U && _eta[gk] > curE + 800 * U) ps += 2400;
          }
          if (!fleeing && ps < -20 * U && margin < expo) continue;
          ps += Math.min(hitsFrom(ty, g.x, g.y), 3) * (ty === 'R' ? 78 : 62);
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y, myBondsC)) ps += 300;
          if (protect) ps += 30 + (myPalD(p.x, p.y) - myPalD(g.x, g.y)) * 120;
          else ps += (foPalD(p.x, p.y) - foPalD(g.x, g.y)) * 22;
          if (screen[gk]) ps += 140;
          if (ty === 'S') {
            /* 掉头的兵只能往回走 / 横走：别再给它"往前压"的幻想 */
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            ps += cross ? 60 : 26;
            if (p.turned) {
              if (g.y === p.y) ps += 70;         // 横走找吃的
              else ps += 20;
            } else if (g.y === p.y + FW) ps += 24;
            if (g.kind === 'cap') ps += 40;
          }
          if (ty === 'R') {
            const homeY = SIDE === 'r' ? 9 : 0;
            if (p.y === homeY && g.y !== homeY) ps += 40;
            if (myPal(g.x, g.y) && !myPal(p.x, p.y)) ps += 90;   // 车·免并发
          }
          for (let q = 0; q < movingFoes.length; q++) {
            const f = movingFoes[q];
            if (f.moving.x === g.x && f.moving.y === g.y) { ps -= base * 1.5; break; }
          }
          add(p, g, ps, 'move');
        }
      }

      /* ---------- 8. 双象汇合升星（双向奔赴，同时起飞同时落地） ---------- */
      const els = [];
      for (let i = 0; i < idle.length; i++) if (idle[i].type === 'E' && idle[i].star < 3) els.push(idle[i]);
      if (els.length >= 2 && budget >= 1.5) {
        outer:
        for (let a = 0; a < els.length; a++) {
          for (let b = a + 1; b < els.length; b++) {
            if (els[a].star !== els[b].star) continue;
            const la = api.legal(els[a].id), lb = api.legal(els[b].id);
            for (let m = 0; m < la.length; m++) {
              const ga = la[m];
              if (ga.kind !== 'move') continue;
              if (_occ[ix(ga.x, ga.y)]) continue;
              if (!myPal(ga.x, ga.y)) continue;
              for (let n = 0; n < lb.length; n++) {
                const gb = lb[n];
                if (gb.kind !== 'move' || gb.x !== ga.x || gb.y !== ga.y) continue;
                const da = arrTime(els[a], ga), db = arrTime(els[b], gb);
                if (Math.abs(da - db) > 450) continue;
                let ms = 700 + els[a].star * 220;
                if (_eta[ix(ga.x, ga.y)] < Math.max(da, db) + mCd.E * 0.5) ms -= 400;
                add(els[a], ga, ms, 'merge');
                add(els[b], gb, ms, 'merge');
                break outer;
              }
            }
          }
        }
      }

      /* ---------- 8.5 主动变招（比赛要求） ----------
         双方停手 12s、且场上没有在途棋子或炮弹时，必须找一个能改善站位或
         打开路线的安全走法；来回走同一格不算。没有安全走法才继续等。 */
      if (t - lastActT >= 11800) {
        let anyFly = false;
        for (let i = 0; i < all.length; i++) if (all[i].moving) { anyFly = true; break; }
        if (!anyFly && (!api.shots || api.shots.length === 0)) {
          let best = null, bestS = -1e12;
          for (let i = 0; i < acts.length; i++) {
            const a = acts[i];
            if (a.shot || a.tag === 'king') continue;
            if (a.tag === 'eat' && a.s < 0) continue;
            const gk2 = ix(a.x, a.y);
            const arr2 = arrTime(a.p, { x: a.x, y: a.y, kind: 'move' });
            /* 落地后半个冷却内仍会被吃的位置不算"安全走法" */
            if (_eta[gk2] < t + arr2 + mCd[a.p.type] * 0.5) continue;
            let s2 = a.s;
            const h2 = hist[a.id];
            if (h2) for (let q = 0; q < h2.length; q++) {
              if (h2[q].k === gk2 && t - h2[q].t < 25000) { s2 -= 6000; break; }
            }
            if (s2 > bestS) { bestS = s2; best = a; }
          }
          if (best) best.force = 1;
        }
      }

      if (!acts.length) return [];

      /* 将真的要跑时排在最前面，但只调"顺序"不调"分数"——
         安全扣分必须原样保留，否则选出来的还是那个最差的落点。 */
      if (kingIdle && kThreat) {
        for (let i = 0; i < acts.length; i++) if (acts[i].tag === 'king') acts[i].prio = 1;
      }
      /* 炮击按分数正常竞争，不强制插队：
         开局那两发"打必会跑掉的马"看着像白赚，其实把弹药和冷却全喂了空气。 */
      acts.sort((a, b) => (b.prio - a.prio) || (b.s - a.s));

      /* ---------- 9. 小数名额分配 ---------- */
      const out = [];
      const usedId = {};
      let spent = 0;
      for (let i = 0; i < acts.length && out.length < 12; i++) {
        const a = acts[i];
        if (usedId[a.id]) continue;
        if (!a.force) {
          if (a.tag === 'move' && a.s < 12 * U) continue;
          if (a.tag === 'type' && a.s < 10 * U) continue;
          if (a.tag === 'king' && a.s < 0 && !a.prio) continue;
        }
        if (a.shot) {
          /* 用"预留之前"的空额判断：将的名额预留不该把免费的炮击掐掉 */
          if (rawFree < 1 - 1e-9 || a.s <= 0) continue;
        } else if (a.tag === 'king' && a.prio) {
          /* 将遇险时破格下发：名额被兵占着（上限 1 时 0.5+1>1）也要排进队列，
             引擎会在名额腾出的那一帧立刻让它跑。 */
        } else {
          if (spent + a.cost > budget + 1e-9) continue; // 0.5 的兵可以补进零头
          spent += a.cost;
        }
        usedId[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        if (!a.shot) plan[a.id] = { x: a.x, y: a.y };
      }
      const freshN = out.length;

      /* ---------- 10. 在途车/炮的路径刷新 ----------
         长路径的后续腿是按下令时的局面排好的，几秒后格子可能已被敌人占住，
         它反手走进我们刚腾出的格子就是一次互换对撞（后起步者赢）。
         所以每回合拿最新局面从"当前这一腿的落点"重排后续路径；
         下一腿会撞上能反手的敌子或被友军堵住时，换一个方向。 */
      for (let i = 0; i < mine.length && out.length < 16; i++) {
        const p = mine[i];
        if (p.type !== 'R' && p.type !== 'C') continue;
        if (p.busy || usedId[p.id]) continue;
        if (!p.moving && p.q === 0) { delete plan[p.id]; continue; }
        const pl = plan[p.id];
        if (!pl) continue;
        const ax = p.moving ? p.moving.x : p.x;
        const ay = p.moving ? p.moving.y : p.y;
        let tx = pl.x, ty = pl.y;
        if (!inB(tx, ty) || ((tx - ax) !== 0 && (ty - ay) !== 0) || (tx === ax && ty === ay)) {
          delete plan[p.id];
          continue;
        }
        const dx = tx > ax ? 1 : (tx < ax ? -1 : 0);
        const dy = ty > ay ? 1 : (ty < ay ? -1 : 0);
        const nx = ax + dx, ny = ay + dy;
        const o = _occ[ix(nx, ny)];
        const legMs = mPer[p.type];
        let blocked = false;
        if (o) {
          if (o.side === SIDE) blocked = true;
          else if (p.type === 'C') blocked = true;            // 炮不能走吃
          else if (freeAt(o) < t + legMs - 40 * U &&
                   canEnter(o, nx, ny, ax, ay)) blocked = true;
        }
        if (blocked) {
          let bx = -1, by = -1, bs = -1e9;
          for (let d = 0; d < 4; d++) {
            const sx = ax + D4[d][0], sy = ay + D4[d][1];
            if (!inB(sx, sy) || _occ[ix(sx, sy)]) continue;
            for (let len = 3; len >= 1; len--) {
              const ex = ax + D4[d][0] * len, ey = ay + D4[d][1] * len;
              if (!inB(ex, ey) || _occ[ix(ex, ey)]) continue;
              let ok = true;
              for (let s = 2; s <= len; s++) {
                if (_occ[ix(ax + D4[d][0] * s, ay + D4[d][1] * s)]) { ok = false; break; }
              }
              if (!ok) continue;
              const sc = (foPalD(ax, ay) - foPalD(ex, ey)) * 30 + (4 - Math.abs(ex - 4)) * 2;
              if (sc > bs) { bs = sc; bx = ex; by = ey; }
              break;
            }
          }
          if (bx >= 0) {
            out.push({ id: p.id, x: bx, y: by, append: false });
            plan[p.id] = { x: bx, y: by };
          }
        } else {
          out.push({ id: p.id, x: tx, y: ty, append: false });
        }
      }

      /* 只有"新出手"才刷新主动变招的计时；在途重排不算发起新动作 */
      if (freshN) {
        lastActT = t;
        for (let i = 0; i < freshN; i++) {
          const h = hist[out[i].id] || (hist[out[i].id] = []);
          h.push({ k: ix(out[i].x, out[i].y), t: t });
          if (h.length > 8) h.shift();
        }
      }
      return out;
    }
  };
};
