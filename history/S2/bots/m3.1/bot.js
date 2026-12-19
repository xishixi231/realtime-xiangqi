/* ============================================================================
   m3.1 —— 即时象棋 bot
   ----------------------------------------------------------------------------
   核心认识（这一局的胜负手）：

   复盘 20 局后发现 **每一局都是"将死"结束的**，没有一局靠超时裁决。
   所以这不是子力赛，是**杀将赛**：谁先把对方的将弄死，谁就赢。
   dsh2 对 hunter 85% 的胜率，很多局是**子力落后两千还赢**——
   它赢在"杀将"，不是赢在"多子"。

   于是全盘的设计围绕三件事：

   1) 【将就是全部】
      吃到对方的将 = 直接赢（无士护着时）。
      有士护着时（士·替死），这一口不吃掉将，而是**杀掉那个士、将转生到士的位置**。
      → 所以敌方九宫里的士 = 敌方将的一条命，杀它的价值极高。
      → 我方九宫里的士 = 我方将的一条命，要保住、要留在九宫。

   2) 【将的破绽只有"静止"】
      移动中的子不可被吃，所以将一动就安全，落地后有 cdFor 的窗口才是破绽。
      → 将必须**提前**跑：等敌人走到跟前再跑，来不及（将每格 6.5s、冷却 6.4s）。
      → 而且落点必须在整个冷却窗口内都不被够到，否则跑过去也是死。

   3) 【落点安全 = 时间，不格数】
      KILL[格] = 敌子最快在什么时刻能吃到这一格上的子（绝对时刻）。
      落点安全的条件是：KILL[落点] > 我落地时刻 + 我的冷却时长。
      敌子的走法几何必须自己算（api.legal 只回答"现在能打谁"，
      回答不了"它冷却结束后能打谁"），物理参数一律从 api.cfg 读。
   ========================================================================== */

const INF = 1e9;

/* 九宫（x∈[3,5]） */
function inPalace(x, y, side) {
  if (x < 3 || x > 5) return false;
  return side === 'r' ? (y >= 7 && y <= 9) : (y >= 0 && y <= 2);
}

module.exports = function m31Bot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';

  const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const ORTHO = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const JUMPS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

  /* 象羁绊的移速倍率（按九宫里那只象的星级）——规则常量，不随种子浮动 */
  const ESPD = [0, 0.70, 0.58, 0.46];

  /* ---- 复用的缓冲：每局建一次，每回合只重置，不重新分配 ---- */
  const KILL = new Float64Array(90);    // 敌子最快能吃掉这一格的绝对时刻
  const CNT = new Int16Array(90);      // 短时间内的威胁计数
  const BOARD = new Array(90).fill(null);
  const LAND = new Float64Array(90);   // 敌子（单腿兵种）落地的绝对时刻
  const LAND_FREE = new Float64Array(90); // 该敌子解冻（可以再动）的绝对时刻
  const LAND_PIECE = new Array(90).fill(null); // 落到这一格的是哪枚子（抓敌将要用）

  const inB = (x, y) => x >= 0 && x <= 8 && y >= 0 && y <= 9;
  const ix = (x, y) => y * 9 + x;

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM = cfg.moveMs;                     // 每格基准（每局浮动）
      const CDR = cfg.cdRatio;                   // 冷却比例（每局浮动）
      const MAXMOV = cfg.maxMov || 3;            // 并发上限（每局浮动，2~5）
      const SHOTSPEED = cfg.shotSpeed || 2.5;    // 弹速（每局浮动）
      const RELOAD = cfg.reloadMs || 3000;       // 炮装填（每局浮动）
      const MAXMS = cfg.maxMs || 600000;
      const LATE = t > MAXMS * 0.86;             // 终局：兵象不再复活，材料算数了

      /* ============ 1. 双方兵种实际倍率 ============ */
      const myPer = {}, myCd = {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const r = api.rate(ty);
        myPer[ty] = MM * r.spd;
        myCd[ty] = MM * CDR * r.cd;
      }

      const mine = api.mine();
      const foes = api.foes();
      const myK = mine.find(p => p.type === 'K') || null;
      const foeK = foes.find(p => p.type === 'K') || null;
      if (!myK) return [];

      /* 敌方羁绊：靠"静止在敌方九宫里的子"反推 */
      const fb = { A: false, E: false, R: false, H: false, C: false, EStar: 0 };
      let foeShield = 0;   // 敌方九宫里的士数量 = 敌方将的额外命数
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) continue;
        if (!inPalace(f.x, f.y, FOE)) continue;
        if (f.type === 'A') { fb.A = true; foeShield++; }
        else if (f.type === 'R') fb.R = true;
        else if (f.type === 'H') fb.H = true;
        else if (f.type === 'C') fb.C = true;
        else if (f.type === 'E') { fb.E = true; if (f.star > fb.EStar) fb.EStar = f.star; }
      }

      const fPer = {}, fCd = {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const b = cfg.types[ty];
        fPer[ty] = MM * b.spd;
        fCd[ty] = MM * CDR * b.cd;
      }
      if (fb.H) { // 车马对调：整方换表
        const p = fPer.R, c = fCd.R;
        fPer.R = fPer.H; fCd.R = fCd.H;
        fPer.H = p; fCd.H = c;
      }
      if (fb.E) { // 象·疾行
        const st = fb.EStar < 1 ? 1 : (fb.EStar > 3 ? 3 : fb.EStar);
        fPer.E = MM * ESPD[st];
      }

      /* 我方九宫里的士 = 我方将的额外命数 */
      let myGuard = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'A' && !p.moving && inPalace(p.x, p.y, SIDE)) myGuard++;
      }

      /* ============ 2. 占用表（只有静止的子占格） ============ */
      for (let k = 0; k < 90; k++) { BOARD[k] = null; KILL[k] = INF; CNT[k] = 0; LAND[k] = INF; LAND_FREE[k] = INF; LAND_PIECE[k] = null; }
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) BOARD[ix(p.x, p.y)] = p;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) BOARD[ix(f.x, f.y)] = f;
      }

      /* ============ 3. 威胁场（全部用绝对时刻） ============ */
      const mark = (x, y, when) => {
        if (x < 0 || x > 8 || y < 0 || y > 9) return;
        const k = y * 9 + x;
        if (when < KILL[k]) KILL[k] = when;
        if (when < t + 9000) CNT[k]++;
      };

      /** 从 (fx,fy) 出发、ready 时刻能动手，把它的杀着写进威胁场 */
      function spread(f, fx, fy, ready) {
        const ty = f.type;
        const per = fPer[ty];
        if (ty === 'R') {
          for (let d4 = 0; d4 < 4; d4++) {
            const dx = ORTHO[d4][0], dy = ORTHO[d4][1];
            let x = fx + dx, y = fy + dy, d = 0;
            while (inB(x, y)) {
              d++;
              mark(x, y, ready + d * per);
              if (BOARD[ix(x, y)]) break;   // 被挡住，后面够不着
              x += dx; y += dy;
            }
          }
        } else if (ty === 'C') {
          /* 炮只吃子不走路：隔一个炮架（直射羁绊下不隔）开炮。
             弹道飞行时间 = 距离 × 每格用时 / 弹速 */
          const need = fb.C ? 0 : 1;
          for (let d4 = 0; d4 < 4; d4++) {
            const dx = ORTHO[d4][0], dy = ORTHO[d4][1];
            let x = fx + dx, y = fy + dy, d = 0, cnt = 0;
            while (inB(x, y)) {
              d++;
              const occ = BOARD[ix(x, y)];
              if (occ) {
                if (cnt === need) mark(x, y, ready + d * per / SHOTSPEED);
                cnt++;
                if (cnt > need) break;
              }
              x += dx; y += dy;
            }
          }
        } else if (ty === 'H') {
          for (let j = 0; j < 8; j++) {
            const dx = JUMPS[j][0], dy = JUMPS[j][1];
            const x = fx + dx, y = fy + dy;
            if (!inB(x, y)) continue;
            const lx = fx + (Math.abs(dx) === 2 ? (dx > 0 ? 1 : -1) : 0);
            const ly = fy + (Math.abs(dy) === 2 ? (dy > 0 ? 1 : -1) : 0);
            if (BOARD[ix(lx, ly)]) continue;   // 蹩马腿
            mark(x, y, ready + 2 * per);
          }
        } else if (ty === 'E') {
          const n = f.star + 1;
          for (let j = 0; j < 4; j++) {
            const dx = DIAG[j][0], dy = DIAG[j][1];
            let blocked = false;
            for (let k2 = 1; k2 < n; k2++) {
              if (BOARD[ix(fx + dx * k2, fy + dy * k2)]) { blocked = true; break; }
            }
            if (blocked) continue;
            const x = fx + dx * n, y = fy + dy * n;
            if (!inB(x, y)) continue;
            if (f.star < 2) { // 一星象不过河
              if (FOE === 'r' ? y <= 4 : y >= 5) continue;
            }
            mark(x, y, ready + n * per);
          }
        } else if (ty === 'S') {
          const dir = FOE === 'r' ? -1 : 1;
          mark(fx, fy + dir, ready + per);
          if (FOE === 'r' ? fy <= 4 : fy >= 5) {
            mark(fx - 1, fy, ready + per);
            mark(fx + 1, fy, ready + per);
          }
        } else if (ty === 'A') {
          for (let j = 0; j < 4; j++) {
            const x = fx + DIAG[j][0], y = fy + DIAG[j][1];
            if (inPalace(x, y, FOE)) mark(x, y, ready + per);
          }
        } else if (ty === 'K') {
          for (let j = 0; j < 4; j++) {
            const x = fx + ORTHO[j][0], y = fy + ORTHO[j][1];
            if (inPalace(x, y, FOE)) mark(x, y, ready + per);
          }
        }
      }

      /* 敌子逐个展开 */
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) {
          const land = f.moving.t1;          // 绝对时刻：它落到 (mx,my) 的时刻
          const mx = f.moving.x, my = f.moving.y;
          /* 落点：它落地那一下就能吃人 */
          mark(mx, my, land);
          /* 单腿兵种（落地即停）→ 记下来，可以踩它的落地窗口。
             马是两段：先跳到"马腿格"再跳到目标格。
             第一段时 moving.to 与当前位置差 (0,±1)/(±1,0)（一步），
             第二段（真正的落点）时差 (2,1)/(1,2)——所以判据是"差里有一个 2"。 */
          const single = f.type !== 'R' && f.type !== 'C' &&
                         !(f.type === 'H' && !(Math.abs(mx - f.x) === 2 || Math.abs(my - f.y) === 2));
          if (single) {
            const k = ix(mx, my);
            if (land < LAND[k]) { LAND[k] = land; LAND_FREE[k] = land + fCd[f.type]; LAND_PIECE[k] = f; }
          }
          if (f.type === 'R' || f.type === 'C') {
            /* 车/炮按格推进：它会沿这个方向继续走，把后续格子也算上 */
            const dx = mx - f.x, dy = my - f.y;
            if (dx || dy) {
              const per = fPer[f.type];
              let x = mx + dx, y = my + dy, d = 1;
              while (inB(x, y) && d <= 4) {
                mark(x, y, land + d * per);
                if (BOARD[ix(x, y)]) break;
                x += dx; y += dy; d++;
              }
            }
            spread(f, mx, my, land + fCd[f.type]);
          } else {
            spread(f, mx, my, land + fCd[f.type]);
          }
        } else {
          let ready = Math.max(t, f.cdEnd);   // 绝对时刻
          if (f.type === 'C' && !f.ammo) {
            /* 没弹药的炮要先装填：站在炮位上是 3 倍速 */
            const pads = api.pads(FOE);
            let onPad = false;
            for (let q = 0; q < pads.length; q++) {
              if (pads[q].x === f.x && pads[q].y === f.y) { onPad = true; break; }
            }
            ready += onPad ? RELOAD / 3 : RELOAD;
          }
          if (f.type === 'C' && f.busy) ready += 1200;
          spread(f, f.x, f.y, ready);
        }
      }

      /* 已经在飞的炮弹：落点就是死地 */
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE) continue;
        mark(sh.x, sh.y, sh.t1);
      }

      /* ============ 4. 辅助：几何判定 ============ */
      function lineBlockers(fx, fy, tx, ty) {
        const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (BOARD[ix(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      }

      /** 站在 (gx,gy) 的这个兵种能不能打到 (tx,ty) */
      function canHit(ty, gx, gy, tx, ty2, star) {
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
          return !BOARD[ix(lx, ly)];
        }
        if (ty === 'S') {
          const dir = SIDE === 'r' ? -1 : 1;
          if (dx === 0 && dy === dir) return true;
          const crossed = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return crossed && ady === 0 && adx === 1;
        }
        if (ty === 'E') {
          const n = (star || 1) + 1;
          if (adx !== n || ady !== n) return false;
          for (let k2 = 1; k2 < n; k2++) {
            if (BOARD[ix(gx + (dx > 0 ? k2 : -k2), gy + (dy > 0 ? k2 : -k2))]) return false;
          }
          return true;
        }
        return false;
      }

      /* 我的这枚子站在 (gx,gy)，能打到敌方九宫几格。
         结果按 (兵种,格,星级) 缓存：同一回合里同一个格子常被反复问。 */
      const coverCache = new Map();
      function palaceCover(ty, gx, gy, star) {
        if (ty !== 'R' && ty !== 'C' && ty !== 'H') return 0;
        const ck = ty + ',' + gx + ',' + gy + ',' + (star || 1);
        const hit = coverCache.get(ck);
        if (hit !== undefined) return hit;
        let n = 0;
        const y0 = FOE === 'r' ? 7 : 0, y1 = FOE === 'r' ? 9 : 2;
        for (let y = y0; y <= y1; y++) {
          for (let x = 3; x <= 5; x++) {
            if (x === gx && y === gy) continue;
            if (canHit(ty, gx, gy, x, y, star)) n++;
          }
        }
        coverCache.set(ck, n);
        return n;
      }

      /* 这枚子从 (ox,oy) 挪走之后，我的将会不会被打开一条线 */
      function exposesKing(ox, oy) {
        if (!myK) return false;
        const kx = myK.x, ky = myK.y;
        for (let i = 0; i < foes.length; i++) {
          const f = foes[i];
          if (f.moving || f.busy) continue;
          if (f.type !== 'R' && f.type !== 'C') continue;
          if (f.x !== kx && f.y !== ky) continue;      // 不在同一条线
          /* 我这枚子是不是这条线上的唯一障碍 */
          const onLine = (ox === f.x && oy === ky) || (oy === f.y && ox === kx);
          if (!onLine) continue;
          const b = lineBlockers(f.x, f.y, kx, ky);
          if (f.type === 'R') { if (b === 1) return true; }
          else { if (b === 1) return true; }
        }
        return false;
      }

      /* ============ 5. 枚举候选动作 ============ */
      const acts = [];

      /* 我到达落点需要多久（绝对时刻 = t + 耗时） */
      function arrival(p, g, kind) {
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (kind === 'fire' || kind === 'shoot') return (dx + dy) * myPer.C / SHOTSPEED;
        if (p.type === 'R' || p.type === 'C') return (dx + dy) * myPer[p.type];
        if (p.type === 'H') return 2 * myPer.H;
        if (p.type === 'E') return dx * myPer.E;
        return myPer[p.type];
      }

      /* 一个敌子值多少 —— 这一局全看"杀将"，所以杀将/拆士的权重极高 */
      function worth(v) {
        if (v.type === 'K') {
          /* 无士护着 → 直接赢；有士护着 → 杀掉一个士、将转生到士的位置
             （将的落点被逼到另一格，也是白赚） */
          return fb.A ? 40000 : 500000;
        }
        if (v.type === 'A') {
          /* 九宫里的士 = 敌将的一条命。士在九宫 → 敌方有替死；
             不在九宫 → 敌方已经可以被直接吃将了。
             所以拆九宫里的士，是通往"一口吃将"的必经之路。 */
          return inPalace(v.x, v.y, FOE) ? 7000 : 900;
        }
        if (v.type === 'S') return LATE ? 120 : 45;      // 兵会无限复活
        if (v.type === 'E') return LATE ? Math.round(api.value(v.type, v.star) * 0.9) : 90;
        if (v.type === 'C') return 780;                    // 炮是唯一能隔空杀将的
        return api.value(v.type, v.star);                 // 车 900 / 马 400
      }

      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || p.q || t < p.cdEnd) continue;
        const myBase = api.value(p.type, p.star);
        const cd = myCd[p.type];
        const curK = ix(p.x, p.y);
        const curKill = KILL[curK];
        const targets = api.legal(p.id);
        if (!targets.length) continue;

        let best = null;
        /* 挪走这枚子会不会把我将的挡子拆了？（只跟出发格有关，与落点无关 → 每枚子算一次） */
        const exposeRisk = exposesKing(p.x, p.y);

        for (let j = 0; j < targets.length; j++) {
          const g = targets[j];
          const k = ix(g.x, g.y);
          const kind = g.kind;
          const land = t + arrival(p, g, kind);
          let s = 0;
          let tag = 'move';

          if (kind === 'cap' || kind === 'fire' || kind === 'shoot') {
            const v = BOARD[k];
            if (!v) continue;
            /* 目标冻着（冷却还没结束）→ 我在它解冻前赶到，这一口必吃 */
            const free = v.cdEnd > t ? v.cdEnd : t;
            const sure = land < free - 40;
            let gain = worth(v);
            if (!sure) {
              gain *= 0.3;
              /* 不稳的交换不值当：别拿车换兵 */
              if (gain < myBase * 0.6 && v.type !== 'K' && v.type !== 'A' && v.type !== 'C') continue;
            } else {
              gain += 150;
            }
            if (v.type === 'K' && !fb.A) gain = 500000;   // 直接赢
            s += gain;
            tag = 'eat';

            /* 落点会不会被反吃（炮打出去自己不动，风险小得多） */
            if (kind !== 'fire' && kind !== 'shoot') {
              const slack = KILL[k] - (land + cd);
              if (slack < 0) {
                const risk = Math.min(1, -slack / (cd + 600));
                s -= myBase * 1.25 * risk;
              }
            }
            if (kind === 'fire' || kind === 'shoot') s += 200;
          } else {
            /* 纯移动：动一下要占名额、要暴露一个冷却窗口，先给一个很低的底分 */
            s = -30;
            const slack = KILL[k] - (land + cd);
            if (slack < 0) {
              const risk = Math.min(1, -slack / (cd + 600));
              s -= myBase * 1.5 * risk;
            } else {
              s += 25;
            }
            /* 敌子正要落到这一格：踩上去必被吃 */
            if (LAND[k] < INF && land < LAND[k] + 400) s -= myBase * 1.6;

            /* 踩"预测窗口"：敌子刚落地还在冷却，我这时到 → 白吃。
               落到敌方**将**身上 = 直接赢，这是全局最重要的一手。 */
            if (LAND[k] < INF && land > LAND[k] + 60 && land < LAND_FREE[k] - 60) {
              const lp = LAND_PIECE[k];
              if (lp && lp.type === 'K') {
                /* 敌将落地后的冷却窗口被我踩到 → 赢（有士护着也是赢：先拆士） */
                s += fb.A ? 30000 : 500000;
                tag = 'predict';
              } else {
                s += 560;
                tag = 'predict';
              }
            }

            /* 现在的格子快被吃了 → 逃命 */
            if (curKill < land + cd && curKill < t + cd + 800) {
              const urg = 1 - Math.max(0, curKill - t) / (cd + 1500);
              if (urg > 0) s += myBase * 1.15 * urg + 180;
            }

            /* 能打到敌将 = 制造威胁，敌将必须动（它每步 13 秒，跑不掉） */
            if (foeK && canHit(p.type, g.x, g.y, foeK.x, foeK.y, p.star)) {
              s += 900;
              if (KILL[k] > land + cd) s += 500;
            }
            /* 火力覆盖敌方九宫 */
            s += Math.min(4, palaceCover(p.type, g.x, g.y, p.star)) * 70;

            /* 兵种性格 */
            if (p.type === 'R' || p.type === 'H' || p.type === 'C') {
              if (foeK) {
                const d0 = Math.abs(p.x - foeK.x) + Math.abs(p.y - foeK.y);
                const d1 = Math.abs(g.x - foeK.x) + Math.abs(g.y - foeK.y);
                s += (d0 - d1) * 7;
              }
            } else if (p.type === 'S') {
              const crossed = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
              s += crossed ? 55 : 22;
              if (!crossed && (SIDE === 'r' ? g.y > p.y : g.y < p.y)) s -= 50;
            } else if (p.type === 'A') {
              /* 士留在九宫 = 我方将多一条命 */
              s += inPalace(g.x, g.y, SIDE) ? 260 : -420;
              const corner = (g.y === (SIDE === 'r' ? 9 : 0)) && (g.x === 3 || g.x === 5);
              if (corner) s += 80;
            } else if (p.type === 'E') {
              /* 象的价值在九宫（触发疾行），别过河 */
              s += inPalace(g.x, g.y, SIDE) ? 90 : 10;
              if (SIDE === 'r' ? g.y <= 4 : g.y >= 5) s -= 340;
            }

            /* 挪走之后会把我将的挡子拆了 → 重罚 */
            if (exposeRisk) s -= 1200;
          }

          if (!best || s > best.s) best = { id: p.id, x: g.x, y: g.y, s: s, tag: tag, kind: kind };
        }

        /* ---- 对撞反杀：敌子正朝我的这格飞过来，我后起步就白杀它 ---- */
        for (let q = 0; q < foes.length; q++) {
          const f = foes[q];
          if (!f.moving) continue;
          const tx = f.moving.x, ty = f.moving.y;
          if (tx !== p.x || ty !== p.y) continue;
          const v = BOARD[ix(tx, ty)];
          if (!v || v.id !== p.id) continue;
          const adx = Math.abs(tx - f.x), ady = Math.abs(ty - f.y);
          if (adx + ady !== 1) continue;             // 只有相邻互换才触发对撞
          if (p.type === 'A') continue;              // 士不拿去拼
          const gx = f.x, gy = f.y;
          if (!inB(gx, gy)) continue;
          let reach = false;
          for (let j = 0; j < targets.length; j++) {
            if (targets[j].x === gx && targets[j].y === gy) { reach = true; break; }
          }
          if (!reach) continue;
          const land = t + arrival(p, { x: gx, y: gy }, 'move');
          const slack = KILL[ix(gx, gy)] - (land + cd);
          let cs = api.value(f.type, f.star) * 0.9 + 320;
          if (f.type === 'K') cs = 90000;
          if (slack < 0) cs -= myBase * 1.1 * Math.min(1, -slack / (cd + 600));
          if (cs > best.s) best = { id: p.id, x: gx, y: gy, s: cs, tag: 'clash', kind: 'move' };
        }

        if (best && best.s > 0) {
          best.px = p.x; best.py = p.y; best.type = p.type; best.base = myBase;
          acts.push(best);
        }
      }

      /* ============ 6. 将：单独处理，永远第一优先 ============ */
      let kingAct = null;
      let kingDanger = INF;
      if (myK) {
        const kK = ix(myK.x, myK.y);
        kingDanger = KILL[kK] - t;
        const kcd = myCd.K;
        const targets = api.legal(myK.id);
        const canAct = !myK.moving && !myK.busy && !myK.q && t >= myK.cdEnd;
        let bestK = null;
        if (canAct) {
          for (let j = 0; j < targets.length; j++) {
            const g = targets[j];
            const k = ix(g.x, g.y);
            let ks;
            if (g.kind === 'cap' || g.kind === 'fire' || g.kind === 'shoot') {
              const v = BOARD[k];
              if (!v) continue;
              ks = worth(v);
              if (v.type === 'K' && !fb.A) ks = 500000;
              /* 将亲自吃子：落点必须整个冷却窗口都够不到 */
              const land = t + arrival(myK, g, g.kind);
              if (g.kind !== 'fire' && g.kind !== 'shoot') {
                if (KILL[k] < land + kcd + 400) ks -= 20000;
              }
            } else {
              const land = t + myPer.K;
              /* margin = 落点还能安全撑多久（从落地那刻算起）。
                 将落地后有 kcd 的冻结窗口，这一段时间内落点必须够不到，
                 即 margin > kcd + 400。（别把 kcd 减两遍——算重了将就不肯跑了，
                 而站着等死比跑出去更致命。） */
              const margin = KILL[k] - land;
              ks = Math.min(Math.max(margin, 0), 60000) * 0.85;
              if (margin < kcd + 400) ks -= 40000;
              /* 退路：宫里还有几个安全邻格 */
              let mob = 0;
              for (let q = 0; q < 4; q++) {
                const nx = g.x + ORTHO[q][0], ny = g.y + ORTHO[q][1];
                if (!inPalace(nx, ny, SIDE)) continue;
                if (BOARD[ix(nx, ny)]) continue;
                if (KILL[ix(nx, ny)] < land + kcd + 800) continue;
                mob++;
              }
              ks += mob * 2200;
              /* 己方火力覆盖：谁敢走过来吃将，它落地就被反吃 */
              let cov = 0;
              for (let q = 0; q < mine.length; q++) {
                const d = mine[q];
                if (d.id === myK.id || d.moving || d.busy || t < d.cdEnd) continue;
                if (canHit(d.type, d.x, d.y, g.x, g.y, d.star)) cov++;
              }
              ks += cov * 1600;
              /* 九宫中心留退路 */
              ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 700;
              if (myGuard > 0) ks += 400;
              /* 已经在挨打：必须动（哪怕落点不完美，也比站着等死强） */
              if (kingDanger < kcd + 1500) ks += 60000;
            }
            if (!bestK || ks > bestK.s) bestK = { id: myK.id, x: g.x, y: g.y, s: ks, tag: 'king', kind: g.kind };
          }
        }
        /* 将要提前跑：等敌人走到跟前再跑来不及（将每格 6.5s + 冷却 6.4s，
           起步就得提前十几秒）。而且**冷却中的将排不了队**（引擎只在冷却结束后
           才执行队列指令，但指令必须先排进去）——所以冷却中的将这一回合
           也要预留名额，否则冷却一过就没位置了。 */
        if (bestK && (kingDanger < 9000 || bestK.s > 5000)) kingAct = bestK;
      }

      /* ============ 7. 分配并发名额 ============ */
      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].moving) movingNow++;
      let slots = Math.max(0, MAXMOV - movingNow);

      /* 将在危险里 → **无条件**留一个名额给它。
         这一条必须与"将这一回合有没有动作"无关：
         将在冷却里的时候算不出动作，但冷却一结束它立刻需要那个名额，
         而名额已经被进攻子占满的话，将就一步也迈不出去（引擎静默拒绝）。
         实测最常见的败因就是"将空闲、空名额 0"，然后被吃。 */
      const kingPanic = kingDanger < 16000;
      if (kingPanic && slots > 1) slots -= 1;

      const out = [];
      const used = {};
      let count = 0;

      if (kingAct) {
        out.push({ id: kingAct.id, x: kingAct.x, y: kingAct.y, append: false });
        used[kingAct.id] = 1;
        count++;
      }

      acts.sort((a, b) => b.s - a.s);
      for (let i = 0; i < acts.length; i++) {
        if (count >= slots) break;
        const a = acts[i];
        if (used[a.id]) continue;
        if (a.tag === 'move' && a.s < 40) continue;      // 位置分太低就别动
        if (a.tag === 'predict' && a.s < 300) continue;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        count++;
      }

      return out;
    }
  };
};
