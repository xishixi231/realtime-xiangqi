/* ============================================================================
   deepseekharness · 即时象棋 bot
   ----------------------------------------------------------------------------
   所有判断都由规则推导，物理参数一律从 api.cfg / api.rate 现算。
   凡是"毫秒"阈值，全部按 cdRef = moveMs * cdRatio 缩放——默认物理下是
   4000ms，正式赛 moveMs 可能 500~12000，写死常数会在极端档直接失效。

   1. 威胁 = 毫秒：敌子能在何时落到某格 = 冷却剩余 + 该兵种真实行军时间。
      移动中的敌子落地后还要再等一个冷却；它的羁绊（车马对调 / 象疾行 /
      炮直射）从"谁静止在对面九宫"推断，不拿基础表硬套。
   2. 必然会成功的吃子只有两种：落点时刻早于目标的 cdEnd（它在冷却里跑不掉），
      或者踩进"敌子正要落地的那一格"的时间窗。其余吃子都打折——扑空等于送子，
      而且对撞规则是后到者胜，扑空的一方会被反杀。
   3. 落地即暴露：落地后必须冷却，这段时间跑不掉。落点安全按
      "敌人能否在我恢复行动前赶到"扣分。
   4. 并发名额按 cfg.maxMov 现算：兵 0.5，九宫车起手免名额；将危险时让出一个。
   5. 防守是主线（输的局几乎全是"将被吃"）：defcon 由"敌子最快多久进九宫"决定，
      它决定回防引力与推进抑制；士按"将的一条命"而不是 200 分评估。
   ========================================================================== */
module.exports = function dsBot(ctx) {
  'use strict';
  const SIDE = (ctx && ctx.side) || 'r';
  const PAL = SIDE === 'r' ? { x0: 3, x1: 5, y0: 7, y1: 9 } : { x0: 3, x1: 5, y0: 0, y1: 2 };
  const FPAL = SIDE === 'r' ? { x0: 3, x1: 5, y0: 0, y1: 2 } : { x0: 3, x1: 5, y0: 7, y1: 9 };
  const FWD = SIDE === 'r' ? -1 : 1;
  const V = { R: 900, H: 400, C: 450, E: 200, A: 200, K: 100000, S: 100 };
  const INF = 1e9;
  const N = 90;
  const PALX = [3, 4, 5], PALY = SIDE === 'r' ? [7, 8, 9] : [0, 1, 2];

  const cellSide = new Int8Array(N);      // 0 空 / 1 我静止 / 2 敌静止
  const landT1 = new Float64Array(N);     // 敌子落点时刻
  const landCd = new Float64Array(N);     // 落点之后的冷却
  const landV = new Float64Array(N);      // 落点敌子价值
  const shellT = new Float64Array(N);     // 敌弹命中时刻

  function key(x, y) { return y * 9 + x; }
  function md(ax, ay, bx, by) { return Math.abs(ax - bx) + Math.abs(ay - by); }
  function inPal(p, x, y) { return x >= p.x0 && x <= p.x1 && y >= p.y0 && y <= p.y1; }
  function palDist(p, x, y) {
    const dx = x < p.x0 ? p.x0 - x : (x > p.x1 ? x - p.x1 : 0);
    const dy = y < p.y0 ? p.y0 - y : (y > p.y1 ? y - p.y1 : 0);
    return dx + dy;
  }
  function ev(tp, star) { return tp === 'E' && star > 1 ? ([0, 1, 2.6, 6][star] || 1) : 1; }

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];

      /* ---------- 现算参数 ---------- */
      const mySpd = {}, myCdn = {};
      for (let i = 0; i < 7; i++) {
        const tp = 'RHCEAKS'[i];
        const r = api.rate(tp);
        mySpd[tp] = r.spd; myCdn[tp] = r.cd;
      }
      const mms = cfg.moveMs, ratio = cfg.cdRatio;
      const cdRef = mms * ratio;                       // 一个基准冷却 = 时间尺度的单位
      const myPer = tp => mms * mySpd[tp];
      const myCd = tp => mms * ratio * myCdn[tp];
      const shotS = cfg.shotSpeed > 0.2 ? cfg.shotSpeed : 2.5;
      const maxMov = cfg.maxMov > 0 ? cfg.maxMov : 3;

      /* ---------- 局面快照 ---------- */
      let king = null, foeKing = null, foeBondA = 0, foeDirectC = false;
      let foeSwap = false, foeEBond = false, foeStar = 1;
      cellSide.fill(0); landT1.fill(-1); landCd.fill(0); landV.fill(0); shellT.fill(-1);
      const atMap = new Array(N);
      for (let i = 0; i < N; i++) atMap[i] = null;

      for (let i = 0; i < api.pieces.length; i++) {
        const p = api.pieces[i];
        if (p.side === SIDE) {
          if (p.type === 'K') king = p;
          if (!p.moving) { cellSide[key(p.x, p.y)] = 1; atMap[key(p.x, p.y)] = p; }
        } else {
          if (p.type === 'K') foeKing = p;
          if (!p.moving && inPal(FPAL, p.x, p.y)) {
            if (p.type === 'A') foeBondA = 1;          // 士替死：将有好几条命
            if (p.type === 'C') foeDirectC = true;     // 炮直射：不需要炮架
            if (p.type === 'H') foeSwap = true;        // 车马对调：对面马变快
            if (p.type === 'E') { foeEBond = true; if (p.star > foeStar) foeStar = p.star; }
          }
          if (!p.moving) { cellSide[key(p.x, p.y)] = 2; atMap[key(p.x, p.y)] = p; }
          else {
            const k = key(p.moving.x, p.moving.y);
            landT1[k] = p.moving.t1;
            landV[k] = V[p.type] * ev(p.type, p.star);
          }
        }
      }
      for (let i = 0; i < api.shots.length; i++) {
        const s = api.shots[i];
        if (s.side === SIDE) continue;
        const k = key(s.x, s.y);
        if (shellT[k] < 0 || s.t1 < shellT[k]) shellT[k] = s.t1;
      }
      if (!king) return [];

      /* 敌子倍率：基础表 + 从"谁静止在对面九宫"推断出来的羁绊 */
      const eSpd = tp => {
        if (foeSwap) { if (tp === 'R') return mms * cfg.types.H.spd; if (tp === 'H') return mms * cfg.types.R.spd; }
        if (tp === 'E' && foeEBond) return mms * ([0, 0.70, 0.58, 0.46][foeStar] || 0.70);
        return mms * (cfg.types[tp] ? cfg.types[tp].spd : 1);
      };
      const eCd = tp => {
        if (foeSwap) { if (tp === 'R') return mms * ratio * cfg.types.H.cd; if (tp === 'H') return mms * ratio * cfg.types.R.cd; }
        return mms * ratio * (cfg.types[tp] ? cfg.types[tp].cd : 1);
      };
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) landCd[key(f.moving.x, f.moving.y)] = eCd(f.type);
      }

      /* ---------- 敌子到达时间 ---------- */
      function countBlock(x1, y1, x2, y2) {
        let n = 0;
        if (x1 === x2 && y1 === y2) return 0;          // 起终点同一格：绝不能进循环（会死等）
        if (x1 === x2) {
          const s = y2 > y1 ? 1 : -1;
          for (let y = y1 + s; y !== y2; y += s) if (cellSide[key(x1, y)]) n++;
        } else if (y1 === y2) {
          const s = x2 > x1 ? 1 : -1;
          for (let x = x1 + s; x !== x2; x += s) if (cellSide[key(x, y1)]) n++;
        }
        return n;
      }

      /* 该敌子最快在什么时刻能落在 (x,y) 上吃掉那里静止的子 */
      function foeEta(e, x, y) {
        let sx, sy, ready;
        if (e.moving) {
          if (e.moving.x === x && e.moving.y === y) return Math.max(t, e.moving.t1);
          sx = e.moving.x; sy = e.moving.y;
          ready = Math.max(t, e.moving.t1) + eCd(e.type);
        } else {
          sx = e.x; sy = e.y;
          ready = Math.max(t, e.cdEnd);
        }
        const ax = Math.abs(x - sx), ay = Math.abs(y - sy);
        if (ax === 0 && ay === 0) return ready;
        const tp = e.type, per = eSpd(tp);
        let tt;
        if (tp === 'R') {
          if (ax === 0 || ay === 0) tt = (ax + ay) * per + (countBlock(sx, sy, x, y) ? eCd(tp) : 0);
          else tt = (ax + ay) * per + eCd(tp);           // 要拐一次弯 = 多一个冷却
        } else if (tp === 'C') {
          let best = INF;
          if (e.ammo && (ax === 0 || ay === 0)) {
            const n = countBlock(sx, sy, x, y);
            if (n === 1 || (n === 0 && foeDirectC)) best = (ax + ay) * per / shotS;
          }
          if (best === INF) best = (ax + ay) * per + eCd(tp) + 2 * per;
          tt = best;
        } else if (tp === 'H') {
          const jump = (ax === 2 && ay === 1) || (ax === 1 && ay === 2);
          tt = jump ? 2 * per : (4 * per + eCd(tp));
        } else if (tp === 'E') {
          const n = (e.star || 1) + 1;
          tt = (ax === ay && ax > 0 && ax <= n) ? ax * per : (4 * per + eCd(tp));
        } else {
          tt = (ax + ay) * per;
        }
        return ready + tt;
      }

      function dangerAt(x, y) {
        const k = key(x, y);
        let best = shellT[k] >= 0 ? shellT[k] : INF;
        for (let i = 0; i < foes.length; i++) {
          const v = foeEta(foes[i], x, y);
          if (v < best) best = v;
        }
        return best;
      }

      /* ---------- 敌情：最快多久能踏进我的九宫 ---------- */
      let raidT = INF;
      for (let i = 0; i < foes.length; i++) {
        const e = foes[i];
        for (let a = 0; a < 3; a++) {
          for (let b = 0; b < 3; b++) {
            const xx = PALX[a], yy = PALY[b];
            if (cellSide[key(xx, yy)] === 1) continue;
            const v = foeEta(e, xx, yy);
            if (v < raidT) raidT = v;
          }
        }
      }
      const defcon = raidT < t + cdRef * 1.25 ? 2 : (raidT < t + cdRef * 3.5 ? 1 : 0);

      /* 留守子：宫外三格以内的车/马/炮 */
      let guards = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if ((p.type === 'R' || p.type === 'H' || p.type === 'C') && palDist(PAL, p.x, p.y) <= 3) guards++;
      }
      const needGuard = defcon >= 2 ? 3 : (defcon === 1 ? 2 : 1);
      const guardW = defcon >= 2 ? 120 : (defcon === 1 ? 42 : (guards < needGuard ? 16 : 4));
      const pushW = defcon >= 2 ? 0 : (defcon === 1 ? 1.0 : 3.0);

      /* ---------- 并发余额 ---------- */
      let usedW = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) continue;
        if (p.type === 'R' && inPal(PAL, p.x, p.y)) continue;   // 九宫车免名额
        usedW += p.type === 'S' ? 0.5 : 1;
      }
      const kdNow = dangerAt(king.x, king.y);
      const perK0 = myPer('K');
      /* 将真快被打到时让出一个名额；常备让位会把节奏掐死（实测对 hunter 81%→50%） */
      const reserve = (maxMov >= 2 && Math.min(kdNow, raidT) < t + perK0 * 0.5) ? 1 : 0;
      const capW = Math.max(1, maxMov - reserve);
      const canStart = w => usedW + w <= capW + 1e-9;

      /* ---------- 候选 ---------- */
      const idle = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || p.q) continue;
        if (t < p.cdEnd) continue;
        idle.push(p);
      }

      const cands = [];
      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        if (p.type === 'K') continue;                 // 将单独处理
        const lg = api.legal(p.id);
        if (!lg.length) continue;
        const isA = p.type === 'A';
        const vMe = isA ? 780 : V[p.type] * ev(p.type, p.star);   // 士 = 将的一条命
        const cdMe = myCd(p.type);
        const per = myPer(p.type);
        const curDg = dangerAt(p.x, p.y);
        const pdNow = palDist(PAL, p.x, p.y);
        let stay = 0;
        if (curDg < t + cdRef * 0.22) stay = 1.15;
        else if (curDg < t + cdRef * 0.65) stay = 0.7;
        else if (curDg < t + cdRef * 1.3) stay = 0.25;

        for (let j = 0; j < lg.length; j++) {
          const g = lg[j], tx = g.x, ty = g.y, kind = g.kind;
          if (kind === 'merge') continue;
          let arrive;
          if (kind === 'fire' || kind === 'shoot') arrive = t + md(p.x, p.y, tx, ty) * per / shotS;
          else if (p.type === 'R' || p.type === 'C') arrive = t + md(p.x, p.y, tx, ty) * per;
          else if (p.type === 'H') arrive = t + 2 * per;
          else if (p.type === 'E') arrive = t + Math.max(Math.abs(tx - p.x), Math.abs(ty - p.y)) * per;
          else arrive = t + per;

          let s = 0, target = null;
          if (kind === 'cap') {
            target = atMap[key(tx, ty)];
            if (!target) continue;
            let gain = V[target.type] * ev(target.type, target.star);
            if (target.type === 'K') gain = foeBondA ? 240 : 100000;
            const vfree = target.cdEnd > t ? target.cdEnd : t;
            if (arrive < vfree - 40) {                 // 目标在冷却里：跑不掉
              s += gain * 1.15;
              if (target.type === 'A') s += 120;       // 拆掉将的一张护身符
            } else {
              s += gain * 0.30 - vMe * 0.75;           // 扑空 = 送子（对撞后到者胜）
            }
            if (target.type === 'S') s -= 50;          // 兵会复活，不算子力
            if (foeEta(target, king.x, king.y) < t + cdRef * 3.25) s += 650;   // 正在攻我将
          } else if (kind === 'fire' || kind === 'shoot') {
            if (!p.ammo) continue;                     // 没弹药命令会被引擎丢弃
            target = atMap[key(tx, ty)];
            if (!target) continue;
            const gain = V[target.type] * ev(target.type, target.star);
            const vfree = target.cdEnd > t ? target.cdEnd : t;
            if (arrive < vfree - 40) s += gain * 1.2;
            else s += gain * 0.28 - vMe * 0.3;
            if (target.type === 'K') s += foeBondA ? 200 : 100000;
            if (target.type === 'S') s -= 50;
            if (foeEta(target, king.x, king.y) < t + cdRef * 3.25) s += 500;
          } else {
            const k = key(tx, ty);
            if (landT1[k] >= 0) {                      // 踩进敌子的落点，等它落地
              const t1 = landT1[k];
              if (arrive > t1 + 50 && arrive < t1 + landCd[k] - 60) s += landV[k] * 1.25;
              else if (arrive <= t1 + 50) s -= vMe * 0.9;
            }
            /* 对撞翻盘：敌子正从 (tx,ty) 飞向我现在站的格，我此刻反向起步
               —— policy=later，起步晚的一方赢。这是白捡一个子。 */
            if (md(p.x, p.y, tx, ty) === 1) {
              for (let z = 0; z < foes.length; z++) {
                const e = foes[z];
                if (!e.moving) continue;
                if (e.moving.x !== p.x || e.moving.y !== p.y) continue;
                if (e.x !== tx || e.y !== ty) continue;
                s += V[e.type] * ev(e.type, e.star) * 1.1 + 320;
                break;
              }
            }
            if (p.type === 'R' || p.type === 'C' || p.type === 'H') {
              if (foeKing) s += (md(p.x, p.y, foeKing.x, foeKing.y) - md(tx, ty, foeKing.x, foeKing.y)) * pushW;
              s += (4 - Math.abs(tx - 4)) * 1.6;
              s -= (pdNow - palDist(PAL, tx, ty)) * guardW;
            } else if (p.type === 'S') {
              if (!p.turned) {
                s += (ty - p.y) * FWD * 13;
                const river = SIDE === 'r' ? ty <= 4 : ty >= 5;
                const crossed = SIDE === 'r' ? p.y <= 4 : p.y >= 5;
                if (river && !crossed) s += 240;
              }
              if (foeKing) s += (md(p.x, p.y, foeKing.x, foeKing.y) - md(tx, ty, foeKing.x, foeKing.y)) * 2.0;
            } else if (p.type === 'A') {
              s += inPal(PAL, tx, ty) ? -10 : -400;
            } else if (p.type === 'E') {
              s += inPal(PAL, tx, ty) ? 26 : -6;
            }
          }

          /* 落点安全：落地后要冷却，这段时间跑不掉 */
          const free = arrive + cdMe;
          const dg = dangerAt(tx, ty);
          let risk = 0;
          if (dg < arrive + 60) risk = 1.2;
          else if (dg < free + cdRef * 0.06) risk = 0.85;
          else if (dg < free + cdRef * 0.55) risk = 0.22;
          if (risk > 0) {
            if ((kind === 'cap' || kind === 'fire') && target && target.type !== 'K') {
              if (V[target.type] * ev(target.type, target.star) > vMe * 0.9) risk *= 0.55;  // 换得起
            }
            s -= vMe * risk;
          }
          s += vMe * stay;                             // 当前就在别人嘴里：跑
          if (isA && defcon >= 1) s += 40;
          if (s > 0.5) cands.push({ p: p, x: tx, y: ty, s: s, w: p.type === 'S' ? 0.5 : 1 });
        }
      }

      cands.sort((a, b) => b.s - a.s);

      /* ---------- 将：只在落点撑得住冷却时才挪 ---------- */
      const out = [];
      const usedIds = new Set();
      const usedDst = new Set();
      let kMoved = false;
      if (!king.moving && !king.q && t >= king.cdEnd) {
        const kd = dangerAt(king.x, king.y);
        const inc = landT1[key(king.x, king.y)];
        if (kd < t + cdRef * 3.25 || inc >= 0) {
          const arrive = t + perK0;
          const cdK = myCd('K');
          const sqScore = (x, y, isDest) => {
            const sd = dangerAt(x, y);
            let sc = Math.min(sd, t + 60000);
            if (isDest && sd > arrive + cdK + cdRef * 0.22) sc += 9000;   // 落点能撑到我恢复行动
            sc += (4 - Math.abs(x - 4)) * 260;                            // 靠宫心，留退路
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = x + [1, -1, 0, 0][q], ny = y + [0, 0, 1, -1][q];
              if (!inPal(PAL, nx, ny)) continue;
              if (dangerAt(nx, ny) > sd + cdRef * 0.62) mob++;
            }
            return sc + mob * 420;                                        // 退路数量
          };
          const stayS = sqScore(king.x, king.y, false);
          const urgent = kd < t + cdRef * 0.7 || inc >= 0;
          let bestS = -INF, bx = -1, by = -1;
          const klg = api.legal(king.id);
          for (let j = 0; j < klg.length; j++) {
            const g = klg[j];
            if (g.kind === 'cap') {
              /* 将亲自吃子：只吃"保熟"的（目标在冷却里跑不掉），而且落点要撑得住
                 冷却。士替死之后攻击者就停在我宫里冷却，这一口经常是白捡的。 */
              const v = atMap[key(g.x, g.y)];
              if (!v) continue;
              if (arrive >= (v.cdEnd > t ? v.cdEnd : t) - 40) continue;
              const sdC = dangerAt(g.x, g.y);
              if (!(sdC > arrive + cdK + cdRef * 0.22)) continue;
              const scC = sqScore(g.x, g.y, true) + 3000 + V[v.type] * ev(v.type, v.star);
              if (scC > bestS) { bestS = scC; bx = g.x; by = g.y; }
              continue;
            }
            if (g.kind !== 'move') continue;
            const sd = dangerAt(g.x, g.y);
            if (!urgent && !(sd > arrive + cdK + cdRef * 0.22)) continue;  // 落地即死不挪
            const sc = sqScore(g.x, g.y, true);
            if (sc > bestS) { bestS = sc; bx = g.x; by = g.y; }
          }
          const need = urgent ? -800 : 250;                 // 早一步挪，别等被围死
          if (bx >= 0 && bestS > stayS + need && canStart(1)) {
            out.push({ id: king.id, x: bx, y: by, append: false });
            usedW += 1; kMoved = true; usedIds.add(king.id);
            usedDst.add(bx + ',' + by);
          }
        }
      }

      /* ---------- 名额分配 ---------- */
      for (let i = 0; i < cands.length; i++) {
        const c = cands[i];
        if (usedIds.has(c.p.id)) continue;
        const dk = c.x + ',' + c.y;
        if (usedDst.has(dk)) continue;                 // 同格双指令会互相堵
        if (!canStart(c.w)) continue;
        usedIds.add(c.p.id);
        usedDst.add(dk);
        usedW += c.w;
        out.push({ id: c.p.id, x: c.x, y: c.y, append: false });
        if (out.length >= 8) break;
      }
      return out;
    }
  };
};
