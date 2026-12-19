/* ============================================================================
   混元4 —— 即时象棋 bot
   ----------------------------------------------------------------------------
   核心思路：**运动即护甲**。
   在这款游戏里，正在移动的棋子不可被吃、不阻挡、不可做炮架；唯一的破绽期是
   「落地之后的冷却」。所以整局的目标只有三件事：

     1. 让自己的高价值子（车/马/炮）尽量处于「动向已经排定」的状态；
     2. 只在「落地到下次能走」这段时间里敌人够不到我的地方落脚；
     3. 抓敌人冷却期捞实质收益（吃子是其次，活下来才是本钱）。

   为了不被某一套固定物理常数锁死，所有耗时都从 api.cfg / api.rate 现算，
   敌人那一侧的倍率也由公开信息（谁的静止子在谁的九宫里）推出来。
   ========================================================================== */

module.exports = function makeBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const TS = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const INF = 1e9;
  const REACT = 260;      // 假设对手从我下令到起步的反应延迟
  const LAT = 260;        // 我自己的出手延迟

  return {
    interval: 200,

    onTurn(api) {
      try {
        return think(api);
      } catch (e) {
        return [];
      }
    }
  };

  /* ---------------------------------------------------------------- 主流程 */
  function think(api) {
    const t = api.t;
    const cfg = api.cfg;
    const moveMs = cfg.moveMs;
    const cdRatio = cfg.cdRatio;
    const maxMov = cfg.maxMov || 3;
    const shotSpeed = cfg.shotSpeed || 2.5;

    const myB = api.bonds();
    const MR = {};
    for (const ty of TS) MR[ty] = api.rate(ty);
    const myStep = ty => moveMs * MR[ty].spd;
    const myCd = ty => moveMs * cdRatio * MR[ty].cd;

    /* ---- 敌方九宫羁绊（公开信息：静止的某类敌子在不在它自己的九宫） ---- */
    const fb = { A: false, E: false, R: false, H: false, C: false };
    for (const q of api.pieces) {
      if (q.side !== FOE || q.moving) continue;
      if (!(q.type in fb)) continue;
      if (inPal(FOE, q.x, q.y)) fb[q.type] = true;
    }
    const baseTy = cfg.types;
    const bondESpd = cfg.bondESpd == null ? 0.70 : cfg.bondESpd;
    const foeRate = ty => {
      if (ty === 'R' || ty === 'H') {
        if (fb.H) return ty === 'R' ? baseTy.H : baseTy.R;
      }
      if (ty === 'E' && fb.E) return { spd: bondESpd, cd: baseTy.E.cd };
      return baseTy[ty];
    };
    const foeStep = ty => moveMs * foeRate(ty).spd;
    const foeCd = ty => moveMs * cdRatio * foeRate(ty).cd;

    const mine = api.mine();
    const foes = api.foes();
    const foeKing = foes.find(q => q.type === 'K') || null;

    /* ---- 并发：算了边界黑白名单，只能数正在移动的己方棋子 ---- */
    let moving = 0;
    for (const p of mine) if (p.moving) moving++;
    let slots = maxMov - moving;
    if (slots < 0) slots = 0;
    if (!slots) return [];

    /* ---- 敌 RAID 表：每个敌子打某个格子要多久 ---- */
    function strikeTime(e, x, y) {
      const ex = e.moving ? e.moving.x : e.x;
      const ey = e.moving ? e.moving.y : e.y;
      const dx = x - ex, dy = y - ey;
      const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
      const d = foeStep(e.type);
      let travel = INF;
      const aligned = (ax === 0) !== (ay === 0);

      switch (e.type) {
        case 'R':
          if (aligned && clearBetween(ex, ey, x, y)) travel = (ax + ay) * d;
          break;
        case 'C': {
          if (!aligned) break;
          const n = countBetween(ex, ey, x, y);
          if (n !== (fb.C ? 0 : 1)) break;
          if (!e.ammo) break;
          travel = (ax + ay) * d / shotSpeed;
          break;
        }
        case 'H': {
          if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) break;
          const lg = ax === 1
            ? { x: ex, y: ey + (dy > 0 ? 1 : -1) }
            : { x: ex + (dx > 0 ? 1 : -1), y: ey };
          if (api.at(lg.x, lg.y)) break;
          travel = 2 * d;
          break;
        }
        case 'E': {
          const n = e.star + 1;
          if (ax !== n || ay !== n) break;
          if (e.star < 2) {
            const over = FOE === 'r' ? (y < 5) : (y > 4);
            if (over) break;
          }
          let blocked = false;
          const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1;
          for (let k = 1; k < n; k++) {
            if (api.at(ex + sx * k, ey + sy * k)) { blocked = true; break; }
          }
          if (!blocked) travel = n * d;
          break;
        }
        case 'A':
          if (ax === 1 && ay === 1 && inPal(FOE, x, y)) travel = d;
          break;
        case 'K':
          if (ax + ay === 1 && inPal(FOE, x, y)) travel = d;
          break;
        case 'S': {
          const fwd = FOE === 'r' ? -1 : 1;
          const crossed = FOE === 'r' ? (ey <= 4) : (ey >= 5);
          if ((ax === 0 && dy === fwd) || (ay === 0 && ax === 1 && crossed)) travel = d;
          break;
        }
      }
      if (travel >= INF) return INF;
      const from = e.moving
        ? e.moving.t1 + foeCd(e.type) * 0.5
        : (t > e.cdEnd ? t : e.cdEnd);
      return from + REACT + travel;
    }

    function countBetween(ax, ay, bx, by) {
      let n = 0;
      if (ax === bx) {
        const s = by > ay ? 1 : -1;
        for (let y = ay + s; y !== by; y += s) if (api.at(ax, y)) n++;
      } else {
        const s = bx > ax ? 1 : -1;
        for (let x = ax + s; x !== bx; x += s) if (api.at(x, ay)) n++;
      }
      return n;
    }
    function clearBetween(ax, ay, bx, by) {
      return countBetween(ax, ay, bx, by) === 0;
    }

    /* 我在 [arrive, arrive+dur] 这段站在 (x,y) 上的危险度：0 安全，1 大概率被吃 */
    function hazard(x, y, arrive, dur) {
      const leave = arrive + dur;
      let worst = 0;
      for (const e of foes) {
        if (e.side === SIDE) continue;
        const st = strikeTime(e, x, y);
        if (st >= INF) continue;
        if (st < arrive - 500) continue;          // 它先到 —— 那是我吃它，不是它吃我
        let r = 0;
        if (st <= leave - 200) r = 1;
        else if (st <= leave + (leave - arrive) * 0.5) r = 0.5;
        else r = 0;
        if (r > worst) worst = r;
      }
      return worst;
    }

    /* 站着不动的暴露窗口：保守估计要等到下一次走完整回合才可能挪窝 */
    function stayRisk(p) {
      const cyc = myCd(p.type) + myStep(p.type);
      return hazard(p.x, p.y, t, cyc * 0.55);
    }

    /* ---- 行棋：走到目标要多久 ---- */
    function legTiles(ty, ax, ay, bx, by) {
      const dx = bx - ax, dy = by - ay;
      const ax2 = dx < 0 ? -dx : dx, ay2 = dy < 0 ? -dy : dy;
      if (ty === 'H') return 2;
      if (ty === 'E') return ax2 > ay2 ? ax2 : ay2;
      return ax2 + ay2;
    }

    /* ---- 局面性收益 ---- */
    const AW = { R: 5, H: 5, C: 3, E: 1.5, A: 0, K: 0, S: 2 };
    function shape(p, x, y) {
      const ty = p.type;
      if (ty === 'A' || ty === 'K') return -8;          // 士留在宫里守替死，将别乱跑
      if (ty === 'S') {
        const fwd = SIDE === 'r' ? (p.y - y) : (y - p.y);
        let s = fwd === 1 ? 16 : (fwd === 0 ? 2 : -10);
        if (fwd === 0) {
          const crossed = SIDE === 'r' ? p.y <= 4 : p.y >= 5;
          if (crossed) s += 3;
        }
        return s;
      }
      let s = 0;
      if (foeKing) {
        const d0 = mhd(p.x, p.y, foeKing.x, foeKing.y);
        const d1 = mhd(x, y, foeKing.x, foeKing.y);
        s += (d0 - d1) * (AW[ty] || 0);
      }
      s += (3.5 - (x > 4 ? x - 4 : 4 - x)) * 0.9;
      for (const q of foes) {
        if (q.moving) continue;
        const vv = api.value(q.type, q.star);
        if (vv < 380) continue;                          // 只盯车马炮
        const d0 = mhd(p.x, p.y, q.x, q.y);
        if (d0 > 6) continue;
        const d1 = mhd(x, y, q.x, q.y);
        s += (d0 - d1) * 2.2;
      }
      return s;
    }

    /* ---- 给每个能动的子挑一条最好的出路 ---- */
    /* 士是将的替死护盾；丢干净了将就裸奔，所以它的"身价"随剩余数量暴涨 */
    let guards = 0;
    for (const q of mine) if (q.type === 'A') guards++;
    const guardVal = guards >= 2 ? 650 : (guards === 1 ? 2600 : 0);

    const cands = [];
    for (const p of mine) {
      if (p.moving || p.busy || p.q) continue;
      if (t < p.cdEnd) continue;
      const myVal = api.value(p.type, p.star);
      let riskVal = myVal;
      if (p.type === 'A') riskVal = guardVal;
      else if (p.type === 'K') riskVal = myB.A ? (guards >= 2 ? 400 : 3000) : 100000;
      const cdDur = myCd(p.type);
      const homeBody = (p.type === 'A' || p.type === 'K');

      /* 站着不动的代价 */
      const stayHaz = stayRisk(p);
      const stayScore = -stayHaz * riskVal * 0.85;

      let best = null;
      for (const g of api.legal(p.id)) {
        const x = g.x, y = g.y;
        let sc = 0;
        let travel = 0;
        let urgent = false;

        if (g.kind === 'cap') {
          const v = api.at(x, y);
          if (!v || v.side === SIDE) continue;
          travel = legTiles(p.type, p.x, p.y, x, y) * myStep(p.type);
          const stuck = (v.cdEnd - t) >= travel + LAT;
          let gain = api.value(v.type, v.star);
          if (v.type === 'K') gain = fb.A ? 240 : 100000;   // 有士在，杀了将被士顶掉
          sc += gain * (stuck ? 1.0 : 0.35);
          urgent = true;
        } else if (g.kind === 'fire' || g.kind === 'shoot') {
          if (!p.ammo) continue;
          const v = api.at(x, y);
          if (!v || v.side === SIDE) continue;
          const flight = mhd(p.x, p.y, x, y) * myStep('C') / shotSpeed;
          const stuck = (v.cdEnd - t) >= flight + LAT;
          let gain = api.value(v.type, v.star);
          if (v.type === 'K') gain = fb.A ? 240 : 100000;
          sc += gain * (stuck ? 1.05 : 0.35);
        } else if (g.kind === 'merge') {
          sc += api.value('E', p.star + 1) - api.value('E', p.star) - 60;
          urgent = true;
        } else {
          if (!p.ammo && p.type === 'C') {
            /* 没弹的炮：回炮位装填快三倍 */
            const pads = api.pads(p.side);
            let a = INF, b = INF;
            for (const q of pads) {
              const da = mhd(p.x, p.y, q.x, q.y);
              const db = mhd(x, y, q.x, q.y);
              if (da < a) a = da;
              if (db < b) b = db;
            }
            if (a < INF) sc += (a - b) * 30;
          }
          sc += shape(p, x, y);
        }

        travel = legTiles(p.type, p.x, p.y, x, y) * myStep(p.type);
        const shooting = (g.kind === 'fire' || g.kind === 'shoot');
        const hz = shooting
          ? hazard(p.x, p.y, t, cdDur)               // 开炮时我原地不动
          : hazard(x, y, t + travel, cdDur);
        sc -= hz * riskVal * 0.8;
        sc += api.rnd() * 0.4;                        // 打散同分，避免自锁
        if (stayHaz - hz >= 0.4) urgent = true;       // 逃命也算必须处理的事

        if (!best || sc > best.s) best = { s: sc, x, y, urgent, travel, hz };
      }

      if (!best) continue;
      /* 士/将：没有实质收益、又没被盯上，就老老实实待在宫里——
         九宫里还站着一个士，将就还有替死；自己走出去反而撞进别人的对撞。 */
      if (homeBody && best.s <= 200 && stayHaz < 0.5) continue;
      const delta = best.s - stayScore;
      cands.push({ id: p.id, x: best.x, y: best.y, s: delta, urgent: best.urgent });
    }

    if (!cands.length) return [];
    cands.sort((a, b) => b.s - a.s);

    /* 先满足「必须动」的，剩下的名额再用来扩张，并留一个应急位 */
    const out = [];
    const used = {};
    const budget = slots;
    for (const c of cands) {
      if (out.length >= budget) break;
      if (!c.urgent) continue;
      if (used[c.id]) continue;
      used[c.id] = 1;
      out.push({ id: c.id, x: c.x, y: c.y });
    }
    const extra = Math.max(0, slots - 1 - out.length);
    if (extra) {
      let n = 0;
      for (const c of cands) {
        if (n >= extra) break;
        if (used[c.id]) continue;
        used[c.id] = 1;
        out.push({ id: c.id, x: c.x, y: c.y });
        n++;
      }
    }
    return out.slice(0, 16);

    function mhd(a, b, c, d) {
      return (a > c ? a - c : c - a) + (b > d ? b - d : d - b);
    }
  }

  /* ------------------------------------------------------------- 九宫判定 */
  function inPal(side, x, y) {
    if (x < 3 || x > 5) return false;
    return side === 'r' ? (y >= 7 && y <= 9) : (y >= 0 && y <= 2);
  }
};
