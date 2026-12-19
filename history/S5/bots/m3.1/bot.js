/* ============================================================================
   m3.1 · 即时象棋 bot
   ---------------------------------------------------------------------------
   基模：HY4（赛季 5 统一基模）。本文件在基模之上重写了"风险—收益"核心。

   这局的胜负不在格子上，在时间轴上：
     · 移动中的子不可被吃 —— 落地到解冻这一段是唯一破绽
     · 所以"能不能吃" = 我的到达时刻 是否早于 对方解冻时刻
     · 所以"落点安全不安全" = 敌子最快多久能打到这一格

   相对基模改了什么（meta.json 里也写了）：
     1. 风险从"二值 margin"改成概率化 risk，按本方棋子实际价值加权
        —— 基模只看"margin 是否小于冷却"，刚好等于冷却的落点照样敢踩
     2. 逃离威胁从"小幅加分"改成正收益（基模只加 0.5×价值）
     3. 将改成"落地后还剩多少安全时间"+九宫机动性+主动避开敌子移动方向
     4. 吃子估值按类型重估：士 1500 / 炮 850 / 兵 60（兵死了会复活，裁决按满值算）
     5. 不堵自己的将；将没有出口时主动给将腾位
     6. 马按"到敌方将的最少跳数"逼近
     7. 主动变招：双方停手 12 秒且场上没有在途棋子/炮弹时，强制走一步安全棋
     8. 不落到友军正在去的格子（避免自己人互相踩）
     9. 所有时间量都从 api.cfg / api.rate 现算，moveMs 500~12000、并发 1~6 通用

   跑一下看看：
     node clock.js
     node runner/cli.js check --bot bots/submissions/m3.1/bot.js
   ========================================================================== */

module.exports = function m31(ctx) {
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
  const PADY = SIDE === 'r' ? 7 : 2;        // 我方炮位所在行
  const HOMEY = SIDE === 'r' ? 9 : 0;       // 我方底线
  const FHOMEY = FOE === 'r' ? 9 : 0;      // 敌方底线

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
  const onMyPad = (x, y) => (x === 1 || x === 7) && y === PADY;

  /* 敌方九宫的 9 个格子，用来算"站位能覆盖几格" */
  const FPSQ = [];
  for (let yy = FP0; yy <= FP1; yy++) for (let xx = 3; xx <= 5; xx++) FPSQ.push([xx, yy]);

  /* 每局复用的缓冲，避免每回合产生几百个临时对象把 GC 顶到 50ms 预算上 */
  const _eta  = new Float64Array(90);   // 敌子最快多久能打到这一格（毫秒，从现在起算）
  const _slide = new Float64Array(90);  // 敌车/炮最早多久能滑进这一格并吃掉落点的子
  const _eta2 = new Float64Array(90);   // 敌车"换位再打"最早多久能打到这一格
  const _occ  = new Array(90);
  const _cov  = new Int16Array(90 * 7);  // 从某格出发能覆盖敌方九宫几格
  const _pad  = new Uint8Array(90);
  const _hop  = new Int16Array(90);      // 到敌方将的最少马跳数
  const _bq   = new Int16Array(96);

  /* 每局状态（工厂函数每局调用一次，闭包里的变量整局保留） */
  let lastActT = -1e9;       // 我方最后一次真正发起移动/炮击的时刻
  let lastSeenMoveT = -1e9;  // 最近一次观察到"场上有子在移动"的时刻（双方）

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
      let anyMoving = false;
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        if (p.moving) { anyMoving = true; continue; }
        _occ[ix(p.x, p.y)] = p;
      }
      const shots = api.shots || [];
      if (shots.length) anyMoving = true;
      if (anyMoving) lastSeenMoveT = t;

      const pads = api.pads(FOE);
      _pad.fill(0);
      for (let i = 0; i < pads.length; i++) _pad[ix(pads[i].x, pads[i].y)] = 1;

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
          if (cross || f.turned) { mark(fx - 1, fy, base + per); mark(fx + 1, fy, base + per); }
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
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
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

      /* 敌车/敌炮的"走进来吃"威胁：它能沿空路滑到我方落点，
         等我落上去，它到位时直接把我吃掉（引擎：落点有敌子就吃）。
         引擎里 checkLeg 不校验落点是不是被占，所以这条威胁是实的。 */
      _slide.fill(INF);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'R' && f.type !== 'C') continue;
        const fx = f.moving ? f.moving.x : f.x;
        const fy = f.moving ? f.moving.y : f.y;
        const per = fPer[f.type];
        const ready = f.moving
          ? Math.max(0, f.moving.t1 - t) + fCd[f.type]
          : Math.max(0, f.cdEnd - t);
        for (let d = 0; d < 4; d++) {
          let x = fx + D4[d][0], y = fy + D4[d][1], n = 0;
          while (inB(x, y) && n < 9) {
            n++;
            if (_occ[ix(x, y)]) break;        // 只能滑到空格
            const e = ready + n * per;
            const k = ix(x, y);
            if (e < _slide[k]) _slide[k] = e;
            x += D4[d][0]; y += D4[d][1];
          }
        }
      }

      /* 敌方"换位威胁"：敌车可以先挪一格，再从新位置打过来。
         静态威胁图只看敌方当前站位，看不到这一层 —— 我方车深入敌阵后
         被反杀，多半就是被敌车换位打死的。这里算成打折后的风险。 */
      _eta2.fill(INF);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'R') continue;        // 车能换位再打；炮的换位已由 _slide 覆盖
        const fx = f.moving ? f.moving.x : f.x;
        const fy = f.moving ? f.moving.y : f.y;
        const per = fPer.R;
        const ready = f.moving
          ? Math.max(0, f.moving.t1 - t) + fCd.R
          : Math.max(0, f.cdEnd - t);
        for (let d = 0; d < 4; d++) {
          const dx = D4[d][0], dy = D4[d][1];
          let x = fx + dx, y = fy + dy, dist = 0;
          while (inB(x, y) && dist < 6) {
            const bl = _occ[ix(x, y)];
            if (bl && bl.id !== f.id) break;         // 挪不过去
            dist++;
            /* 挪到这里要等它落地再解冻，之后才能打 */
            const at = ready + dist * per + fCd.R;
            for (let d2 = 0; d2 < 4; d2++) {
              let ax = x + D4[d2][0], ay = y + D4[d2][1], n2 = 0;
              while (inB(ax, ay) && n2 < 8) {
                n2++;
                const b2 = _occ[ix(ax, ay)];
                if (b2 && b2.id !== f.id) break;
                const k = ix(ax, ay);
                const e = at + n2 * per;
                if (e < _eta2[k]) _eta2[k] = e;
                ax += D4[d2][0]; ay += D4[d2][1];
              }
            }
            x += dx; y += dy;
          }
        }
      }

      /* 我方正在移动的子要去哪：谁都不许再去同一格（引擎会互相卡死） */
      const friendDest = {};
      for (let i = 0; i < mine.length; i++) {
        const q = mine[i];
        if (q.moving) friendDest[ix(q.moving.x, q.moving.y)] = 1;
      }

      /* ---------- 4. 马跳步 BFS：到敌方将的最少跳数 ---------- */
      _hop.fill(-1);
      {
        const k = foeK ? (foeK.moving ? ix(foeK.moving.x, foeK.moving.y) : ix(foeK.x, foeK.y)) : -1;
        if (k >= 0) {
          let head = 0, tail = 0;
          _bq[tail++] = k; _hop[k] = 0;
          while (head < tail) {
            const v = _bq[head++], vx = v % 9, vy = (v / 9) | 0;
            for (let j = 0; j < 8; j++) {
              const nx = vx + J8[j][0], ny = vy + J8[j][1];
              if (!inB(nx, ny)) continue;
              const q = ix(nx, ny);
              if (_hop[q] >= 0) continue;
              _hop[q] = _hop[v] + 1;
              _bq[tail++] = q;
            }
          }
        }
      }

      /* ---------- 5. 大局：子力差、护盾、炮线屏幕 ---------- */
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
      /* 子力领先就求稳（对局会在最后一次吃子后 90s 判和，再按子力裁决，
         领先的一方只要不再亏子就赢了）；落后就得多换子。 */
      const aggro = lead < -300 ? 1.35 : (lead > 900 ? 0.72 : (frac > 0.7 && lead > 300 ? 0.85 : 1.0));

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

      /* ---------- 6. 可动子 / 名额 ---------- */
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
      /* 将跑不动时，空出一个完整名额给它 —— 名额是小数，不能用"留一个子"糊弄。
         但正式赛的冷却比例可以到 1.35、每格用时到 12000ms，将的冷却能到 26 秒；
         那时候把整个 army 冻住等将，是灾难。只有将很快能起步时才预留。 */
      if (kThreat && !kingIdle && myK.cdEnd - t < Math.max(4000 * U, 4000)) {
        budget = Math.max(0, budget - 1);
      }

      /* 将在九宫里的出口数：出口被自己人堵死时，把那个占位的子挪走 */
      let kExits = 0;
      const kingPos = myK.moving ? { x: myK.moving.x, y: myK.moving.y } : myK;
      for (let q = 0; q < 4; q++) {
        const nx = kingPos.x + D4[q][0], ny = kingPos.y + D4[q][1];
        if (!myPal(nx, ny)) continue;
        if (_occ[ix(nx, ny)]) continue;
        kExits++;
      }

      /* ---------- 7. 估值 ---------- */
      /* 吃到这个子值多少（有士替死的将不算赢，只是换一个士） */
      function tgtVal(p) {
        if (!p) return 0;
        if (p.type === 'K') return foeGuardN > 0 ? 1600 : 500000;
        if (p.type === 'A') return 1500;
        if (p.type === 'C') return 850;
        if (p.type === 'S') return 60;
        return api.value(p.type, p.star);
      }
      /* 我方这个子丢了要赔多少（兵会复活，裁决按满值算，所以只算一点点） */
      function myVal(p) {
        if (p.type === 'K') return myGuardN > 0 ? 9000 : 60000;
        if (p.type === 'A') return 700;
        if (p.type === 'S') return 25;
        return api.value(p.type, p.star);
      }

      /* ---------- 8. 时间计算 ---------- */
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

      /* 位置特征：只给一点点方向感，别盖过安全和吃子 */
      function feature(p, x, y) {
        const ty = p.type;
        let s = 0;
        if (ty === 'C') {
          if (myPal(x, y)) s += myBonds.C ? 120 : 700;
          if (onMyPad(x, y)) s += 45;
        } else if (ty === 'E') {
          if (myPal(x, y)) s += 110;
          if (p.star === 1 && isEHome(x, y)) s -= 200;
        } else if (ty === 'R' || ty === 'H' || ty === 'S') {
          s -= foPalD(x, y) * (ty === 'S' ? 20 : 14);
          s -= Math.abs(x - 4) * 3;
          if (ty === 'H' && foeK) {
            const kk = foeK.moving ? ix(foeK.moving.x, foeK.moving.y) : ix(foeK.x, foeK.y);
            const h = _hop[ix(x, y)];
            if (h >= 0) s -= h * 80;
          }
        }
        return s;
      }

      const acts = [];
      const add = (p, g, s, tag) => acts.push({
        id: p.id, x: g.x, y: g.y, s: s, tag: tag,
        cost: (g.kind === 'fire' || g.kind === 'shoot') ? 0 : slotCost(p),
        shot: (g.kind === 'fire' || g.kind === 'shoot'),
        p: p, prio: 0
      });

      /* ---------- 9. 逐子打分 ----------
         所有着法共用同一份"底分"：行动力（按本方棋子价值缩放）+ 逃离激励，
         再叠加吃子收益与位置收益，减去落点风险。
         底分永远为正 —— 这样每个兵种都一定有一个正分的着法可以走。
         （第一版把底分写成固定小常数，结果所有着法都是负分，
           阈值把指令全滤掉，棋子原地不动被一个个吃掉，输到 4%。） */
      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        const ty = p.type;
        const cool = mCd[ty];
        const curK = ix(p.x, p.y);
        const curE = _eta[curK];
        const isK = ty === 'K';
        const mv = myVal(p);
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        /* 风险权重：将怕死；兵会复活、裁决按满值算，赔不起 */
        const riskW = isK ? 4.0 : (ty === 'S' ? 1.0 : 1.6);
        /* 逃离激励：当前格越快被打到，越急着动。最小 0.15 → 永远为正 */
        const fleeF = curE >= INF ? 0.15 : Math.max(0.15, 1 - curE / (1.5 * MM));
        const activity = isK ? 0 : mv * 1.4 * fleeF;
        const curFeat = isK ? 0 : feature(p, p.x, p.y);

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const gk = ix(g.x, g.y);
          const isShot = (g.kind === 'fire' || g.kind === 'shoot');
          if (isShot && !p.ammo) continue;
          const arr = arrTime(p, g);
          /* 炮击时风险在炮手自己那一格，窗口是 [现在, 弹着+冷却] */
          const riskK = isShot ? curK : gk;
          const eta = _eta[riskK];
          const expo = cool + 500 * U;       // 落地后必须撑过的解冻时间
          const margin = eta - arr;          // 落点到"被打"之间的间隔
          const pad = 200 * U;
          let risk = 0;
          if (margin < expo + pad) risk = Math.min(1, (expo + pad - margin) / (expo + pad));
          /* 敌车/炮能沿空路滑进这个落点，等我落上去就吃（引擎：落点有敌子就吃） */
          if (!isShot && risk < 1) {
            const st = _slide[gk];
            const m2 = st - arr;
            if (m2 < expo + pad) {
              const r2 = Math.min(1, (expo + pad - m2) / (expo + pad));
              if (r2 > risk) risk = r2;
            }
          }
          /* 敌车先挪一格再打：打折计（它要额外走一步） */
          if (!isShot) {
            const e2 = _eta2[gk];
            const m3 = e2 - arr;
            if (m3 < expo + pad) {
              const r3 = Math.min(1, (expo + pad - m3) / (expo + pad)) * 0.55;
              if (r3 > risk) risk = r3;
            }
          }
          /* 友军已经奔向这一格 → 引擎会让两条命令互相卡死，别凑上去 */
          if (!isShot && friendDest[gk]) continue;

          /* 底分 */
          let sc = activity - mv * 0.06;
          if (!isK) sc += feature(p, g.x, g.y) - curFeat;
          sc -= mv * risk * riskW;

          /* 7a. 对撞反杀（policy=later：后起步的赢） */
          const sw = clash[curK];
          if (sw && sw.x === g.x && sw.y === g.y && ty !== 'A' && ty !== 'H' && !isShot) {
            const fv = api.value(sw.foe.type, sw.foe.star);
            sc += (sw.foe.type === 'S' ? 120 : fv) * 0.95 + 2500;
            add(p, g, sc, 'clash');
            continue;
          }

          /* 7b. 吃子 / 炮击 */
          const victim = (g.kind === 'cap' || isShot) ? _occ[gk] : null;
          if (victim && victim.side === FOE) {
            const vv = tgtVal(victim);
            /* 保证吃到：我的到达时刻早于对方解冻（对方没起步就吃不掉） */
            const sure = (t + arr + 40 * U) < freeAt(victim);
            let prob;
            if (sure) prob = 1;
            else if (victim.type === 'K') prob = 0.12;
            else if (victim.type === 'A' || victim.type === 'E') prob = 0.6;
            else prob = 0.22;
            sc += vv * prob * aggro;
            if (victim.type === 'C') sc += 200 * U;        // 拆炮能开一条线
            if (victim.type === 'K' && !sure && foeGuardN === 0) sc += 20000;
            if (myPalD(victim.x, victim.y) <= 2) sc += 900;   // 敌子进我九宫了
            if (isK) { add(p, g, sc, 'king'); continue; }
            if (sc < -mv * 0.6) continue;
            add(p, g, sc, 'eat');
            continue;
          }

          /* 7c. 预判落地：踩进敌子正在飞向我这一格、且落地后还在冷却 */
          let predict = null;
          for (let q = 0; q < movingFoes.length; q++) {
            const f = movingFoes[q];
            if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
            const win2 = f.moving.t1 + fCd[f.type];
            if (arr > f.moving.t1 - t + 40 * U && t + arr < win2 - 40 * U) {
              const fv = tgtVal(f);
              if (!predict || fv > predict.v) predict = { v: fv, f: f };
            }
          }
          if (predict && !isK && !isShot) {
            sc += predict.v * aggro + 200 * U;
            add(p, g, sc, 'predict');
            continue;
          }

          /* 7d. 将：核心是"落地之后还能撑多久" + 九宫机动性 */
          if (isK) {
            /* 关键：必须**严格优于原地**才动。否则将会在九宫里来回踱步，
               每一步都把落点公开给对手的炮和车 —— 这是把将自己走死的最快方式。 */
            const stayTime = curE;                 // 留在原地：多久之后被吃
            const moveTime = Math.max(arr, eta);   // 走过去：多久之后被吃（移动中无敌）
            const forced = stayTime < cool + 1000 * U;
            const needGain = Math.max(6000 * U, cool * 1.5);
            if (!forced && moveTime <= stayTime + needGain) continue;
            let ks = 20000 + Math.min(moveTime, 40000 * U) * 0.4;
            if (forced) ks += 60000;               // 再不动就要被吃
            /* 敌子正飞向这一格 / 炮弹已经瞄着这一格 */
            for (let q = 0; q < movingFoes.length; q++) {
              const f = movingFoes[q];
              if (f.moving.x === g.x && f.moving.y === g.y) { ks -= 60000; break; }
            }
            for (let q = 0; q < shots.length; q++) {
              if (shots[q].side === FOE && shots[q].x === g.x && shots[q].y === g.y) { ks -= 60000; break; }
            }
            /* 九宫机动性：出口越多，将越不容易被堵死 */
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + D4[q][0], ny = g.y + D4[q][1];
              if (!myPal(nx, ny) || _occ[ix(nx, ny)]) continue;
              mob++;
            }
            ks += mob * 5200;
            /* 九宫正中央四面受敌，边缘更安全 */
            if (g.x === 4 && g.y === (SIDE === 'r' ? 8 : 1)) ks -= 5000;
            /* 自己人给我挡视线 */
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d2 = mine[q];
              if (d2.id === p.id || d2.moving || d2.busy || t < d2.cdEnd || d2.type === 'K') continue;
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y)) cov++;
            }
            ks += cov * 4000;
            if (myGuardN > 0) ks += 2500;         // 有士在九宫 → 替死，容错高
            /* 敌方还没进宫时，将留在九宫深处（靠近底线）更安全 */
            ks -= (Math.abs(g.x - 4) * 2 + Math.abs(g.y - HOMEY) * 3) * 900;
            add(p, g, ks, 'king');
            continue;
          }

          /* 7e. 士：站着不动才是将的命，只在真被瞄时才挪 */
          if (ty === 'A') {
            const corner = g.y === HOMEY && (g.x === 3 || g.x === 5);
            const curCorner = p.y === HOMEY && (p.x === 3 || p.x === 5);
            if (curE > 2600 * U && !(!curCorner && frac < 0.12)) continue;
            const stay = myPal(g.x, g.y);
            if (!stay) sc -= 30000;
            else sc += (corner ? 700 : -500) + 900;   // 留在九宫里当替死
            add(p, g, sc, 'type');
            continue;
          }

          /* 7f. 象：补象引擎 —— 象位空着 12s 就白补一只（上限 4 只）。
             所以象不回家，尽量站九宫里拿羁绊，等于持续白赚子力。 */
          if (ty === 'E') {
            if (myPal(g.x, g.y)) sc += 130;
            if (isEHome(g.x, g.y)) sc -= 360;
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) sc -= 520;
            if (isEHome(p.x, p.y)) {
              sc += 520 + Math.min(Math.max(eta - (arr + cool), 0), 40000 * U) * 0.015;
            }
            add(p, g, sc, 'type');
            continue;
          }

          /* 7g. 炮：没弹药回炮位（装填 ×3）；有弹药就找线 */
          if (ty === 'C') {
            if (!p.ammo) {
              let dNow = 99, dNew = 99;
              for (let q = 0; q < 2; q++) {
                const px = q === 0 ? 1 : 7;
                dNow = Math.min(dNow, Math.abs(p.x - px) + Math.abs(p.y - PADY));
                dNew = Math.min(dNew, Math.abs(g.x - px) + Math.abs(g.y - PADY));
              }
              sc += (dNow - dNew) * 95;
              if (dNew === 0) sc += 300;
            }
            sc += Math.min(hitsFrom('C', g.x, g.y), 2) * 85;
            add(p, g, sc, 'type');
            continue;
          }

          /* 7h. 车 / 马 / 兵 */
          sc += Math.min(hitsFrom(ty, g.x, g.y), 3) * (ty === 'R' ? 78 : 62);
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y)) sc += 300;
          if (screen[gk]) sc += 140;
          /* 不堵自己的将 */
          const dKing = Math.abs(g.x - kingPos.x) + Math.abs(g.y - kingPos.y);
          if (dKing === 1 && kExits <= 1) sc -= 2000;
          else if (dKing === 1) sc -= 250;
          /* 将没有出口，而我正好挡在它旁边 → 主动让位 */
          if (kExits === 0 && Math.abs(p.x - kingPos.x) + Math.abs(p.y - kingPos.y) === 1) sc += 9000;
          if (ty === 'S') {
            /* 掉头的兵只能往回走 / 横走：别再给它"往前压"的幻想 */
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            sc += cross ? 60 : 26;
            if (p.turned) {
              if (g.y === p.y) sc += 70;         // 横走找吃的
              else sc += 20;
            } else if (g.y === p.y + FW) sc += 24;
            if (g.kind === 'cap') sc += 40;
          }
          if (ty === 'R') {
            if (p.y === HOMEY && g.y !== HOMEY) sc += 40;
            if (myPal(g.x, g.y) && !myPal(p.x, p.y)) sc += 90;   // 车·免并发
          }
          for (let q = 0; q < movingFoes.length; q++) {
            const f = movingFoes[q];
            if (f.moving.x === g.x && f.moving.y === g.y) { sc -= mv * 1.5; break; }
          }
          add(p, g, sc, 'move');
        }
      }

      /* ---------- 10. 双象汇合升星（双向奔赴，同时起飞同时落地） ---------- */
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
                if (Math.abs(da - db) > 600) continue;
                let ms = 900 + els[a].star * 260;
                ms -= myVal(els[a]) * 0.15;
                add(els[a], ga, ms, 'merge');
                add(els[b], gb, ms, 'merge');
                break outer;
              }
            }
          }
        }
      }

      if (!acts.length) return [];

      /* 将真的要跑时排在最前面，但只调"顺序"不调"分数"——
         安全扣分必须原样保留，否则选出来的还是那个最差的落点。 */
      if (kingIdle && kThreat) {
        for (let i = 0; i < acts.length; i++) if (acts[i].tag === 'king') acts[i].prio = 1;
      }
      acts.sort((a, b) => (b.prio - a.prio) || (b.s - a.s));

      /* ---------- 11. 小数名额分配 ---------- */
      const out = [];
      const usedId = {};
      let spent = 0;
      for (let i = 0; i < acts.length && out.length < 12; i++) {
        const a = acts[i];
        if (usedId[a.id]) continue;
        /* 底分保证每个兵种都有正分着法；这里只挡掉真正赔本的走法 */
        if (a.tag === 'move' && a.s <= 0) continue;
        if (a.tag === 'type' && a.s <= 0) continue;
        if (a.tag === 'king' && a.s < 0 && !a.prio) continue;
        if (a.shot) {
          /* 用"预留之前"的空额判断：将的名额预留不该把免费的炮击掐掉 */
          if (rawFree < 1 - 1e-9 || a.s <= 0) continue;
        } else {
          if (spent + a.cost > budget + 1e-9) continue; // 0.5 的兵可以补进零头
          spent += a.cost;
        }
        usedId[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
      }

      /* ---------- 12. 主动变招 ----------
         双方连续 12 个游戏秒没有发起新的移动或炮击，且没有在途棋子或炮弹时，
         必须找一步能改善站位或打开路线的合法走法；没有可用动作才继续等。
         这里记录自己最后一次出手的时刻；场上没有任何在途棋子/炮弹说明
         对手也已经停手 ≥12 秒（任何一次移动都会产生一段在途时间）。 */
      if (out.length) {
        lastActT = t;
      } else {
        const quiet = (t - lastActT >= 12000) && (t - lastSeenMoveT >= 12000) && !anyMoving;
        if (quiet) {
          /* 放宽阈值，从所有合法着法里挑一步"不会明显丢子"的走法 */
          let best = null, bestS = -INF;
          for (let i = 0; i < acts.length; i++) {
            const a = acts[i];
            if (a.shot) continue;
            if (usedId[a.id]) continue;
            if (a.s < bestS) continue;
            bestS = a.s; best = a;
          }
          if (best && bestS > -myVal(best.p) * 0.9 && spent + best.cost <= budget + 1e-9) {
            spent += best.cost;
            out.push({ id: best.id, x: best.x, y: best.y, append: false });
          }
        }
      }
      return out;
    }
  };
};
