/* ============================================================================
   千问4max — 时间域调度 + 子力经营

   起点是赛季 5 统一基模 HY4。实测基模对公开陪练只有 15% 得分率，
   逐帧复盘发现三个具体死因，本文件针对它们重写：

   1) 瘫痪：基模要求"落点后整个冷却期都绝对安全"才肯走，参数一慢
      （moveMs 7000+）就没有任何格子达标，14 个闲子连续 70 秒零指令，
      最后被 90s 无吃子判和、按子力裁决输掉。
      → 改成连续风险函数 + 与"留在原地"比较，永远保留可出招的落点。
   2) 送子：车炮被"覆盖敌九宫格数"这项分数拖进对方底线白给。
      → 位置分 capped，风险按子力实值扣，炮只在有 concrete 目标时才前压。
   3) 不会收尾：打掉对方双士、将已裸奔，却没有补刀意识；落后时也不挣扎。
      → 显式子力差驱动：落后降低风险厌恶、优先找吃子；敌将无士时全网追杀。

   另外修掉基模两处硬 bug：炮击名额没扣同回合已下的移动令；
   双象汇合只要 1.5 名额（实际要 2.0），导致半边合并白跑。
   并实现规则的「主动变招」：停手 12 秒且无在途子/弹时强制找安全变招。

   物理参数全部从 api.cfg / api.rate 现算，绝对阈值随 moveMs 缩放。
   ========================================================================== */

module.exports = function (ctx) {
  'use strict';

  const SIDE = (ctx && ctx.side === 'b') ? 'b' : 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const MP0 = SIDE === 'r' ? 7 : 0, MP1 = SIDE === 'r' ? 9 : 2;
  const FP0 = FOE === 'r' ? 7 : 0, FP1 = FOE === 'r' ? 9 : 2;
  const FW = SIDE === 'r' ? -1 : 1;
  const FFW = FOE === 'r' ? -1 : 1;
  const INF = 1e9;
  const TY = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const TI = { R: 0, H: 1, C: 2, E: 3, A: 4, K: 5, S: 6 };
  const D4 = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const J8 = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const G4 = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const ESPD = [0.70, 0.70, 0.58, 0.42];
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
  const clamp01 = v => v < 0 ? 0 : (v > 1 ? 1 : v);

  const FPSQ = [];
  for (let yy = FP0; yy <= FP1; yy++) for (let xx = 3; xx <= 5; xx++) FPSQ.push([xx, yy]);

  const _eta = new Float64Array(90);
  const _occ = new Array(90);
  const _cov = new Int16Array(90 * 7);
  const _pad = new Uint8Array(90);
  const _screen = new Uint8Array(90);

  /* 跨回合记忆：停手检测 + 避免单纯来回走 */
  const moveSeen = Object.create(null);
  const shotSeen = Object.create(null);
  const cameFrom = Object.create(null);
  let lastAct = 0;

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM = cfg.moveMs;
      const CDR = cfg.cdRatio;
      const MAX = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;
      const RLD = cfg.reloadMs || 3000;
      const U = MM / 5000;

      const all = api.pieces;
      const mine = api.mine();
      const foes = api.foes();
      const shots = api.shots || [];
      let myK = null, foeK = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foeK || foes[i];
      if (!myK) return [];

      /* ---------- 停手检测（主动变招） ---------- */
      let anyMoving = false;
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        const key = p.moving ? p.moving.t1 : -1;
        if (moveSeen[p.id] !== key) {
          moveSeen[p.id] = key;
          if (p.moving) { lastAct = t; cameFrom[p.id] = ix(p.x, p.y); }
        }
        if (p.moving) anyMoving = true;
      }
      for (let i = 0; i < shots.length; i++) {
        const s = shots[i];
        const key = s.side + ':' + s.x + ':' + s.y + ':' + s.t1;
        if (!shotSeen[key]) { shotSeen[key] = 1; lastAct = t; }
      }
      const quiet = t - lastAct;
      const stalled = quiet >= 12000 && !anyMoving && shots.length === 0;

      /* ---------- 双方实际倍率 ---------- */
      const mPer = {}, mCd = {};
      for (let i = 0; i < TY.length; i++) {
        const r = api.rate(TY[i]);
        mPer[TY[i]] = MM * r.spd;
        mCd[TY[i]] = MM * CDR * r.cd;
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
        fCd[TY[i]] = MM * CDR * b.cd;
      }
      if (fb.H) {
        let a = fPer.R; fPer.R = fPer.H; fPer.H = a;
        a = fCd.R; fCd.R = fCd.H; fCd.H = a;
      }
      if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.EStar || 1))];

      /* ---------- 占用表 ---------- */
      _occ.fill(null);
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        if (!p.moving) _occ[ix(p.x, p.y)] = p;
      }
      const foePads = api.pads(FOE);
      _pad.fill(0);
      for (let i = 0; i < foePads.length; i++) _pad[ix(foePads[i].x, foePads[i].y)] = 1;
      const myPads = api.pads(SIDE);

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
      /* 我方棋子从 (gx,gy) 能否打到 (tx,ty) */
      function canHit(ty, gx, gy, tx, ty2, turned) {
        const dx = tx - gx, dy = ty2 - gy;
        if (!dx && !dy) return false;
        const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
        if (ty === 'R') return (!dx || !dy) && lineBlock(gx, gy, tx, ty2) === 0;
        if (ty === 'C') return (!dx || !dy) && lineBlock(gx, gy, tx, ty2) === 1;
        if (ty === 'H') {
          if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
          const lx = gx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
          return inB(lx, ly) && !_occ[ix(lx, ly)];
        }
        if (ty === 'S') {
          const d = turned ? -FW : FW;
          if (dx === 0 && dy === d) return true;
          const cross = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return (cross || turned) && dy === 0 && ax === 1;
        }
        if (ty === 'E') {
          if (ax !== ay) return false;
          const n = ax;
          if (n < 2 || n > 4) return false;
          for (let q = 1; q < n; q++) {
            const mx = gx + (dx > 0 ? q : -q), my = gy + (dy > 0 ? q : -q);
            if (!inB(mx, my) || _occ[ix(mx, my)]) return false;
          }
          return true;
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

      /* ---------- 敌方威胁图 eta[k] ---------- */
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
              /* 二段：车能拐角。我方长冷却（将/象）里它足够走两段再吃，
                 只算一条射线会把"隔一个拐角"的格子误判成安全。 */
              const b2 = base + n * per + fCd.R;
              for (let e = 0; e < 4; e++) {
                if (e === (d ^ 1)) continue;
                let x2 = x + D4[e][0], y2 = y + D4[e][1], n2 = 0;
                while (inB(x2, y2) && n2 < 10) {
                  n2++; mark(x2, y2, b2 + n2 * per);
                  if (_occ[ix(x2, y2)]) break;
                  x2 += D4[e][0]; y2 += D4[e][1];
                }
              }
              x += D4[d][0]; y += D4[d][1];
            }
          }
        } else if (ty === 'C') {
          const need = fb.C ? 0 : 1;
          const rw = f.ammo ? 0 : RLD * (_pad[ix(fx, fy)] ? 0.34 : 1);
          for (let d = 0; d < 4; d++) {
            let x = fx + D4[d][0], y = fy + D4[d][1], n = 0, cnt = 0;
            while (inB(x, y) && n < 10) {
              n++;
              /* 炮不只是开炮：它也能空走到一格，吃掉随后落在那里的我子 */
              if (cnt === 0) mark(x, y, base + n * per);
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
            /* 马冷却只有 0.45×，长窗口里能连跳两次 */
            const b2 = base + 2 * per + fCd.H;
            for (let k = 0; k < 8; k++) {
              const mx = nx + J8[k][0], my = ny + J8[k][1];
              if (!inB(mx, my)) continue;
              const bx = Math.abs(J8[k][0]), by = Math.abs(J8[k][1]);
              const qx = nx + (bx === 2 ? (J8[k][0] > 0 ? 1 : -1) : 0);
              const qy = ny + (by === 2 ? (J8[k][1] > 0 ? 1 : -1) : 0);
              if (!inB(qx, qy) || _occ[ix(qx, qy)]) continue;
              mark(mx, my, b2 + 2 * per);
            }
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
        mark(sh.x, sh.y, e);
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) {
          movingFoes.push(f);
          const land = Math.max(0, f.moving.t1 - t);
          mark(f.moving.x, f.moving.y, land);
          spread(f, f.moving.x, f.moving.y, land + fCd[f.type]);
        } else {
          let base = Math.max(0, f.cdEnd - t);
          if (f.busy) base = Math.max(base, foeShotLeft + fCd[f.type]);
          spread(f, f.x, f.y, base);
        }
      }

      /* ---------- 子力 / 大局 ---------- */
      /* 裁决里复活倒计时中的兵按满值计，双方兵恒等 → 决策只看非兵子力 */
      let myMat = 0, foeMat = 0, myGuardN = 0, foeGuardN = 0, foeAliveA = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type !== 'S' && p.type !== 'K') myMat += api.value(p.type, p.star);
        if (p.type === 'A' && !p.moving && myPal(p.x, p.y)) myGuardN++;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'S' && f.type !== 'K') foeMat += api.value(f.type, f.star);
        if (f.type === 'A') { foeAliveA++; if (!f.moving && foPal(f.x, f.y)) foeGuardN++; }
      }
      const lead = myMat - foeMat;
      const frac = t / (cfg.maxMs || 600000);
      const behind = lead < -120;
      const ahead = lead > 120;
      /* 敌将还能不能替死： bonds.A 需要士静止在九宫 */
      const foeShield = foeGuardN > 0 && foeAliveA > 0;
      const myShield = myGuardN > 0;
      /* 落后时更要保住子力（再送就真没了），只是更积极地找"稳吃"和杀将；
         领先且临近终局才收紧风险。裁判同帧下令 → 同时起步的相邻互换判同归于尽，
         所以"吃一个能跑的子系统"必须按两败俱伤折算期望。 */
      const hungry = behind || stalled;
      const turtle = ahead && frac > 0.62 && !hungry;
      const riskMul = turtle ? 1.15 : 1.0;
      /* 敌将没士替死 → 全网追杀，这时候靠近九宫比保子更重要 */
      const hunt = !foeShield;

      let intruder = null, intrD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = myPalD(f.x, f.y);
        if (d < intrD) { intrD = d; intruder = f; }
      }

      /* 敌方炮瞄着我将 → 这条线上的格子塞子能废掉它 */
      _screen.fill(0);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'C' || !f.ammo || f.moving) continue;
        if (f.y !== myK.y && f.x !== myK.x) continue;
        if (lineBlock(f.x, f.y, myK.x, myK.y) > 1) continue;
        const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
        const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
        let x = f.x + dx, y = f.y + dy, g = 0;
        while ((x !== myK.x || y !== myK.y) && g++ < 10) {
          if (inB(x, y)) _screen[ix(x, y)] = 1;
          x += dx; y += dy;
        }
      }

      /* 钉住：敌车/炮与我将同线，中间只隔我子。那个子一走开，将就直接暴露。
         威胁图按"当前占位"算，看不到这一步自己让开的线。 */
      const pinned = Object.create(null);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || f.busy) continue;
        const isR = f.type === 'R';
        const isC = f.type === 'C' && f.ammo && !fb.C;
        if (!isR && !isC) continue;
        if (f.x !== myK.x && f.y !== myK.y) continue;
        const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
        const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
        let x = f.x + dx, y = f.y + dy, g = 0;
        const blk = [];
        while ((x !== myK.x || y !== myK.y) && g++ < 10) {
          const o = _occ[ix(x, y)];
          if (o) blk.push(o);
          x += dx; y += dy;
        }
        const need = isR ? 1 : 2;
        if (blk.length !== need) continue;
        for (let q = 0; q < blk.length; q++) {
          if (blk[q].side === SIDE && blk[q].type !== 'K') pinned[blk[q].id] = f;
        }
      }

      /* ---------- 可动子 / 名额 ---------- */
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
      const kReact = mCd.K * 1.1 + mPer.K * 1.5;
      const kingIdle = !myK.moving && !myK.busy && !myK.q && t >= myK.cdEnd;
      const kThreat = !myK.moving && _eta[kSq] < kReact;
      if (kThreat && !kingIdle) budget = Math.max(0, budget - 1);

      /* ---------- 时间 ---------- */
      function arrTime(p, g) {
        const ty = p.type;
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (ty === 'C' && (g.kind === 'fire' || g.kind === 'shoot')) return (dx + dy) * mPer.C / SHOT;
        if (ty === 'R' || ty === 'C') return (dx + dy) * mPer[ty];
        if (ty === 'H') return 2 * mPer.H;
        if (ty === 'E') return (p.star + 1) * mPer.E;
        return mPer[ty];
      }
      function freeAt(f) {
        if (f.moving) return f.moving.t1 + fCd[f.type];
        let x = Math.max(t, f.cdEnd);
        if (f.busy) x = Math.max(x, t + foeShotLeft + fCd[f.type]);
        return x;
      }
      /* 连续风险：落点后冷却期内被吃的概率权重。
         对手可以"等我们落地再出手"，所以 eta 早于落地并不等于安全 ——
         只要它能在我们冷却结束前赶到这一格，就是破绽。 */
      function riskOf(margin, cool) {
        if (margin >= cool * 1.2) return 0;
        const m = margin < 0 ? 0 : margin;
        return 0.8 * (1 - m / (cool * 1.2));
      }

      /* 对撞反杀：敌子正朝我这一格做相邻互换，我后起步（later）稳赢 */
      const clash = Object.create(null);
      if (cfg.policy !== 'both') {
        for (let i = 0; i < movingFoes.length; i++) {
          const f = movingFoes[i];
          const tx = f.moving.x, ty = f.moving.y;
          const v = _occ[ix(tx, ty)];
          if (!v || v.side !== SIDE || v.type === 'K') continue;
          if (Math.abs(tx - f.x) + Math.abs(ty - f.y) !== 1) continue;
          clash[ix(tx, ty)] = { x: f.x, y: f.y, foe: f };
        }
      }

      const acts = [];
      function add(p, g, s, tag) {
        const shot = (g.kind === 'fire' || g.kind === 'shoot');
        const pf = pinned[p.id];
        if (pf && !shot && p.type !== 'K') {
          /* 落点仍在这条线上且更靠近将 → 还能继续挡；否则走开就是把将送出去 */
          const sameLine = pf.x === myK.x ? (g.x === myK.x) : (g.y === myK.y);
          const dir = pf.x === myK.x ? (g.y - myK.y) * (pf.y - myK.y) : (g.x - myK.x) * (pf.x - myK.x);
          const nearer = Math.abs(g.x - myK.x) + Math.abs(g.y - myK.y) <
                         Math.abs(pf.x - myK.x) + Math.abs(pf.y - myK.y);
          const killsAttacker = (g.x === pf.x && g.y === pf.y);
          if (!(sameLine && dir > 0 && nearer) && !killsAttacker) s -= 90000;
        }
        acts.push({
          id: p.id, x: g.x, y: g.y, s: s, tag: tag, p: p,
          cost: shot ? 0 : slotCost(p), shot: shot, prio: 0
        });
      }

      /* ---------- 逐子打分 ---------- */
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
        /* 移动中不可被吃 → "安全地动起来"本身就是收益；
           同时和"留在原地挨打"比较， threatened 的子即使落点不完美也该逃 */
        const curRisk = base * 0.85 * clamp01(1 - curE / (cool * 1.25));

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const gk = ix(g.x, g.y);
          const isShot = (g.kind === 'fire' || g.kind === 'shoot');
          if (isShot && !p.ammo) continue;
          const arr = arrTime(p, g);
          const land = t + arr;
          const riskK = isShot ? curK : gk;
          /* 开炮的炮留在原地不动，破绽窗口从现在就开始算 */
          const margin = isShot ? _eta[curK] : _eta[riskK] - arr;
          const risk = riskOf(margin, cool) * base * riskMul;
          const safety = curRisk - risk;
          const immune = (!isShot && margin >= cool * 1.2) ? 26 * U : 0;
          /* 单纯来回走不算有效变招 */
          const reverse = (!isShot && cameFrom[p.id] === gk) ? 30 * U : 0;

          /* --- 对撞反杀 --- */
          const sw = clash[curK];
          if (sw && sw.x === g.x && sw.y === g.y && ty !== 'A' && ty !== 'H' && ty !== 'K') {
            const fv = api.value(sw.foe.type, sw.foe.star);
            let cs = (sw.foe.type === 'S' ? 130 : fv) * 0.95 + 300 * U + safety * 0.3;
            if (fv >= 300) cs += fv * 0.3;
            add(p, g, cs, 'clash');
            continue;
          }

          /* --- 吃子 / 炮击 --- */
          const victim = (g.kind === 'cap' || isShot) ? _occ[gk] : null;
          if (victim && victim.side === FOE) {
            const vv = api.value(victim.type, victim.star);
            const vLegal = api.legal(victim.id);
            const stuck = vLegal.length === 0;
            const sure = stuck || land < freeAt(victim) - 30 * U;
            const shield = victim.type === 'A' && !victim.moving && foPal(victim.x, victim.y);
            /* 兵死后复活、裁决里仍按满值算 → 吃兵只有拆威胁的价值 */
            let ev = victim.type === 'S' ? 120 : vv;
            if (shield) ev += 1400;
            if (victim.type === 'C') ev += 300;
            const pHit = sure ? 1 : (vLegal.length <= 2 ? 0.45 : 0.3);
            /* 没吃成时最坏是同归于尽：拿车换兵是净亏 800，必须折进期望 */
            const trade = Math.min(0, ev - base);
            let sc = ev * pHit + (1 - pHit) * trade * 0.65 + safety * 0.8 + (sure ? 200 * U : 0);
            if (victim.type === 'K') {
              sc = foeShield ? (42000 + (foeGuardN <= 1 ? 20000 : 0)) : 900000;
              if (!sure) sc = foeShield ? 3000 : 12000;
            }
            if (shield) sc += 600 + (foeGuardN <= 1 ? 1400 : 0);
            if (myPalD(victim.x, victim.y) <= 2) sc += 1000;
            if (intruder && victim.id === intruder.id) sc += 700;
            if (hungry && victim.type !== 'S') sc += 260;
            /* 兵死后复活、裁决里仍按满值算 → 吃兵没有子力收益。
               兵换兵更是纯亏 tempo：复活延迟 8→16→32→64s 递增，
               送光了自己的兵线，敌卒就长驱直入吃象吃仕。 */
            if (isShot && victim.type === 'S') sc = -1;
            if (ty === 'S' && victim.type === 'S' && !sure) sc = -1;
            if (victim.type === 'S' && !sure) sc *= 0.4;
            if (isShot && !sure && victim.type !== 'K' && !shield) sc *= 0.55;
            if (sc > 0 || victim.type === 'K') add(p, g, sc, 'eat');
            continue;
          }

          /* --- 预判落地：踩进敌子的落地冷却窗口 --- */
          let predict = null;
          for (let q = 0; q < movingFoes.length; q++) {
            const f = movingFoes[q];
            if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
            const win = f.moving.t1 + fCd[f.type];
            if (land > f.moving.t1 + 30 * U && land < win - 30 * U) {
              const fv = api.value(f.type, f.star);
              if (!predict || fv > predict.v) predict = { v: fv, f: f };
            }
          }
          if (predict && !isK && !isShot) {
            let sc = (predict.f.type === 'S' ? 120 : predict.v) * 1.0 + 240 * U + safety * 0.5;
            if (predict.f.type === 'K') sc = foeShield ? 30000 : 800000;
            if (sc > 0) add(p, g, sc, 'predict');
            continue;
          }

          /* --- 将 --- */
          if (isK) {
            /* 将落地后要冷却整整 cdFor，那段时间它逃不掉。所以原地还安全时
               要保持"冷却已好、随时可逃"的状态，别为了挪而挪；
               只有落点能撑过整个冷却、或原地马上要被吃，才动。 */
            const safeDest = margin >= cool * 1.2;
            const critical = curE < mPer.K * 0.9;
            if (curE > kReact && !stalled) continue;
            if (!safeDest && !critical && !stalled) continue;
            let ks = Math.min(Math.max(margin, 0), 40000 * U) * 0.6;
            if (margin < cool + 800 * U) ks -= 24000;
            for (let q = 0; q < movingFoes.length; q++) {
              const f = movingFoes[q];
              if (f.moving.x === g.x && f.moving.y === g.y) { ks -= 28000; break; }
            }
            for (let q = 0; q < shots.length; q++) {
              if (shots[q].side === FOE && shots[q].x === g.x && shots[q].y === g.y) { ks -= 28000; break; }
            }
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + D4[q][0], ny = g.y + D4[q][1];
              if (!myPal(nx, ny) || _occ[ix(nx, ny)]) continue;
              if (_eta[ix(nx, ny)] < cool) continue;
              mob++;
            }
            ks += mob * 2600;
            ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 700;
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d2 = mine[q];
              if (d2.id === p.id || d2.moving || d2.busy || t < d2.cdEnd || d2.type === 'K') continue;
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y, d2.turned)) cov++;
            }
            ks += cov * 4500;
            if (myShield) ks += 400;
            if (curE < cool + 1200 * U) ks += 55000;
            add(p, g, ks, 'king');
            continue;
          }

          /* --- 士：站着才是将的命，只在真被瞄时才挪 --- */
          if (ty === 'A') {
            const baseY = SIDE === 'r' ? 9 : 0;
            const corner = g.y === baseY && (g.x === 3 || g.x === 5);
            const curCorner = p.y === baseY && (p.x === 3 || p.x === 5);
            if (curE > 2600 * U && !(!curCorner && frac < 0.12) && !stalled) continue;
            const stay = myPal(g.x, g.y);
            let as = stay ? (corner ? 600 : -300) : -28000;
            if (curE < 2600 * U) as += 2600;
            as += safety * 0.5 - reverse;
            add(p, g, as, 'type');
            continue;
          }

          /* --- 象：子力引擎。象位空着 12s 白补一只（上限 4），
                 所以象不回家；站九宫拿疾行羁绊；同星汇合升星净赚子力 --- */
          if (ty === 'E') {
            let es = 4 * U;
            /* 象慢、冷却长，是兵最容易捉的子。九宫有士将掩护又拿疾行羁绊，
               让开象位引擎照样白补；过河则是把自己送到兵嘴边。 */
            if (myPal(g.x, g.y)) es += 280;
            if (isEHome(g.x, g.y)) es -= 160;
            if (isEHome(p.x, p.y)) es += 170;
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) es -= 320;
            es += safety * 1.25 + immune * 0.5 - reverse;
            add(p, g, es, 'type');
            continue;
          }

          /* --- 炮：没弹药回炮位（装填 ×3）；有弹药才前压找线 --- */
          if (ty === 'C') {
            let cs = 2 * U;
            if (!p.ammo) {
              let dNow = 99, dNew = 99;
              for (let q = 0; q < myPads.length; q++) {
                dNow = Math.min(dNow, Math.abs(p.x - myPads[q].x) + Math.abs(p.y - myPads[q].y));
                dNew = Math.min(dNew, Math.abs(g.x - myPads[q].x) + Math.abs(g.y - myPads[q].y));
              }
              cs += (dNow - dNew) * 110;
              if (dNew === 0) cs += 320;
            } else {
              cs += Math.min(hitsFrom('C', g.x, g.y), 2) * 40;
              if (myPal(g.x, g.y)) cs += 90;   /* 炮·直射羁绊 */
              if (foPalD(g.x, g.y) <= 1) cs -= 260;
            }
            cs += safety + immune * 0.5 - reverse;
            add(p, g, cs, 'type');
            continue;
          }

          /* --- 车 / 马 / 兵 --- */
          let ps = 3 * U + safety + immune - reverse;
          ps += Math.min(hitsFrom(ty, g.x, g.y), 3) * (ty === 'R' ? 55 : 45);
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y, p.turned)) {
            ps += foeShield ? 220 : 900;
          }
          if (turtle) ps += 20 + (myPalD(p.x, p.y) - myPalD(g.x, g.y)) * 110;
          else {
            /* 车别被"离敌九宫近"拖进对方底线白给：那里士将都能吃它 */
            const w = ty === 'R' ? (hunt ? 26 : 10) : (hungry ? 30 : 22);
            ps += (foPalD(p.x, p.y) - foPalD(g.x, g.y)) * w;
            if (ty === 'R' && g.kind === 'move' && foPalD(g.x, g.y) <= 1 && !hunt) ps -= 220;
          }
          if (_screen[gk]) ps += (kThreat ? 520 : 180);
          if (ty === 'S') {
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            ps += cross ? 34 : 24;
            /* 孤兵深入敌境就是白送，复活延迟还会越涨越长 */
            const depth = SIDE === 'r' ? (4 - g.y) : (g.y - 5);
            if (depth >= 2) ps -= 70;
            if (p.turned) ps += (g.y === p.y) ? 60 : 14;
            else if (g.y === p.y + FW) ps += 22;
            /* 兵便宜（0.5 名额）且裁决里死了也算满值 → 适合填零头、当炮架 */
            ps += 18;
          }
          if (ty === 'R') {
            const homeY = SIDE === 'r' ? 9 : 0;
            if (p.y === homeY && g.y !== homeY) ps += 35;
            if (myPal(g.x, g.y) && !myPal(p.x, p.y)) ps += 100;
          }
          if (ty === 'H' && myPal(g.x, g.y)) ps += 60;
          /* 别堵死将的逃路：将只有九宫那几格可走 */
          if (ty !== 'A' && myPal(g.x, g.y) &&
              Math.abs(g.x - myK.x) + Math.abs(g.y - myK.y) === 1) ps -= 150;
          for (let q = 0; q < movingFoes.length; q++) {
            const f = movingFoes[q];
            if (f.moving.x === g.x && f.moving.y === g.y) { ps -= base * 1.2; break; }
          }
          add(p, g, ps, 'move');
        }
      }

      /* ---------- 双象汇合升星（双向奔赴，同时落地） ---------- */
      const els = [];
      for (let i = 0; i < idle.length; i++) if (idle[i].type === 'E' && idle[i].star < 3) els.push(idle[i]);
      if (els.length >= 2 && budget >= 2 - 1e-9) {
        let best = null;
        for (let a = 0; a < els.length && !best; a++) {
          for (let b = a + 1; b < els.length && !best; b++) {
            if (els[a].star !== els[b].star) continue;
            const la = api.legal(els[a].id), lb = api.legal(els[b].id);
            for (let m = 0; m < la.length && !best; m++) {
              const ga = la[m];
              if (ga.kind !== 'move' || _occ[ix(ga.x, ga.y)]) continue;
              for (let n = 0; n < lb.length; n++) {
                const gb = lb[n];
                if (gb.kind !== 'move' || gb.x !== ga.x || gb.y !== ga.y) continue;
                const da = arrTime(els[a], ga), db = arrTime(els[b], gb);
                if (Math.abs(da - db) > 450) continue;
                const tgt = ix(ga.x, ga.y);
                if (_eta[tgt] < Math.max(da, db) + mCd.E * 0.7) continue;
                const gain = api.value('E', els[a].star + 1) - 2 * api.value('E', els[a].star);
                let ms = 420 + gain * 0.9 + (myPal(ga.x, ga.y) ? 260 : 0);
                if (isEHome(els[a].x, els[a].y) || isEHome(els[b].x, els[b].y)) ms += 200;
                best = { a: els[a], b: els[b], ga: ga, gb: gb, s: ms };
                break;
              }
            }
          }
        }
        if (best) {
          add(best.a, best.ga, best.s, 'merge');
          acts[acts.length - 1].mergeLead = true;
          add(best.b, best.gb, best.s, 'merge');
        }
      }

      if (!acts.length) return [];

      if (kingIdle && kThreat) {
        for (let i = 0; i < acts.length; i++) if (acts[i].tag === 'king') acts[i].prio = 1;
      }
      /* 敌将裸奔 → 所有能打到将的动作插队 */
      if (!foeShield) {
        for (let i = 0; i < acts.length; i++) {
          if (acts[i].tag === 'eat' && acts[i].p.type !== 'S') {
            const v = _occ[ix(acts[i].x, acts[i].y)];
            if (v && v.type === 'K') acts[i].prio = 2;
          }
        }
      }
      acts.sort((a, b) => (b.prio - a.prio) || (b.s - a.s));

      /* ---------- 名额分配（小数预算） ---------- */
      let thresh = 14 * U;
      if (hungry) thresh = 5 * U;

      const out = [];
      const usedId = Object.create(null);
      const reserved = Object.create(null);
      let spent = 0;
      for (let i = 0; i < acts.length && out.length < 12; i++) {
        const a = acts[i];
        if (usedId[a.id]) continue;
        /* clash / predict / merge 没有各自的分数下限，统一地板挡住
           "被钉住还走开"这类灾难分（将的逃命令靠 prio 豁免） */
        if (a.s < -5000 && !a.prio) continue;
        /* 同回合两子飞向同一空格：后到的那条会被引擎丢弃（双象汇合除外） */
        const dk = ix(a.x, a.y);
        if (!a.shot && a.tag !== 'merge' && reserved[dk]) continue;
        if (a.tag === 'move' && a.s < thresh) continue;
        if (a.tag === 'type' && a.s < thresh * 0.7) continue;
        if (a.tag === 'king' && a.s < 0 && !a.prio) continue;
        /* 汇合是原子的：名额只够一只就别起飞，否则半边合并白跑一趟 */
        if (a.mergeLead && spent + 2 > budget + 1e-9) continue;
        if (a.shot) {
          /* 开炮不产生移动子，但引擎在开炮那一刻仍要求一个整名额；
             同回合先下的移动令已经占掉名额，必须一起算 */
          if (spent + 1 > rawFree + 1e-9 || a.s <= 0) continue;
        } else {
          if (spent + a.cost > budget + 1e-9) continue;
          spent += a.cost;
        }
        usedId[a.id] = 1;
        reserved[dk] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
      }
      /* 主动变招：双方停手 12 秒且无在途子/弹时，挑一个不亏子的走法出招。
         acts 已按分数降序，第一个就是"最不坏"的；明显丢子则允许继续等。 */
      if (!out.length && stalled) {
        for (let i = 0; i < acts.length; i++) {
          const a = acts[i];
          if (a.shot || a.tag === 'king' || a.tag === 'eat') continue;
          if (a.cost > budget + 1e-9 || a.s < -200 * U) continue;
          out.push({ id: a.id, x: a.x, y: a.y, append: false });
          break;
        }
      }
      if (out.length) lastAct = t;
      return out;
    }
  };
};