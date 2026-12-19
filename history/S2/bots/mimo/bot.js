/* ============================================================================
   mimo —— 时刻表 bot（即时象棋）

   设计主线：
   1. 一切判断换算成毫秒。每格先算"敌子最快多少毫秒后能落到这一格"，
      落点安全 = 该时刻晚于 我落地 + 我的落地冷却（冷却窗是唯一破绽）。
   2. 确定性捕获（snatch）：我到达时刻 < 目标解冻时刻 ⇒ 这一口必中。
   3. 对撞反杀（swap）：敌子相邻互换扑向我，我后起步走它的出发格，
      later 策略判后起步者胜 —— 白吃。同时起步才同归于尽。
   4. 落地伏击（ambush）：敌子飞向空格，落地后有整段冷却；
      我掐着 [落地, 解冻] 窗口踩上去，吃掉刚落地还没解冻的它。
   5. 将要跑的时候必须有并发名额。名额全被进攻子占住 = 将站着等死。
   6. 没理由就不动：动一腿就自曝一段冷却窗、还占一个名额。
   7. 领先了就收工：时间过半 + 子力领先 → 缩回半场，把领先带进判子。
   所有物理量从 api.cfg 读，绝不写死常数。
   ========================================================================== */

module.exports = function mimoBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';

  const INF = 1e9;
  /* 九宫 y 范围与象羁绊倍率是规则常量（不随种子浮动） */
  const MP0 = SIDE === 'r' ? 7 : 0, MP1 = SIDE === 'r' ? 9 : 2;
  const FP0 = SIDE === 'r' ? 0 : 7, FP1 = SIDE === 'r' ? 2 : 9;
  const ESPD = [0.70, 0.70, 0.58, 0.46];

  const ix = (x, y) => y * 9 + x;
  const inB = (x, y) => x >= 0 && x <= 8 && y >= 0 && y <= 9;
  const inPal = (x, y, y0, y1) => x >= 3 && x <= 5 && y >= y0 && y <= y1;
  const DIRS = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const JUMPS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

  /* 复用缓冲：每回合 new 一摞数组会把 GC 顶进 50ms 预算 */
  const _dang = new Array(90);
  const _occ = new Array(90);
  const _cand = [];

  return {
    interval: 200,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM = cfg.moveMs;
      const CDR = cfg.cdRatio;
      const MAXMOV = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;
      const RELOAD = cfg.reloadMs || 3000;

      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];

      let myK = null, foeK = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foes[i];
      if (!myK) return [];

      /* ---------------- 1. 双方倍率 ----------------
         我方 api.rate()（羁绊已算）；敌方从"静止在它九宫里的子"反推羁绊。 */
      const myPer = { R: 0, H: 0, C: 0, E: 0, A: 0, K: 0, S: 0 };
      const myCd = { R: 0, H: 0, C: 0, E: 0, A: 0, K: 0, S: 0 };
      const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const r = api.rate(ty);
        myPer[ty] = MM * r.spd;
        myCd[ty] = MM * CDR * r.cd;
      }

      const fb = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || !inPal(f.x, f.y, FP0, FP1)) continue;
        if (f.type === 'A' || f.type === 'E' || f.type === 'R' || f.type === 'H' || f.type === 'C') {
          fb[f.type] = 1;
          if (f.type === 'E' && f.star > fb.EStar) fb.EStar = f.star;
        }
      }
      const fPer = { R: 0, H: 0, C: 0, E: 0, A: 0, K: 0, S: 0 };
      const fCd = { R: 0, H: 0, C: 0, E: 0, A: 0, K: 0, S: 0 };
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
      if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.EStar || 1))];

      /* ---------------- 2. 占用表（静止子才占格） ---------------- */
      const occ = _occ;
      for (let i = 0; i < 90; i++) occ[i] = null;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) occ[ix(p.x, p.y)] = p;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) occ[ix(f.x, f.y)] = f;
      }

      const lineCount = (fx, fy, tx, ty) => {
        const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (occ[ix(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      };

      /* ---------------- 3. 敌方威胁时间图 ----------------
         dang[k] = 敌子最快多少毫秒后能吃掉/走到这一格（从现在起算）。
         移动中的敌子：落点在 t1 被吃（它落地那一下就咬人），
         落地后整段冷却结束才轮到它再出发。 */
      const dang = _dang;
      for (let i = 0; i < 90; i++) dang[i] = INF;

      function mark(x, y, e) {
        if (!inB(x, y) || e < 0) return;
        const k = y * 9 + x;
        if (e < dang[k]) dang[k] = e;
      }

      function spread(ty, star, fx, fy, base, per, direct) {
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
          /* 炮不吃走子：只算炮击线（0/1 炮架）+ 飞行时间 */
          const need = direct ? 0 : 1;
          for (let d4 = 0; d4 < 4; d4++) {
            const dx = DIRS[d4][0], dy = DIRS[d4][1];
            let x = fx + dx, y = fy + dy, d = 0, cnt = 0;
            while (inB(x, y) && d < 10) {
              d++;
              if (cnt === need) mark(x, y, base + d * per / SHOT);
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
            if (!occ[ix(lx, ly)]) mark(nx, ny, base + 2 * per);
            /* 腿随时会消失（挡腿的子被吃/自己走开）：几何威胁再记一笔 */
            mark(nx, ny, base + 2 * per + 1500);
          }
        } else if (ty === 'E') {
          const n = star + 1;
          for (let j = 0; j < 4; j++) {
            const dx = DIAG[j][0], dy = DIAG[j][1];
            const nx = fx + dx * n, ny = fy + dy * n;
            if (!inB(nx, ny)) continue;
            if (star < 2) {
              const cross = FOE === 'b' ? ny >= 5 : ny <= 4;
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
        const fty = f.type;
        if (f.moving) {
          movingFoes.push(f);
          /* 落点在 t1 那一下就能吃掉站在那里的子 */
          mark(f.moving.x, f.moving.y, Math.max(0, f.moving.t1 - t));
          /* 落地、冷却、再出发 */
          spread(fty, f.star, f.moving.x, f.moving.y,
                 Math.max(0, f.moving.t1 - t) + fCd[fty], fPer[fty], !!fb.C);
        } else {
          /* busy = 弹在飞：它这发弹另有独立威胁（api.shots），下一次行动按
             "弹落地 + 冷却 + 装填" 粗估；静止的按冷却剩余 */
          let base = f.busy ? 3200 : Math.max(0, f.cdEnd - t);
          if (fty === 'C' && !f.ammo) base += RELOAD;
          spread(fty, f.star, f.x, f.y, base, fPer[fty], !!fb.C);
        }
      }

      /* 飞行中的炮弹：独立威胁，落到 t1 命中。目标在此之前起步就落空 */
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE) continue;
        const e = sh.t1 - t;
        if (e > 0) mark(sh.x, sh.y, e);
      }

      /* ---------------- 4. 局面：子力 / 收工 / 入侵者 ---------------- */
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) myMat += api.value(mine[i].type, mine[i].star);
      for (let i = 0; i < foes.length; i++) foeMat += api.value(foes[i].type, foes[i].star);
      const frac = t / (cfg.maxMs || 600000);
      const lead = myMat - foeMat;

      /* 领先 + 时间过半 → 收工：不换子、缩半场，把差距带进超时判子 */
      const protect = lead > 0 &&
        (frac > 0.85 || (frac > 0.7 && lead >= 400) || (frac > 0.55 && lead >= 900));
      /* 落后很多 + 末段：拼命，直接换命打将 */
      const desperate = frac > 0.7 && lead < -600;

      let intruder = null, intruderD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const dx = f.x < 3 ? 3 - f.x : (f.x > 5 ? f.x - 5 : 0);
        const dy = f.y < MP0 ? MP0 - f.y : (f.y > MP1 ? f.y - MP1 : 0);
        const d = dx + dy;
        if (d < intruderD) { intruderD = d; intruder = f; }
      }
      const defcon = intruderD <= 1 ? 2 : (intruderD <= 3 ? 1 : 0);

      /* 敌方九宫里的士（将的护盾）与我方士数（替死） */
      let foeGuardN = 0, myGuardN = 0;
      const foeGuards = [];
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type === 'A' && !f.moving && inPal(f.x, f.y, FP0, FP1)) { foeGuardN++; foeGuards.push(f); }
      }
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'A' && !p.moving && inPal(p.x, p.y, MP0, MP1)) myGuardN++;
      }

      /* 正在瞄我将的炮线：往中间塞一个子，这条线当场作废 */
      const screen = new Array(90).fill(0);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'C' || !f.ammo || f.moving) continue;
        if (f.y !== myK.y && f.x !== myK.x) continue;
        if (lineCount(f.x, f.y, myK.x, myK.y) > 1) continue;
        const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
        const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
        let x = f.x + dx, y = f.y + dy, g = 0;
        while ((x !== myK.x || y !== myK.y) && g++ < 10) {
          screen[ix(x, y)] = 1;
          x += dx; y += dy;
        }
      }

      /* ---------------- 5. 闲子与名额 ---------------- */
      const idle = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || p.q || t < p.cdEnd) continue;
        idle.push(p);
      }
      if (!idle.length) return [];

      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].moving) movingNow++;
      const slots = Math.max(0, MAXMOV - movingNow);

      const kingCurD = dang[ix(myK.x, myK.y)];
      const kingAtRisk = kingCurD < myCd.K + 1200;
      /* 将危险时留一个名额给它。士耗光（将只剩一条命）时判据放宽——
         转生到士的位置之后往往正被贴着打，名额必须提前留出来 */
      let lim = slots;
      if ((kingAtRisk || (myGuardN === 0 && kingCurD < 18000)) && slots > 1) lim = slots - 1;

      /* ---------------- 6. 通用几何/时间 ---------------- */
      const padList = api.pads(SIDE);

      /* 我从 p 走到 g 要多久（毫秒）。g 来自 api.legal，几何已合法 */
      function arrTime(p, g) {
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (g.kind === 'fire' || g.kind === 'shoot') {
          return Math.max(1, dx + dy) * myPer.C / SHOT;
        }
        const ty = p.type;
        if (ty === 'R' || ty === 'C') return (dx + dy) * myPer[ty];
        if (ty === 'H') return 2 * myPer.H;
        if (ty === 'E') return (p.star + 1) * myPer.E;
        return myPer[ty];
      }

      /* 站在 (gx,gy) 的 ty 子能不能打到 (tx,ty) —— 评价站位 */
      function canHit(ty, gx, gy, tx, tyy) {
        const dx = tx - gx, dy = tyy - gy;
        if (!dx && !dy) return false;
        const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
        if (ty === 'R') {
          if (dx && dy) return false;
          return lineCount(gx, gy, tx, tyy) === 0;
        }
        if (ty === 'C') {
          if (dx && dy) return false;
          return lineCount(gx, gy, tx, tyy) === 1 || (fb.C && lineCount(gx, gy, tx, tyy) === 0);
        }
        if (ty === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[ix(lx, ly)];
        }
        if (ty === 'S') {
          const d = SIDE === 'r' ? -1 : 1;
          if (dx === 0 && dy === d) return true;
          const crossed = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return crossed && ady === 0 && adx === 1;
        }
        return false;
      }

      /* 敌方九宫 9 格上的覆盖数 */
      function foePalaceHits(ty, gx, gy) {
        let n = 0;
        for (let yy = FP0; yy <= FP1; yy++) {
          for (let xx = 3; xx <= 5; xx++) {
            if (canHit(ty, gx, gy, xx, yy)) n++;
          }
        }
        return n;
      }
      /* 我方九宫 9 格上的覆盖数（驻防价值） */
      function myPalaceHits(ty, gx, gy) {
        let n = 0;
        for (let yy = MP0; yy <= MP1; yy++) {
          for (let xx = 3; xx <= 5; xx++) {
            if (canHit(ty, gx, gy, xx, yy)) n++;
          }
        }
        return n;
      }

      function myPalDist(x, y) {
        const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
        const dy = y < MP0 ? MP0 - y : (y > MP1 ? y - MP1 : 0);
        return dx + dy;
      }
      function foePalDist(x, y) {
        const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
        const dy = y < FP0 ? FP0 - y : (y > FP1 ? y - FP1 : 0);
        return dx + dy;
      }

      /* 目标子解冻时刻（此后它能跑/能反击） */
      function freeAt(v) {
        if (v.moving) return v.moving.t1 + fCd[v.type];
        return v.cdEnd > t ? v.cdEnd : t;
      }

      /* 对撞求解：我 t 起步走 da 时长，敌 o 早起步走 db，later 策略谁赢 */
      function clashVerdict(m0, da, o0, db) {
        const hitT = (1 + m0 / da + o0 / db) / (1 / da + 1 / db);
        if (hitT <= Math.max(m0, o0) || hitT >= Math.min(m0 + da, o0 + db)) return null;
        if (cfg.policy === 'both') return 'both';
        if (cfg.policy === 'earlier') {
          return m0 < o0 ? 'me' : (o0 < m0 ? 'foe' : 'both');
        }
        return m0 > o0 ? 'me' : (o0 > m0 ? 'foe' : 'both');
      }

      /* 落点在冷却窗内会不会被吃：margin = 我落地后还能安全待多久 */
      function landMargin(gx, gy, arr) {
        return dang[ix(gx, gy)] - arr;
      }

      /* ---------------- 7. 候选动作 ---------------- */
      const cands = _cand;
      cands.length = 0;
      const E = (id, x, y, s, tier, tag, em) => ({ id, x, y, s, tier, tag, em: !!em });

      /* 敌子在途腿的时长（象一腿滑完 n 格，其余一腿一格） */
      const foeLegDur = (f) => f.type === 'E' ? (f.star + 1) * fPer.E : fPer[f.type];

      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        const ty = p.type;
        const myVal = api.value(ty, p.star);
        const cool = myCd[ty];
        const isK = ty === 'K';
        const curD = dang[ix(p.x, p.y)];
        const emergency = curD < cool + 500;
        /* 3 秒内就要被吃/被炮砸：无论什么子，自救/反杀都提到最高优先级 */
        const hot = curD < 3000;
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const arr = arrTime(p, g);
          const landT = t + arr;
          const marg = landMargin(g.x, g.y, arr);   // 落地后安全余量（还没扣冷却）
          const safe = marg > cool + 400;
          const gk = ix(g.x, g.y);
          let s = 0, tier = 5, tag = 'move';

          /* ---- 对撞（全子通用，含将）----
             有敌子在途腿恰好与我这一腿互换起终点 → 按 later 策略结算。
             后起步者胜：我比它晚出发就白吃它；我比它早出发就白死。
             互换必须是"单腿对单腿"（引擎按腿配对），马的两段跳不算。 */
          if (g.kind === 'move' && ty !== 'H') {
            const legIsOne = (ty === 'R' || ty === 'C')
              ? (Math.abs(g.x - p.x) + Math.abs(g.y - p.y) === 1) : true;
            if (legIsOne) {
              let handled = false;
              for (let m = 0; m < movingFoes.length; m++) {
                const f = movingFoes[m];
                if (f.x !== g.x || f.y !== g.y) continue;
                if (f.moving.x !== p.x || f.moving.y !== p.y) continue;
                const ld = foeLegDur(f);
                const verdict = clashVerdict(t, arr, f.moving.t1 - ld, ld);
                const fv = api.value(f.type, f.star);
                if (verdict === 'me' || (verdict === 'both' && myVal < fv)) {
                  /* 我后起步：对撞判我赢，白吃它（对将 = 直接终局） */
                  let cs = fv + 500;
                  if (f.type === 'K') cs += 200000;
                  if (marg < cool + 300) cs -= myVal * 0.6;
                  cands.push(E(p.id, g.x, g.y, cs, 1, 'swap', emergency || hot));
                  handled = true;
                } else {
                  /* 我先起步：对撞判我死。这条腿直接毙掉，拼命也不送 */
                  handled = true;
                }
                break;
              }
              if (handled) continue;
            }
          }

          /* ---- 多腿穿行陷阱 ----
             敌车/炮正飞向这一格，而且它的路线穿过我这格、继续朝我来
             （f.x → g → p 共线同向）：它的下一腿就是 g→p，和我这一腿
             正好互换 —— 对撞在半路先结算，我先起步必死。
             视图只给在途腿，看不到它的终点，所以宁可错杀：这种格子不落。 */
          if (g.kind === 'move') {
            let trap = false;
            for (let m = 0; m < movingFoes.length; m++) {
              const f = movingFoes[m];
              if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
              if (f.type !== 'R' && f.type !== 'C') continue;
              const sx = Math.sign(g.x - f.x), sy = Math.sign(g.y - f.y);
              if (p.x === g.x + sx && p.y === g.y + sy) { trap = true; break; }
            }
            if (trap && !emergency) continue;
          }

          /* ---- 吃子 / 炮击 ---- */
          const isShot = g.kind === 'fire' || g.kind === 'shoot';
          if (isShot && !p.ammo) continue;      // legal 不查弹药，开火会被引擎丢弃
          const isCap = g.kind === 'cap' || isShot;
          const victim = isCap ? occ[gk] : null;
          if (victim && victim.side === FOE) {
            const vv = api.value(victim.type, victim.star);
            const sure = (g.kind === 'cap') && (arr < freeAt(victim) - t - 250);
            const shield = victim.type === 'A' && !victim.moving && inPal(victim.x, victim.y, FP0, FP1);
            const inMyHome = victim.y >= 5 && SIDE === 'r' || victim.y <= 4 && SIDE === 'b';
            /* 炮击的命中看弹道：目标在弹落地前动了就打空 */
            let sureShot = false;
            if (g.kind === 'fire' || g.kind === 'shoot') {
              sureShot = !victim.moving && victim.cdEnd > landT + 250;
            }
            const isSure = sure || sureShot;

            /* 走吃不是必中时：目标中途解冻、且它能一步走回我的出发格，
               就可能演变成对撞 —— 我先起步反而输（later 策略）。 */
            let swapBack = false;
            if (g.kind === 'cap' && !sure) {
              const vl = api.legal(victim.id);
              for (let z = 0; z < vl.length; z++) {
                if (vl[z].x === p.x && vl[z].y === p.y) { swapBack = true; break; }
              }
            }

            if (victim.type === 'K') {
              s = foeGuardN ? 40000 : 300000;
              tier = 1; tag = 'killK';
            } else {
              const eff = vv + (shield ? 1600 : 0) + (victim.type === 'C' ? 260 : 0)
                        + (victim.type === 'S' && inMyHome ? 180 : 0);
              s = eff * (isSure ? 1.15 : 0.35);
              if (shield && foeGuardN <= 1) s += 1200;
              if (intruder && victim.id === intruder.id) s += 800;
              if (myGuardN === 0 && (victim.type === 'R' || victim.type === 'C' || victim.type === 'H')
                  && foePalDist(victim.x, victim.y) <= 3) s += 1200;
            }
            if (isSure) {
              s += 200;
              tier = 1; tag = 'snatch';
            } else if (victim.type === 'K') {
              tier = 1;
            } else {
              /* 不确定的吃子：走过去要几秒，对方可能已走开。
                 对撞风险大就不去——被反撞死等于白送一个子。 */
              if (swapBack && !desperate) continue;
              if (!desperate && (vv < myVal * 0.85 || marg < cool + 600)) continue;
              tier = desperate ? 1 : 4; tag = 'spec';
            }
            /* 落地反吃账：会被换掉就看交换差 */
            if (g.kind === 'cap') {
              if (marg < cool + 400) {
                s += (vv - myVal) * 0.55 - myVal * 0.5;
              } else {
                s += 80;
              }
            }
            /* 将亲自吃子格外小心：走一格 6.5s + 冷却 6.4s 的活靶。
               只吃必中的；例外只有"不吃就死"的换命一击 */
            if (isK && !isSure && !(hot && victim.type === 'K')) continue;
            /* 收工模式只吃白送的 */
            if (protect && !isSure && marg < cool + 400 && victim.type !== 'K') continue;
            cands.push(E(p.id, g.x, g.y, s, tier, tag, emergency || hot));
            continue;
          }

          /* ---- 落地对抢：敌子正飞向这一格 ----
             唯一稳赚的是掐它的冷却窗落地（落地伏击）；
             抢在它前面落地 = 它落地那一下吃我，说什么都不能去。 */
          if (g.kind === 'move') {
            let pred = null, racer = null;
            for (let m = 0; m < movingFoes.length; m++) {
              const f = movingFoes[m];
              if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
              if (!racer || f.moving.t1 < racer.moving.t1) racer = f;
              const win = f.moving.t1 + fCd[f.type];
              if (landT > f.moving.t1 + 50 && landT < win - 50) {
                const fv = api.value(f.type, f.star);
                if (!pred || fv > pred.v) pred = { v: fv, f };
              }
            }
            if (pred && (!isK || pred.f.type === 'K') && (safe || pred.f.type === 'K')) {
              s = pred.v * 1.1 + 300;
              if (pred.f.type === 'K') s = foeGuardN ? 30000 : 220000;
              if (marg < cool + 300) s -= myVal * 0.7;
              cands.push(E(p.id, g.x, g.y, s, 1, 'ambush', emergency || hot));
              continue;
            }
            if (racer && !emergency) continue;
          }

          /* ---- 将的走位 ---- */
          if (isK) {
            /* 不动窝就不用动：将一动就是 13 秒活靶 */
            if (!kingAtRisk && !emergency) continue;
            const eta = Math.min(dang[gk], 45000);
            /* 落地即死的格子原则上不进；但一个都不剩时必须挑最不坏的
               （否则将转生后原地站 12 秒等死，实测被车连吃两次） */
            const deathTrap = marg < cool + 700 && !(victim && victim.type === 'K');
            s = eta * 0.6;
            /* 退路 */
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + DIRS[q][0], ny = g.y + DIRS[q][1];
              if (!inPal(nx, ny, MP0, MP1)) continue;
              if (occ[ix(nx, ny)]) continue;
              if (dang[ix(nx, ny)] < cool) continue;
              mob++;
            }
            s += mob * 2600;
            /* 留在宫心附近 */
            s -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 800;
            /* 己方火力罩着：谁来吃将就同归 */
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d2 = mine[q];
              if (d2.id === p.id || d2.moving || d2.busy || t < d2.cdEnd || d2.type === 'K') continue;
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y)) cov++;
            }
            s += cov * 5200;
            if (curD < cool + 1200) s += 60000;
            if (deathTrap) s -= 250000;   // 只垫底备选：没有任何安全格时才轮到它
            cands.push(E(p.id, g.x, g.y, s, 0, 'king', emergency));
            continue;
          }

          /* ---- 士：将的替死保险，守在宫角（转生点） ---- */
          if (ty === 'A') {
            if (curD > 3000 && !emergency && frac > 0.05) continue;
            const baseY = SIDE === 'r' ? 9 : 0;
            const corner = (g.y === baseY && (g.x === 3 || g.x === 5));
            s = inPal(g.x, g.y, MP0, MP1) ? (corner ? 420 : -350) : -30000;
            if (emergency) s += 2600;
            if (marg < cool + 300) s -= 1600;
            cands.push(E(p.id, g.x, g.y, s, hot ? 1 : emergency ? 2 : 5, 'advisor', emergency || hot));
            continue;
          }

          /* ---- 象：守家（象羁绊），不轻易过河 ---- */
          if (ty === 'E') {
            s = -4;
            if (inPal(g.x, g.y, MP0, MP1)) s += 70;
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) s -= 500;
            if (marg < cool + 400) s -= myVal * 0.8;
            if (emergency) s += 1000;
            if (protect) s += (myPalDist(p.x, p.y) - myPalDist(g.x, g.y)) * 120;
            cands.push(E(p.id, g.x, g.y, s, hot ? 1 : emergency ? 2 : 5, 'ele', emergency || hot));
            continue;
          }

          /* ---- 炮：没弹回炮位（装填 3 倍速）；有弹找射线 ---- */
          if (ty === 'C') {
            s = -8;
            if (!p.ammo) {
              let dNow = 99, dNew = 99;
              for (let q = 0; q < padList.length; q++) {
                dNow = Math.min(dNow, Math.abs(p.x - padList[q].x) + Math.abs(p.y - padList[q].y));
                dNew = Math.min(dNew, Math.abs(g.x - padList[q].x) + Math.abs(g.y - padList[q].y));
              }
              s += (dNow - dNew) * 80;
              if (dNew === 0) s += 300;
            } else {
              s += Math.min(foePalaceHits('C', g.x, g.y), 2) * 90;
              if (foeK && canHit('C', g.x, g.y, foeK.x, foeK.y)) s += 240;
            }
            if (marg < cool + 400) s -= myVal * 0.7;
            if (emergency) s += myVal * 0.45;
            cands.push(E(p.id, g.x, g.y, s, hot ? 1 : emergency ? 2 : 5, 'cannon', emergency || hot));
            continue;
          }

          /* ---- 车 / 马 / 兵：位置价值 ---- */
          s = -10;
          const exposure = cool + 500;
          if (marg < exposure) s -= myVal * (1 - Math.max(0, marg) / exposure) * 1.6;
          else s += 30;
          /* 正被瞄准（含在飞炮弹）：跑 */
          if (curD < 4500) s += myVal * 0.55 * (1 - curD / 4500);
          if (emergency) s += myVal * 0.5;
          else if (s < -25 && marg < exposure) continue;   // 没理由就别动

          const hits = ty === 'S' ? 0 : Math.min(foePalaceHits(ty, g.x, g.y), 3);
          s += hits * (ty === 'R' ? 82 : 64);
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y)) s += 320;
          for (let q = 0; q < foeGuards.length; q++) {
            if (canHit(ty, g.x, g.y, foeGuards[q].x, foeGuards[q].y)) { s += 260; break; }
          }

          if (protect) {
            s += 30 + (myPalDist(p.x, p.y) - myPalDist(g.x, g.y)) * 130;
          } else {
            const d0 = foePalDist(p.x, p.y), d1 = foePalDist(g.x, g.y);
            s += (d0 - d1) * (desperate ? 30 : 22);
            if (defcon >= 1 && intruder) {
              const gd0 = Math.abs(p.x - intruder.x) + Math.abs(p.y - intruder.y);
              const gd1 = Math.abs(g.x - intruder.x) + Math.abs(g.y - intruder.y);
              s += (gd0 - gd1) * (defcon === 2 ? 70 : 24);
            }
          }
          if (screen[gk]) s += 140;

          if (ty === 'S') {
            const crossed = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            s += crossed ? 55 : 24;
          }
          if (ty === 'R') {
            const homeY = SIDE === 'r' ? 9 : 0;
            if (p.y === homeY && g.y !== homeY) s += 50;
          }
          /* 别往敌人正在落地的格子上站 */
          for (let m = 0; m < movingFoes.length; m++) {
            const f = movingFoes[m];
            if (f.moving.x === g.x && f.moving.y === g.y) { s -= myVal * 1.5; break; }
          }

          cands.push(E(p.id, g.x, g.y, s, hot ? 1 : emergency ? 2 : 5, 'move', emergency || hot));
        }
      }

      if (!cands.length) return [];

      /* ---------------- 8. 名额分配 ----------------
         将 > 确定杀着/应急 > 其余。每子一合一条令。 */
      cands.sort((a, b) => (a.tier - b.tier) || (b.s - a.s));

      const out = [];
      const used = {};
      let count = 0;
      for (let i = 0; i < cands.length; i++) {
        if (count >= lim) break;
        const a = cands[i];
        if (used[a.id]) continue;
        if (a.tag === 'move' && a.s < 22 && !protect) continue;
        if (a.tag === 'advisor' && a.s < 0) continue;
        if (a.tag === 'cannon' && a.s < 12 && !a.em) continue;
        if (a.tag === 'ele' && a.s < 20 && !protect) continue;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        count++;
      }
      return out;
    }
  };
};
