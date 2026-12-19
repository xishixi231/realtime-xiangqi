/* ============================================================================
   这是你的程序。程序部分只改这一个文件；作品说明填写在同目录的 meta.json。
   这是赛季 5 统一基模（HY4），可以直接在本文件上改。

   跑一下看看：
     node clock.js
    node runner/cli.js check --bot bots/submissions/小米2.6/bot.js

   想看它和别人打：
     node runner/cli.js spar --bot bots/submissions/小米2.6/bot.js --games 6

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

  /* 主动变招状态：记录"发起移动/炮击"的上升沿时刻，停手 12 秒就要找安全变招 */
  let lastActT = -1e9;
  const wasMoving = {};
  const lastOrd = {};        // id -> {x,y,fx,fy,t} 最近一次下令（防来回走）
  const varHist = [];        // 变招历史（最近 8 次）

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
      function canHit(ty, gx, gy, tx, ty2) {
        const dx = tx - gx, dy = ty2 - gy;
        if (!dx && !dy) return false;
        const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
        if (ty === 'R') return (!dx || !dy) && lineBlock(gx, gy, tx, ty2) === 0;
        if (ty === 'C') return (!dx || !dy) && lineBlock(gx, gy, tx, ty2) === (fb.C ? 0 : 1);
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
        let n = 0;
        for (let q = 0; q < FPSQ.length; q++) {
          if (canHit(ty, gx, gy, FPSQ[q][0], FPSQ[q][1])) n++;
        }
        _cov[hk] = n;
        return n;
      }
      _cov.fill(-1);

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

      /* 主动变招的活动检测：捕捉"发起移动/开炮"的上升沿 */
      let motion = (api.shots && api.shots.length > 0) ? 1 : 0;
      const nowMoving = {};
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        if (p.moving || p.busy) { motion = 1; nowMoving[p.id] = 1; }
      }
      for (const id in nowMoving) {
        if (!wasMoving[id]) { lastActT = t; break; }
      }
      for (const id in wasMoving) delete wasMoving[id];
      for (const id in nowMoving) wasMoving[id] = 1;

      /* ---------- 3.5 敌方并发负荷：饱和时它们的静止子无法起步 ---------- */
      let foeUsed = 0, foeFreeAt = INF;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) continue;
        if (f.type === 'R' && fb.R && foPal(f.x, f.y)) continue;   // 车·免并发
        foeUsed += (f.type === 'S' ? 0.5 : 1);
        if (f.moving.t1 < foeFreeAt) foeFreeAt = f.moving.t1;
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
      const behind = lead < -300;          // 子力落后 → 必须主动搅局

      let intruder = null, intrD = 99, invD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = f.moving ? myPalD(f.moving.x, f.moving.y) : myPalD(f.x, f.y);
        if (d < intrD) { intrD = d; intruder = f; }
        /* 入侵警报只看快子（车/炮/马）：兵线慢，误触发全员回防会放弃进攻 */
        if ((f.type === 'R' || f.type === 'C' || f.type === 'H') && d < invD) invD = d;
      }
      /* 快子贴到九宫门口 = 入侵警报：回防（车入宫是最高频死法） */
      const pullHome = protect || (invD <= 1 && frac > 0.12);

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
      let used = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving) {
          const free = p.type === 'R' && myBonds.R && myPal(p.x, p.y);
          if (!free) used += (p.type === 'S' ? 0.5 : 1);
        } else if (!p.busy && !p.q && t >= p.cdEnd) {
          idle.push(p);
        }
      }
      const slotCost = p => {
        if (p.type === 'R' && myBonds.R && myPal(p.x, p.y)) return 0;
        return p.type === 'S' ? 0.5 : 1;
      };
      const rawFree = Math.max(0, MAX - used);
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
        let fa = p.cdEnd > t ? p.cdEnd : t;
        /* 饱和利用：敌方名额被占满时，静止子根本起步不了 —— 冷却结束也走不掉 */
        const c = p.type === 'S' ? 0.5 : 1;
        if (foeUsed + c > MAX + 1e-9 && foeFreeAt > fa) fa = foeFreeAt;
        /* 完全被堵死的子（0 个合法目标）同样走不掉 */
        if (fa < INF) {
          const ls = api.legal(p.id);
          if (!ls || !ls.length) fa = INF;
        }
        return fa;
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
      const add = (p, g, s, tag, prio) => acts.push({
        id: p.id, x: g.x, y: g.y, s: s, tag: tag,
        cost: (g.kind === 'fire' || g.kind === 'shoot') ? 0 : slotCost(p),
        shot: (g.kind === 'fire' || g.kind === 'shoot'),
        p: p, prio: prio || 0
      });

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
            if (intruder && victim.id === intruder.id) sc += intrD <= 1 ? 1600 : 800;
            /* 交换过滤：我落地后冷却期会被反吃时，亏本交换直接不做 */
            if (margin < expo && victim.type !== 'K') {
              const rk = 1 - Math.max(0, margin) / expo;
              const tradeLoss = base - ev;            // 反吃后净亏的子力
              sc -= base * rk * 1.2;
              if (tradeLoss > 150 * U) sc -= tradeLoss * rk * 1.1;
              /* 只有"大概率被反吃且明显亏本"才放弃；近安全窗口的吃子照做 */
              if (tradeLoss > 320 * U && rk > (behind ? 0.55 : 0.4) && !shield) continue;
            }
            /* 落后抢分：确定吃子是翻盘唯一手段，额外加码 */
            if (behind && sure && victim.type !== 'S' && victim.type !== 'K') sc *= 1.18;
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
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y)) cov++;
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
            if (curE > 2600 * U && !(!curCorner && frac < 0.12)) continue;
            const stay = myPal(g.x, g.y);
            let as = stay ? (corner ? 600 : -400) : -30000;
            if (curE < 2600 * U) as += 2600;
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
            if (curE < 2600 * U) es += 900;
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
            cs += Math.min(hitsFrom('C', g.x, g.y), 2) * 85;
            if (margin < expo) cs -= base * 0.7;
            /* 炮也要逃命：冷却期被打就是白丢 450 子力 */
            const cFlee = curE < 4200 * U;
            if (cFlee) cs += base * 0.55 * (1 - curE / (4200 * U));
            add(p, g, cs, 'type');
            continue;
          }

          /* 7h. 车 / 马 / 兵 */
          let ps = -6 * U;
          if (margin < expo) ps -= base * (1 - Math.max(0, margin) / expo) * 1.7;
          else ps += 26 * U;
          const fleeing = curE < 4200 * U;
          if (fleeing) ps += base * 0.5 * (1 - curE / (4200 * U));
          if (!fleeing && ps < -20 * U && margin < expo) continue;
          ps += Math.min(hitsFrom(ty, g.x, g.y), 3) * (ty === 'R' ? 78 : 62);
          /* 猎王：对方没有士替死时，贴上去打将的价值暴涨 */
          const huntW = foeGuardN === 0 ? 78 : 38;
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y)) ps += foeGuardN === 0 ? 1500 : 300;
          if (pullHome) ps += 30 + (myPalD(p.x, p.y) - myPalD(g.x, g.y)) * (protect ? 120 : 70);
          else ps += (foPalD(p.x, p.y) - foPalD(g.x, g.y)) * (behind ? 52 : huntW);
          /* 防来回走：刚下令去过的格的来源格，回头走要扣分 */
          {
            const lo = lastOrd[p.id];
            if (lo && lo.t > t - 30000 && g.x === lo.fx && g.y === lo.fy) ps -= 45 * U;
          }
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
          /* 紧急躲避：本格在冷却窗口内会被吃、且落点明显更安全 → 加分抢名额 */
          if (curE < cool && margin > curE + 200 * U) ps += base * 0.65;
          add(p, g, ps, 'move');
        }
      }

      /* ---------- 8. 双象汇合升星（双向奔赴，同时起飞同时落地） ---------- */
      const els = [];
      for (let i = 0; i < idle.length; i++) if (idle[i].type === 'E' && idle[i].star < 3) els.push(idle[i]);
      /* 合并必须两只同时起飞：要 2 个整名额，而且必须成对出令（拆开就没用） */
      if (els.length >= 2 && budget >= 2 - 1e-9) {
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
                if (ms <= 0) continue;
                const actA = {
                  id: els[a].id, x: ga.x, y: ga.y, s: ms, tag: 'merge',
                  cost: slotCost(els[a]), shot: false, p: els[a], prio: 0, pair: null
                };
                const actB = {
                  id: els[b].id, x: gb.x, y: gb.y, s: ms, tag: 'merge',
                  cost: slotCost(els[b]), shot: false, p: els[b], prio: 0, pair: null
                };
                actA.pair = actB; actB.pair = actA;
                acts.push(actA, actB);
                break outer;
              }
            }
          }
        }
      }

      /* 注意：即使 acts 为空也要落到"主动变招"——
         7d 可能跳过未受威胁的将，但变招仍可能需要它挪一步。 */

      /* 将真的要跑时排在最前面，但只调"顺序"不调"分数"——
         安全扣分必须原样保留，否则选出来的还是那个最差的落点。 */
      if (kingIdle && kThreat) {
        for (let i = 0; i < acts.length; i++) if (acts[i].tag === 'king') acts[i].prio = 2;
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
        if (a.s <= 0 && !a.prio) continue;              // 负分动作一律不出
        if (a.tag === 'move' && a.s < 5) continue;
        if (a.tag === 'type' && a.s < 4) continue;
        if (a.tag === 'king' && a.s < 0 && !a.prio) continue;
        if (a.tag === 'merge') {
          /* 合并是原子操作：两只都出令才有升星，拆开就白跑 */
          const b = a.pair;
          if (!b || usedId[b.id]) continue;
          const c = a.cost + b.cost;
          if (spent + c > budget + 1e-9) continue;
          spent += c;
          usedId[a.id] = usedId[b.id] = 1;
          out.push({ id: a.id, x: a.x, y: a.y, append: false, fx: a.p.x, fy: a.p.y });
          out.push({ id: b.id, x: b.x, y: b.y, append: false, fx: b.p.x, fy: b.p.y });
          continue;
        }
        if (a.shot) {
          /* 用"预留之前"的空额判断：将的名额预留不该把免费的炮击掐掉 */
          if (rawFree < 1 - 1e-9 || a.s <= 0) continue;
        } else {
          if (spent + a.cost > budget + 1e-9) continue; // 0.5 的兵可以补进零头
          spent += a.cost;
        }
        usedId[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false, _shot: a.shot ? 1 : 0, fx: a.p.x, fy: a.p.y });
      }

      /* ---------- 10. 主动变招（规则 v2.1 参赛要求） ----------
         双方连续 12 秒没有发起新的移动/炮击、且场上无在途棋子或炮弹时，
         找一个能改善站位/打开路线的安全走法出招。单纯来回走不算。 */
      if (!out.length && (t - lastActT >= (behind ? 7000 : 12000)) && !motion) {
        let best = null, bestS = 0;
        for (let i = 0; i < idle.length; i++) {
          const p = idle[i];
          if (p.type === 'A') continue;                      // 士别乱动（替死羁绊）
          const ls = api.legal(p.id);
          for (let j = 0; j < ls.length; j++) {
            const g = ls[j];
            if (g.kind !== 'move' && g.kind !== 'cap') continue;
            const arr = arrTime(p, g);
            const gk = ix(g.x, g.y);
            const margin = _eta[gk] - arr;
            const expo = mCd[p.type] + 500 * U;
            if (margin < expo * 1.3) continue;               // 必须明显安全
            if (p.type === 'K' && _eta[gk] < kReact) continue;
            /* 防来回走：不走回最近变招去过的格、不走回刚离开的格 */
            let dup = false;
            for (let h = 0; h < varHist.length; h++) {
              const hv = varHist[h];
              if (hv.id === p.id && ((hv.x === g.x && hv.y === g.y) ||
                  (hv.fx === g.x && hv.fy === g.y))) { dup = true; break; }
            }
            if (dup) continue;
            let s = 10;
            s += (foPalD(p.x, p.y) - foPalD(g.x, g.y)) * 12;    // 压向敌宫
            if (p.type === 'S') {
              if (p.turned) s += (g.y === p.y) ? 14 : 6;        // 掉头兵横走找机会
              else s += (g.y === p.y + FW ? 22 : 8);
              if (g.kind === 'cap') s += 30;
            }
            if (p.type === 'C') {
              if (!p.ammo) {
                let dNow = 99, dNew = 99;
                for (let q = 0; q < myPads.length; q++) {
                  dNow = Math.min(dNow, Math.abs(p.x - myPads[q].x) + Math.abs(p.y - myPads[q].y));
                  dNew = Math.min(dNew, Math.abs(g.x - myPads[q].x) + Math.abs(g.y - myPads[q].y));
                }
                s += (dNow - dNew) * 20 + (dNew === 0 ? 40 : 0);
              } else {
                s += Math.min(hitsFrom('C', g.x, g.y), 2) * 18;
              }
            }
            if (p.type === 'E') s += myPal(g.x, g.y) ? 26 : -8;
            s += Math.min(hitsFrom(p.type, g.x, g.y), 2) * 10;
            if (g.kind === 'cap') {
              const vc = _occ[gk];
              if (vc && api.value(p.type, p.star) < api.value(vc.type, vc.star)) s += 100;
              else s += 20;
            }
            if (s > bestS) { bestS = s; best = { p: p, g: g, s: s }; }
          }
        }
        if (best && bestS > 8) {
          out.push({ id: best.p.id, x: best.g.x, y: best.g.y, append: false, _shot: 0, fx: best.p.x, fy: best.p.y });
          varHist.push({ id: best.p.id, x: best.g.x, y: best.g.y, fx: best.p.x, fy: best.p.y });
          if (varHist.length > 8) varHist.shift();
        }
      }

      /* 记录下令（防来回走 & 主动变招计时） */
      if (out.length) {
        lastActT = t;
        for (let i = 0; i < out.length; i++) {
          const o = out[i];
          lastOrd[o.id] = { x: o.x, y: o.y, fx: o.fx, fy: o.fy, t: t };
        }
        /* 引擎按数组顺序执行：炮击要放在移动之前，
           否则同批的移动先占满名额，炮击会被排队拖延 */
        out.sort((a, b) => (b._shot || 0) - (a._shot || 0));
      }
      return out;
    }
  };
};
