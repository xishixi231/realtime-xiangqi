/* ============================================================================
 * 小米 · 即时象棋 AI（原创实现，非基准代码搬运）
 *
 * 设计要点（对应 RULES.md 的三条核心机制）：
 *   1. 移动中不可被吃 ⇒ 冷却窗口是唯一破绽。一切落点都按
 *      "落地→冷却结束" 的时间窗，与敌人行军时间做竞速折算。
 *   2. 并发上限 3 ⇒ 全部占满，冷却中的子提前排令、到点即出发。
 *   3. 兵种速度差异 ⇒ 用 api.rate / cfg.types 的真实倍率算 ETA。
 *   另外：炮弹飞来优先躲；象合并升星；将的九宫羁绊（尤其士·替死）
 *   进入"能不能真赢"的评估；领先时避战保子力（终局按子力裁决）。
 * ========================================================================== */

module.exports = function miBot(ctx) {
  const MY = ctx.side === 'b' ? 'b' : 'r';
  const FOE = MY === 'r' ? 'b' : 'r';
  const FWD = MY === 'r' ? -1 : 1;                 // 兵前进方向
  const MY_PAL_Y0 = MY === 'r' ? 7 : 0;            // 己方九宫 y 下界
  const MY_PAL_Y1 = MY === 'r' ? 9 : 2;
  const FOE_PAL_Y0 = FOE === 'r' ? 7 : 0;
  const FOE_PAL_Y1 = FOE === 'r' ? 9 : 2;

  /* 棋子价值（与 RULES.md 一致，本地缓存避免反复调 api.value） */
  const VAL = { K: 100000, R: 900, C: 450, H: 400, E: 200, A: 200, S: 100 };

  /* 同局内记忆：上一次给某子下的目的地，用来压住来回晃 */
  const lastDest = new Map();

  function pieceVal(p) {
    if (p.type === 'E' && p.star > 1) {
      return Math.round(VAL.E * (p.star === 2 ? 2.6 : 6));
    }
    return VAL[p.type] || 100;
  }

  function inMyPalace(x, y) {
    return x >= 3 && x <= 5 && y >= MY_PAL_Y0 && y <= MY_PAL_Y1;
  }
  function inFoePalace(x, y) {
    return x >= 3 && x <= 5 && y >= FOE_PAL_Y0 && y <= FOE_PAL_Y1;
  }

  /* 粗略腿数：车/炮按曼哈顿理想路径，马固定两段，象按斜滑格数，其余一步 */
  function legCount(tp, x0, y0, x1, y1) {
    const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
    if (tp === 'H') return 2;
    if (tp === 'E') return Math.max(dx, dy) || 1;
    return (dx + dy) || 1;
  }

  return {
    interval: 400,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const mine = api.mine();
      const foes = api.foes();
      const myKing = mine.find(p => p.type === 'K');
      const foeKing = foes.find(p => p.type === 'K');

      /* ---------------- 子力与阶段 ---------------- */
      let myMat = 0, foeMat = 0;
      for (const p of mine) if (p.type !== 'K') myMat += pieceVal(p);
      for (const p of foes) if (p.type !== 'K') foeMat += pieceVal(p);
      const matDiff = myMat - foeMat;
      const endgame = (mine.length + foes.length) <= 12;

      /* ---------------- 双方节奏表 ---------------- */
      const myLegMs = {}, myCdMs = {}, foeLegMs = {}, foeCdMs = {};
      for (const tp of ['R', 'H', 'C', 'E', 'A', 'K', 'S']) {
        const r = api.rate(tp);                     // 己方含羁绊修正
        myLegMs[tp] = cfg.moveMs * r.spd;
        myCdMs[tp] = cfg.moveMs * cfg.cdRatio * r.cd;
        const b = cfg.types[tp];                    // 敌方按基表（够用）
        foeLegMs[tp] = cfg.moveMs * b.spd;
        foeCdMs[tp] = cfg.moveMs * cfg.cdRatio * b.cd;
      }

      /* ---------------- 敌方"此刻能吃到"的格 ---------------- */
      const k2 = (x, y) => x + ',' + y;
      const threatNow = new Map();                  // "x,y" -> 敌子数量
      for (const e of foes) {
        if (e.moving || e.busy) continue;
        const tg = api.legal(e.id);
        for (const g of tg) {
          if (g.kind === 'cap' || g.kind === 'fire' || g.kind === 'shoot') {
            const k = k2(g.x, g.y);
            threatNow.set(k, (threatNow.get(k) || 0) + 1);
          }
        }
      }

      /* ---------------- 飞向己方的炮弹 ---------------- */
      const shellSoon = new Map();                  // "x,y" -> 命中时刻
      for (const s of api.shots) {
        if (s.side === MY) continue;
        const k = k2(s.x, s.y);
        const prev = shellSoon.get(k);
        if (prev == null || s.t1 < prev) shellSoon.set(k, s.t1);
      }

      /* ---------------- 敌方是否有士·替死（决定吃将是不是真赢） ---------------- */
      const foeShielded = foes.some(
        f => f.type === 'A' && !f.moving && inFoePalace(f.x, f.y)
      );

      /* ---------------- 敌子到达某格的时刻估计 ---------------- */
      function foeArrive(e, gx, gy) {
        /* 正在移向该格：落地那一刻就能吃，用 t1 */
        if (e.moving && e.moving.x === gx && e.moving.y === gy) return e.moving.t1;
        let ox = e.x, oy = e.y, freeAt = t;
        if (e.moving) {
          ox = e.moving.x; oy = e.moving.y;
          freeAt = e.moving.t1 + foeCdMs[e.type];
        } else if (t < e.cdEnd) {
          freeAt = e.cdEnd;
        }
        return freeAt + legCount(e.type, ox, oy, gx, gy) * foeLegMs[e.type];
      }

      /* 我的某格最近的敌方威胁到达时刻（估个下界，用来判断"能不能继续闲着"） */
      function heatAt(x, y) {
        let best = Infinity;
        for (const e of foes) {
          const a = foeArrive(e, x, y);
          if (a < best) best = a;
        }
        return best;
      }

      /* 九宫附近的入侵者：分数要往"拦截/吃掉它"倾斜 */
      const intruders = [];
      for (const e of foes) {
        const pd = Math.abs(e.x - 4) + Math.abs(e.y - (MY === 'r' ? 8 : 1));
        if (pd <= 6 && e.type !== 'S') intruders.push({ e, pd });
      }

      /* 我的将是否正被瞄准（决定全队转入防守） */
      const kingHot = !!myKing && (
        threatNow.has(k2(myKing.x, myKing.y)) ||
        shellSoon.has(k2(myKing.x, myKing.y)) ||
        heatAt(myKing.x, myKing.y) - t < 6000
      );

      /* ---------------- 候选动作收集 ---------------- */
      const moversNow = mine.reduce((n, p) => n + (p.moving ? 1 : 0), 0);
      const slotBudget = Math.max(1, (cfg.maxMov || 3) - moversNow + 1);
      const cands = [];

      for (const p of mine) {
        if (p.moving || p.busy || p.q) continue;    // 忙的/已有计划的不插手
        const ready = t >= p.cdEnd;
        const hereHot = threatNow.has(k2(p.x, p.y));
        const shellHere = shellSoon.has(k2(p.x, p.y));
        /* 有人正在朝我逼近（未必已进攻击几何）也算挨打 */
        const hereHeat = heatAt(p.x, p.y) - t < (ready ? 3500 : 2500);
        const pressed = hereHot || shellHere || hereHeat;
        /* 冷却中的子：只在"快好了"或"正挨打"时提前排令 */
        if (!ready && !pressed && (p.cdEnd - t) > 700) continue;

        const tg = api.legal(p.id);
        if (!tg.length) continue;

        const meV = pieceVal(p);
        const startAt = ready ? t : p.cdEnd;
        const isKing = p.type === 'K';

        /* 将在安全时不出动 */
        if (isKing && !pressed) continue;

        let best = null, bestS = -Infinity;

        for (const g of tg) {
          const gx = g.x, gy = g.y;
          const ranged = (g.kind === 'fire' || g.kind === 'shoot');
          if (ranged && !p.ammo) continue;

          const moveMs = legCount(p.type, p.x, p.y, gx, gy) * myLegMs[p.type];
          const landT = startAt + moveMs;
          const freeT = landT + myCdMs[p.type];     // 落地后重新可动的时刻

          let s = 0;
          let hitId = -1;                           // 被吃的子（风险评估要跳过它）

          /* ---- 收益端 ---- */
          if (g.kind === 'cap' || ranged) {
            const victim = api.at(gx, gy);
            if (!victim) continue;
            hitId = victim.id;
            const vV = pieceVal(victim);
            if (victim.type === 'K') {
              s += foeShielded ? 900 : 60000;
            } else {
              s += vV * (g.kind === 'cap' ? 1.15 : 1.5);
            }
            /* 炮击打"冷却中动不了"的子，几乎必中 */
            if (ranged && !victim.moving && victim.cdEnd > t) s += vV * 0.35;
            /* 打掉逼近九宫的入侵者：等于给将续命 */
            for (const it of intruders) {
              if (it.e.id === victim.id) {
                s += it.e.type === 'K' ? 0 : (260 + (6 - it.pd) * 55);
                break;
              }
            }
          } else if (g.kind === 'merge') {
            const nextV = Math.round(VAL.E * (p.star === 1 ? 2.6 : 6));
            s += (nextV - meV) * 0.55;
          } else {
            s += 2;
          }

          /* ---- 风险端：冷却窗口内敌人能否赶到落点 ---- */
          if (!ranged) {
            let recapture = 0, racers = 0;
            for (const e of foes) {
              if (e.id === hitId) continue;          // 被吃的子不会反吃
              if (foeArrive(e, gx, gy) <= freeT + 250) {
                racers++;
                /* 能白吃就会吃：按"我被换掉"折算 */
                recapture = Math.max(recapture, meV);
              }
            }
            if (racers > 0) {
              const exchange = (g.kind === 'cap' || g.kind === 'merge');
              s -= recapture * (exchange ? 0.85 : 1.15) + racers * 30;
            } else {
              s += 14;
            }
            if (threatNow.has(k2(gx, gy))) s -= meV * 0.5;
            if (matDiff > 400) s -= recapture * 0.25;   // 领先再避一层战
          }

          /* ---- 将：只谈安全，不谈进取 ---- */
          if (isKing) {
            s = 0;
            let racers = 0;
            for (const e of foes) if (foeArrive(e, gx, gy) <= freeT + 250) racers++;
            if (hereHot) s += 3500;
            if (shellHere) s += 30000;
            if (threatNow.has(k2(gx, gy))) s -= 9000;
            s -= racers * 6500;
            s += (2 - Math.abs(gx - 4)) * 25;
            for (const q of mine) {
              if (q.type === 'A' && Math.abs(q.x - gx) + Math.abs(q.y - gy) <= 2) s += 45;
            }
            const ld = lastDest.get(p.id);
            if (ld && ld.x === gx && ld.y === gy) s -= 150;
          } else {
            /* ---- 逃生：正被瞄着 / 炮弹飞来 ---- */
            if (hereHot) s += meV * 0.5;
            if (shellHere) s += meV * 2.2;

            /* ---- 进攻：朝敌将压上 ---- */
            if (foeKing && p.type !== 'A') {
              const d0 = Math.abs(p.x - foeKing.x) + Math.abs(p.y - foeKing.y);
              const d1 = Math.abs(gx - foeKing.x) + Math.abs(gy - foeKing.y);
              let press = endgame ? 7 : 4;
              if (matDiff < -250) press += 3;
              if (matDiff > 400) press *= 0.45;
              if (kingHot) press *= 0.5;
              s += (d0 - d1) * press;
              if ((p.type === 'R' || p.type === 'H' || p.type === 'C') && d1 <= 3) s += 45;
            }

            /* ---- 防守：九宫吃紧时回身拦截入侵者 ---- */
            if (intruders.length) {
              let ni = null, nd = Infinity;
              for (const it of intruders) {
                const d = Math.abs(p.x - it.e.x) + Math.abs(p.y - it.e.y);
                if (d < nd) { nd = d; ni = it; }
              }
              if (ni) {
                const d0 = Math.abs(p.x - ni.e.x) + Math.abs(p.y - ni.e.y);
                const d1 = Math.abs(gx - ni.e.x) + Math.abs(gy - ni.e.y);
                const homeRow = MY === 'r' ? 9 : 0;
                const pHome = Math.abs(p.y - homeRow), gHome = Math.abs(gy - homeRow);
                const guardW = kingHot ? 8 : (pHome <= 5 ? 4 : 0);
                s += (d0 - d1) * guardW;
                if (!kingHot && pHome > 5 && gHome < pHome) s += (pHome - gHome) * 1.2;
              }
            }
          }

          /* ---- 兵：过河与推进 ---- */
          if (p.type === 'S') {
            const wasOver = MY === 'r' ? p.y <= 4 : p.y >= 5;
            const nowOver = MY === 'r' ? gy <= 4 : gy >= 5;
            if (!wasOver && nowOver) s += 85;
            if (gy === p.y + FWD) s += 15;
            if (wasOver && gx !== p.x) s += 12;
          }

          /* ---- 炮：没弹药回炮位装填 ---- */
          if (p.type === 'C' && !p.ammo && !ranged) {
            const pads = api.pads(MY);
            const onPad = pads.some(q => q.x === p.x && q.y === p.y);
            if (onPad) {
              s -= 130;                       // 在炮位就蹲着装填
            } else {
              const d0 = Math.min(...pads.map(q => Math.abs(p.x - q.x) + Math.abs(p.y - q.y)));
              const d1 = Math.min(...pads.map(q => Math.abs(gx - q.x) + Math.abs(gy - q.y)));
              s += (d0 - d1) * 32;
            }
          }

          /* ---- 象：1 星守家，站住羁绊位 ---- */
          if (p.type === 'E' && p.star === 1 && !isKing) {
            const homeRow = MY === 'r' ? 9 : 0;
            s += (Math.abs(p.y - homeRow) - Math.abs(gy - homeRow)) * 2.5;
          }

          /* ---- 士：贴着将、占住宫心 ---- */
          if (p.type === 'A') {
            s += (2 - Math.abs(gx - 4)) * 6;
            if (myKing) {
              const d0 = Math.abs(p.x - myKing.x) + Math.abs(p.y - myKing.y);
              const d1 = Math.abs(gx - myKing.x) + Math.abs(gy - myKing.y);
              s += (d0 - d1) * 3;
            }
          }

          /* ---- 反复横跳抑制 ---- */
          const ld = lastDest.get(p.id);
          if (ld && ld.x === gx && ld.y === gy) s -= 30;

          if (s > bestS) {
            bestS = s;
            best = { id: p.id, x: gx, y: gy, s };
          }
        }

        if (!best) continue;
        /* 安全的子只做正收益动作；挨打的子只要能动就得动 */
        if (!pressed && bestS < 6) continue;
        cands.push(best);
      }

      /* ---------------- 下令：按分数取前几名 ---------------- */
      cands.sort((a, b) => b.s - a.s);
      const out = [];
      const used = new Set();
      for (const c of cands) {
        if (used.has(c.id)) continue;
        used.add(c.id);
        out.push({ id: c.id, x: c.x, y: c.y, append: false });
        lastDest.set(c.id, { x: c.x, y: c.y });
        if (out.length >= slotBudget) break;
      }
      return out;
    }
  };
};
