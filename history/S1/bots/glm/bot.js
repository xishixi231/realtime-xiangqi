/* ============================================================================
   glm —— 时间窗猎手
   ----------------------------------------------------------------------------
   这个游戏只有一条铁律：移动中的子不可被吃，静止 + 冷却是唯一的破绽。
   所以整套打法围绕"窗口"展开：

   1. 击杀窗口 = 敌子落地后的冷却期（它动不了），或被彻底堵死（legal 为空）。
      对每个目标用行军时间 / 弹道时间精确卡窗口，窗外的不追，窗内的必吃。
   2. 落点安全闸：每个落点算"敌子最快多少毫秒后能吃到它"——
      含移动中的敌子（先落地再过来）、飞行中的炮弹、冷却剩余、炮的射击几何。
      必须大于"落地时刻 + 自身冷却"才算安全，否则不落。
   3. 炮弹不占移动名额（发射瞬间即释放），所以先发弹、再派攻击手。
   4. 象在自家半场双星汇合升星：400 的两只象换成 520 的一只，补位还会刷新，
      是纯子力生意——但只在汇合点足够安全时才飞。
   5. 子力领先进入收工模式：不做冒险交换、向九宫收缩，把领先带进 600s 裁决。
   ========================================================================== */
module.exports = function glmBot(ctx) {
  'use strict';
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const FWD = SIDE === 'r' ? -1 : 1;          // 兵前进方向（y 增量的符号）
  const HOME_ROW = SIDE === 'r' ? 9 : 0;
  const KING_CY = SIDE === 'r' ? 8 : 1;       // 己方九宫中心 y
  const PAL_Y0 = SIDE === 'r' ? 0 : 7;        // 敌方九宫起始 y（马的侧翼覆盖目标）
  const PAL_Y0_MY = SIDE === 'r' ? 7 : 0;     // 己方九宫起始 y

  const inPal = (x, y, s) => x >= 3 && x <= 5 &&
    (s === 'r' ? (y >= 7 && y <= 9) : (y >= 0 && y <= 2));
  const palDist = (x, y, s) => {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const y0 = s === 'r' ? 7 : 0, y1 = s === 'r' ? 9 : 2;
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  };
  const key = (x, y) => y * 9 + x;
  const BASE = { K: 1e6, R: 900, C: 450, H: 400, E: 200, A: 200, S: 100 };

  return {
    interval: 150,

    onTurn(api) {
      try { return think(api); } catch (e) { return []; }
    }
  };

  /* ================================ 主流程 ================================ */
  function think(api) {
    const t = api.t, cfg = api.cfg;
    const moveMs = cfg.moveMs, cdR = cfg.cdRatio;
    const mine = api.mine(), foes = api.foes();
    if (!mine.length || !foes.length) return [];
    const shots = api.shots || [];

    /* ---------- 基础表 ---------- */
    const occ = new Array(90).fill(null);
    for (const p of mine) if (!p.moving) occ[key(p.x, p.y)] = p;
    for (const f of foes) if (!f.moving) occ[key(f.x, f.y)] = f;

    const myBonds = api.bonds() || { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
    /* 敌方羁绊只能从可见事实推：静止在敌九宫内的兵种 */
    const fb = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
    for (const f of foes) {
      if (f.moving || !(f.type in fb)) continue;
      if (inPal(f.x, f.y, FOE)) {
        fb[f.type] = 1;
        if (f.type === 'E' && f.star > fb.EStar) fb.EStar = f.star;
      }
    }
    const TB = cfg.types;
    function foeRate(type) {
      const b = TB[type];
      if ((type === 'R' || type === 'H') && fb.H) return type === 'R' ? TB.H : TB.R;
      if (type === 'E' && fb.E) {
        const st = Math.max(1, Math.min(3, fb.EStar || 1));
        const arr = cfg.bondESpdByStar || [0.70, 0.70, 0.58, 0.46];
        return { spd: arr[st] != null ? arr[st] : 0.70, cd: b.cd };
      }
      return b;
    }
    const rate = type => api.rate(type) || TB[type];
    const flight = d => Math.max(1, d) * moveMs * 0.8 / (cfg.shotSpeed || 2.5);
    const myCdFor = p => moveMs * cdR * (rate(p.type).cd || 1);
    const myPerFor = p => moveMs * (rate(p.type).spd || 1);
    const val = p => api.value(p.type, p.star);

    function blockers(fx, fy, tx, ty) {
      const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
      const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
      let x = fx + dx, y = fy + dy, n = 0, g = 0;
      while ((x !== tx || y !== ty) && g++ < 12) {
        if (occ[key(x, y)]) n++;
        x += dx; y += dy;
      }
      return n;
    }
    /* 兵种跨越 (dx,dy) 格差的行军耗时（粗几何，够用） */
    function walkMs(type, dx, dy, per, cdD) {
      const d = dx + dy;
      if (d === 0) return per;
      if (type === 'H') {
        if ((dx === 1 && dy === 2) || (dx === 2 && dy === 1)) return 2 * per;
        return 5 * per + cdD;   // 多跳：只有一跳内的马是真威胁，更远的按"懒得追"算
      }
      if (type === 'R' || type === 'C') {
        if (dx === 0 || dy === 0) return d * per;
        return d * per + cdD;
      }
      return d * per;
    }
    /* 敌子最快多少毫秒（绝对时刻，≥ fromT）后能吃到静止在 (gx,gy) 的东西 */
    function foeArrival(gx, gy, fromT, excludeId) {
      let best = 1e9;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.id === excludeId) continue;
        let e = 1e9;
        if (f.moving) {
          const mx = f.moving.x, my = f.moving.y;
          if (mx === gx && my === gy) {
            /* 它正飞向这一格：它后落地就会吃掉先落地的我 */
            if (f.moving.t1 >= fromT - 1) e = f.moving.t1;
          } else {
            const r = foeRate(f.type);
            const per = moveMs * r.spd, cdD = moveMs * cdR * r.cd;
            const landT = Math.max(f.moving.t1, fromT);
            e = landT + cdD + walkMs(f.type, Math.abs(mx - gx), Math.abs(my - gy), per, cdD);
          }
        } else if (!f.busy) {
          const dx = Math.abs(f.x - gx), dy = Math.abs(f.y - gy);
          const r = foeRate(f.type);
          const per = moveMs * r.spd, cdD = moveMs * cdR * r.cd;
          const cdL = f.cdEnd > fromT ? f.cdEnd - fromT : 0;
          if (f.type === 'C' && f.ammo && (f.x === gx || f.y === gy)) {
            const b = blockers(f.x, f.y, gx, gy);
            if (b === 1 || (fb.C && b === 0)) e = cdL + flight(dx + dy);
            else e = cdL + walkMs('C', dx, dy, per, cdD);
          } else if (f.type === 'R' && (f.x === gx || f.y === gy) && blockers(f.x, f.y, gx, gy) === 0) {
            e = cdL + (dx + dy) * per;
          } else if (f.type === 'A' || f.type === 'K') {
            if (inPal(gx, gy, FOE)) {
              const d = dx + dy;
              e = cdL + d * per + Math.max(0, d - 1) * cdD;
            }
          } else if (f.type === 'E') {
            if (dx === dy && dx >= 1 && dx <= 4) e = cdL + dx * per;
          } else if (f.type === 'S') {
            /* 兵不能后退：只在前进侧/横线才算威胁 */
            const ok = (gy - f.y) * -FWD >= 0 || gy === f.y;
            if (ok && dx <= 1) e = cdL + (dx + dy) * per;
          } else {
            e = cdL + walkMs(f.type, dx, dy, per, cdD);
          }
        }
        if (e < best) best = e;
      }
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE || sh.x !== gx || sh.y !== gy) continue;
        if (sh.t1 >= fromT - 50) best = Math.min(best, Math.max(sh.t1, fromT));
      }
      return best;
    }

    /* ---------- 立即威胁图（静止且就绪的敌子） ---------- */
    const dangerMe = new Array(90).fill(null);
    for (const f of foes) {
      if (f.moving || f.busy || t < f.cdEnd) continue;
      for (const g of api.legal(f.id)) {
        if (g.kind !== 'cap' && g.kind !== 'fire' && g.kind !== 'shoot') continue;
        const k = key(g.x, g.y);
        if (!dangerMe[k] || BASE[f.type] < BASE[dangerMe[k].type]) dangerMe[k] = f;
      }
    }
    const shotAt = (x, y) => {
      let best = 1e9;
      for (const sh of shots) {
        if (sh.side !== FOE || sh.x !== x || sh.y !== y) continue;
        if (sh.t1 - t < best) best = sh.t1 - t;
      }
      return best;
    };

    /* ---------- 局势 ---------- */
    const kingMine = mine.find(p => p.type === 'K') || null;
    const kingFoe = foes.find(p => p.type === 'K') || null;
    let myMat = 0, foeMat = 0, myGuardsPal = 0;
    for (const p of mine) {
      if (p.type !== 'K') myMat += val(p);
      if (p.type === 'A' && !p.moving && inPal(p.x, p.y, SIDE)) myGuardsPal++;
    }
    for (const f of foes) if (f.type !== 'K') foeMat += val(f);
    const foeGuards = foes.filter(f => f.type === 'A').length;
    const maxMs = cfg.maxMs || 600000;
    const frac = t / maxMs;
    const lead = myMat - foeMat;
    const protect = lead > 0 &&
      (frac > 0.82 || (frac > 0.62 && lead >= 500) || (frac > 0.45 && lead >= 1100));
    const desperate = lead < -400 && frac > 0.7;
    let pushW = protect ? 0 : (desperate ? 26 : (lead < -150 ? 20 : 14));
    if (!protect && foeGuards === 0) pushW += 6;

    /* 入侵者：离我九宫最近的敌子 */
    let intruder = null, intruderD = 99;
    for (const f of foes) {
      const d = palDist(f.x, f.y, SIDE);
      if (d < intruderD) { intruderD = d; intruder = f; }
    }
    const defcon = intruderD <= 1 ? 2 : (intruderD <= 3 ? 1 : 0);

    /* ---------- 名额 ---------- */
    let movingNow = 0;
    for (const p of mine) if (p.moving) movingNow++;
    const maxMov = cfg.maxMov || 3;
    const slots = Math.max(0, maxMov - movingNow);
    const kingEta = kingMine ? foeArrival(kingMine.x, kingMine.y, t) : 1e9;
    const kingHot = kingMine && (kingEta < 12000 || defcon >= 2);
    let lim = slots - (kingHot && slots > 1 ? 1 : 0);
    if (lim < 0) lim = 0;

    const myIdle = mine.filter(p => !p.moving && !p.busy && !p.q && t >= p.cdEnd);
    const orders = [];
    const usedId = new Set();
    const deadTarget = new Set();
    const issue = (p, g) => {
      if (usedId.has(p.id)) return false;
      usedId.add(p.id);
      orders.push({ id: p.id, x: g.x, y: g.y, append: false });
      return true;
    };
    const travelOf = (p, g) => {
      const per = myPerFor(p);
      const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
      if (p.type === 'R' || p.type === 'C') return (dx + dy) * per;
      if (p.type === 'H') return 2 * per;
      if (p.type === 'E') return dx * per;
      return per;
    };

    /* ================= 1. 炮击（最先发；发射不占移动名额） ================= */
    if (slots >= 1) {
      const shotCands = [];
      for (const c of myIdle) {
        if (c.type !== 'C' || !c.ammo) continue;
        let best = null;
        for (const g of api.legal(c.id)) {
          if (g.kind !== 'fire' && g.kind !== 'shoot') continue;
          const v = api.at(g.x, g.y);
          if (!v || v.side === SIDE || deadTarget.has(v.id)) continue;
          const fl = flight(Math.abs(g.x - c.x) + Math.abs(g.y - c.y));
          const win = (v.cdEnd > t ? v.cdEnd - t : -1) + (v.q > 0 ? 40 : 320);
          const duck = api.legal(v.id).length === 0;
          if (!(duck ? (fl < 6000) : (win > fl + 80))) continue;
          if (BASE[v.type] < 200 && palDist(v.x, v.y, SIDE) > 2) continue;
          const s = val(v) +
            (v.type === 'A' && inPal(v.x, v.y, FOE) ? 450 : 0) +
            (v.type === 'C' ? 220 : 0) +
            (palDist(v.x, v.y, SIDE) <= 2 ? 700 : 0) +
            Math.min(300, (win - fl) * 0.12);
          if (!best || s > best.s) best = { g, v, s };
        }
        if (best) shotCands.push({ c, best });
      }
      shotCands.sort((a, b) => b.best.s - a.best.s);
      for (const sc of shotCands) {
        if (usedId.has(sc.c.id)) continue;
        usedId.add(sc.c.id);
        deadTarget.add(sc.best.v.id);
        orders.push({ id: sc.c.id, x: sc.best.g.x, y: sc.best.g.y, append: false });
      }
    }

    /* ================= 2. 将的走位 ================= */
    if (kingMine && !kingMine.moving && !kingMine.q && t >= kingMine.cdEnd) {
      const k = kingMine;
      const perK = myPerFor(k), cdK = myCdFor(k);
      const cur = Math.min(foeArrival(k.x, k.y, t), t + shotAt(k.x, k.y));
      const rush = foes.some(f => f.moving && f.moving.x === k.x && f.moving.y === k.y);
      /* kReact 放宽到 13s：炮弹飞行可以到 11s+，将不能等"挨打前一秒"才动——
         一被命中就要烧掉一只士。只要落脚点更安全，早走不吃亏。 */
      let kReact = myGuardsPal > 0 ? 13000 : 16000;
      if (protect) kReact += 2000;
      if (cur < kReact || rush) {
        let bestG = null, bestS = cur;
        for (const g of api.legal(k.id)) {
          let s;
          if (g.kind === 'cap') {
            const v = api.at(g.x, g.y);
            if (!v) continue;
            const arr = foeArrival(g.x, g.y, t + perK, v.id);
            if (arr < t + perK + cdK + 400) continue;
            s = 4000 + val(v) + (palDist(v.x, v.y, SIDE) <= 2 ? 2500 : 0);
          } else {
            const arr = foeArrival(g.x, g.y, t + perK);
            s = Math.min(arr, 26000);
            s -= (Math.abs(g.x - 4) + Math.abs(g.y - KING_CY)) * 260;
            /* 士贴身：替死鬼离将越近，转生点越可控 */
            let gn = 0;
            for (const q of mine) {
              if (q.type === 'A' && !q.moving &&
                  Math.abs(q.x - g.x) + Math.abs(q.y - g.y) <= 2) gn++;
            }
            s += gn * 260;
            /* 退路：九宫内还有几个安全邻格 */
            let mob = 0;
            const nd = [[1, 0], [-1, 0], [0, 1], [0, -1]];
            for (const d of nd) {
              const nx = g.x + d[0], ny = g.y + d[1];
              if (!inPal(nx, ny, SIDE) || occ[key(nx, ny)]) continue;
              if (foeArrival(nx, ny, t + perK * 2) < t + perK * 2 + cdK) continue;
              mob++;
            }
            s += mob * 330;
          }
          if (s > bestS + 900) { bestS = s; bestG = g; }
        }
        if (bestG) {
          issue(k, bestG);            // 将的逃命不占走位名额（kingHot 已预留）
          if (lim > 0) lim--;
        }
      }
    }

    /* ================= 3. 急救：当前可被吃 / 挨炮弹 / 有子冲着我来 ================= */
    for (const p of myIdle) {
      if (p.type === 'K' || usedId.has(p.id)) continue;
      const curK = key(p.x, p.y);
      const st = shotAt(p.x, p.y);
      const arrNow = foeArrival(p.x, p.y, t);
      const myCd = myCdFor(p);
      const valuable = val(p) >= 150;
      const fleeT = valuable ? myCd * 0.9 + 300 : myCd * 0.55 + 300;
      /* 敌子已经起步、目标就是我这格：它落地的瞬间我就死了（吃子=走上去），
         必须在它落地前离开——不管它还有多久到。 */
      const rushed = foes.some(f => f.moving && f.moving.x === p.x && f.moving.y === p.y);
      /* 威胁一律按"多久能吃到我"衡量（foeArrival 已含炮线/行军/冷却），
         不再看到 danger 就跳——远处的直线威胁有的是时间反应。 */
      const urgent = st < 2400 || rushed ||
        (arrNow < fleeT && (valuable || arrNow < 1500));
      if (!urgent) continue;
      let bg = null, bs = -1e9;
      for (const g of api.legal(p.id)) {
        if (g.kind !== 'move') continue;
        const travel = travelOf(p, g);
        const landT = t + travel;
        const arr = foeArrival(g.x, g.y, landT);
        let s = Math.min(arr, 30000) - travel * 0.12;
        if (dangerMe[key(g.x, g.y)]) s -= 60000;
        s -= (palDist(g.x, g.y, SIDE) - palDist(p.x, p.y, SIDE)) * 60;
        if (s > bs) { bs = s; bg = g; }
      }
      if (bg && bs > -1e8) {
        issue(p, bg);
        lim--;                      // 逃命优先于一切走位，名额可以透支（排队也比站着死强）
      }
    }

    /* ================= 4. 窗口击杀（走到敌子身上 / 吃掉它） ================= */
    const kills = [];
    for (const p of myIdle) {
      if (usedId.has(p.id) || p.type === 'K' || p.type === 'E') continue;
      const myCd = myCdFor(p);
      const threatened = dangerMe[key(p.x, p.y)];
      for (const g of api.legal(p.id)) {
        if (g.kind !== 'cap') continue;
        const v = api.at(g.x, g.y);
        if (!v || deadTarget.has(v.id)) continue;
        const travel = travelOf(p, g);
        const win = (v.cdEnd > t ? v.cdEnd - t : -1) + (v.q > 0 ? 40 : 320);
        const duck = api.legal(v.id).length === 0;
        if (!(duck || win > travel + 80)) continue;
        const landT = t + travel;
        const arr = foeArrival(g.x, g.y, landT, v.id);
        const caught = arr < landT + myCd + 160;
        const defd = palDist(v.x, v.y, SIDE) <= 2;
        let s = val(v) +
          (v.type === 'A' && inPal(v.x, v.y, FOE) ? 450 : 0) +
          (v.type === 'C' ? 220 : 0) +
          (palDist(v.x, v.y, SIDE) <= 2 ? 900 : 0);
        if (threatened && threatened.id === v.id) s += val(p) * 0.9;
        if (caught) {
          if (protect) continue;
          s -= val(p) + 120;
          if (v.type !== 'K' && !defd &&
              val(v) - val(p) < (desperate ? -350 : 150)) continue;
        }
        kills.push({ p, g, v, s });
      }
    }
    kills.sort((a, b) => b.s - a.s);
    const killedV = new Set();
    for (const k of kills) {
      if (lim <= 0) break;
      if (usedId.has(k.p.id) || killedV.has(k.v.id)) continue;
      if (issue(k.p, k.g)) { killedV.add(k.v.id); lim--; }
    }

    /* ================= 5. 双象汇合升星 ================= */
    if (lim >= 2) {
      const eles = myIdle.filter(p => p.type === 'E' && p.star < 3);
      if (eles.length >= 2) {
        const perE = myPerFor(eles[0]);
        const cdE = moveMs * cdR * rate('E').cd;
        let bestM = null;
        for (let i = 0; i < eles.length; i++) {
          for (let j = i + 1; j < eles.length; j++) {
            const a = eles[i], b = eles[j];
            if (a.star !== b.star) continue;
            for (const ga of api.legal(a.id)) {
              if (ga.kind !== 'move') continue;
              for (const gb of api.legal(b.id)) {
                if (gb.kind !== 'move') continue;
                if (gb.x !== ga.x || gb.y !== ga.y) continue;
                const na = Math.abs(ga.x - a.x), nb = Math.abs(gb.x - b.x);
                if (na !== nb) continue;       // 落地时刻不同，凑不进 600ms 汇合窗
                const dur = na * perE;
                const landT = t + dur;
                const arr = foeArrival(ga.x, ga.y, landT);
                if (arr < landT + cdE * 2 + 900) continue;
                const s = 320 - na * 30 + (protect ? 200 : 0);
                if (!bestM || s > bestM.s) bestM = { a, b, g: ga, s };
              }
            }
          }
        }
        if (bestM) {
          issue(bestM.a, bestM.g);
          issue(bestM.b, bestM.g);
          lim -= 2;
        }
      }
    }

    /* ================= 6. 将前屏障（敌炮瞄将的线） ================= */
    const screenCells = new Map();
    const keepCells = new Map();
    if (kingMine) {
      for (const f of foes) {
        if (f.type !== 'C' || f.moving || f.busy) continue;
        if (f.x !== kingMine.x && f.y !== kingMine.y) continue;
        const bl = blockers(f.x, f.y, kingMine.x, kingMine.y);
        if (bl >= 2) continue;
        const padF = (api.pads(FOE) || []).some(q => q.x === f.x && q.y === f.y);
        const reloadEst = f.ammo ? 0 : (padF ? cfg.reloadMs / 3 : cfg.reloadMs);
        const readyIn = Math.max(0, f.cdEnd - t) + (f.ammo ? 0 : reloadEst);
        if (readyIn > 9000) continue;
        const hot = f.ammo && f.cdEnd <= t + 600;
        const dx = f.x === kingMine.x ? 0 : (kingMine.x > f.x ? 1 : -1);
        const dy = f.y === kingMine.y ? 0 : (kingMine.y > f.y ? 1 : -1);
        let x = f.x + dx, y = f.y + dy, g = 0;
        while ((x !== kingMine.x || y !== kingMine.y) && g++ < 10) {
          const kk = key(x, y);
          const held = occ[kk];
          if (held && held.side === SIDE) keepCells.set(kk, 1);
          else if (!held) screenCells.set(kk, hot ? 2 : 1);
          x += dx; y += dy;
        }
      }
    }
    /* 热线（敌炮马上能开火且中间 ≤1 子）：就近派一个子去堵 */
    if (lim > 0 && kingMine) {
      let need = null;
      for (const [kk, lvl] of screenCells) {
        if (lvl < 2) continue;
        const gx = kk % 9, gy = (kk - gx) / 9;
        if (!need || lvl > need.lvl) need = { x: gx, y: gy, lvl };
      }
      if (need) {
        let bp = null, bg = null, bs = -1e9;
        for (const p of myIdle) {
          if (usedId.has(p.id) || p.type === 'K' || p.type === 'E' || p.type === 'A') continue;
          for (const g of api.legal(p.id)) {
            if (g.kind !== 'move' || g.x !== need.x || g.y !== need.y) continue;
            const landT = t + travelOf(p, g);
            if (foeArrival(g.x, g.y, landT) < landT + myCdFor(p) + 150) continue;
            const s = 5000 - (Math.abs(p.x - need.x) + Math.abs(p.y - need.y)) * 40 -
                      travelOf(p, g) * 0.05;
            if (s > bs) { bs = s; bp = p; bg = g; }
          }
        }
        if (bp && issue(bp, bg)) lim--;
      }
    }

    /* ================= 7. 常规走位（填剩余名额） ================= */
    /* 防务分配：
       · 家卫车 —— 离宫最近的车，守在宫外一圈，保证宫内处处在其射线上；
         入侵者落地的 4s 冷却窗口只有 1 格内的车和 ≤2 格的炮能惩罚，必须有人驻守。
       · 直射炮 —— 九宫里没有炮时，派离宫最近的一门炮进宫开「炮·直射」，
         全方炮获得零隔挡直射，专治贴脸蜂拥（相邻敌人普通炮打不着）。 */
    let homeRookId = -1, homeRookBest = 99;
    for (const p of mine) {
      if (p.type !== 'R' || p.moving) continue;
      const d = palDist(p.x, p.y, SIDE);
      if (d < homeRookBest) { homeRookBest = d; homeRookId = p.id; }
    }
    let bondCId = -1;
    if (!myBonds.C) {
      let bd = 99;
      for (const p of mine) {
        if (p.type !== 'C' || p.moving) continue;
        const d = palDist(p.x, p.y, SIDE);
        if (d < bd) { bd = d; bondCId = p.id; }
      }
    }
    const posMoves = [];
    const E_HOME_CELLS = SIDE === 'r'
      ? [{ x: 2, y: 9 }, { x: 6, y: 9 }]
      : [{ x: 2, y: 0 }, { x: 6, y: 0 }];
    /* 走位打分：对"合法落点"和"原地不动"用同一把尺子，
       只有比原地明显更好（+60）才值得动 —— 静止且安全的子不占名额、不可被吃。 */
    const scoreCell = (p, g, isStay) => {
      const myCd = myCdFor(p);
      const travel = isStay ? 0 : travelOf(p, g);
      const landT = t + travel;
      const arr = foeArrival(g.x, g.y, landT);
      const margin = p.type === 'S' ? Math.min(myCd, 1000)
                                    : myCd + (BASE[p.type] >= 400 ? 350 : 160);
      let s;
      if (arr < landT + margin) {
        if (!(p.type === 'S' && arr > landT + 900)) return null;   // 不安全：不去
        s = -2500;
      } else s = 0;
      if (!protect && kingFoe) {
        s += (Math.abs(p.x - kingFoe.x) + Math.abs(p.y - kingFoe.y) -
              Math.abs(g.x - kingFoe.x) - Math.abs(g.y - kingFoe.y)) * pushW;
      }
      if (protect) s -= palDist(g.x, g.y, SIDE) * 95;
      if (!isStay && keepCells.get(key(p.x, p.y))) s -= 700;       // 屏障位不轻易让
      if (intruder && defcon >= 1 && !protect &&
          Math.abs(p.x - intruder.x) + Math.abs(p.y - intruder.y) <= 8) {
        s += (Math.abs(p.x - intruder.x) + Math.abs(p.y - intruder.y) -
              Math.abs(g.x - intruder.x) - Math.abs(g.y - intruder.y)) * (defcon === 2 ? 26 : 12);
      }
      if (p.type === 'C') {
        if (p.id === bondCId) {
          /* 进宫开直射：优先侧宫格；(4,7) 留给双象汇合，不去 */
          const posts = SIDE === 'r' ? [[3, 7], [5, 7], [3, 8], [5, 8], [4, 8]] : [[3, 2], [5, 2], [3, 1], [5, 1], [4, 1]];
          for (const q of posts) if (g.x === q[0] && g.y === q[1]) s += 620;
          s -= palDist(g.x, g.y, SIDE) * 60;
        } else if (defcon >= 1) {
          s -= palDist(g.x, g.y, SIDE) * 24;      // 有敌来犯：炮回防
        }
        const pads = api.pads(SIDE);
        let dNow = 99, dNew = 99;
        for (const q of pads) {
          dNow = Math.min(dNow, Math.abs(p.x - q.x) + Math.abs(p.y - q.y));
          dNew = Math.min(dNew, Math.abs(g.x - q.x) + Math.abs(g.y - q.y));
        }
        if (!p.ammo) {
          s += (dNow - dNew) * 75;
        } else {
          /* 有弹药的炮要有火力点：能隔架罩到多少敌子 */
          let vant = 0;
          for (const f of foes) {
            if (f.moving) continue;
            if (f.x !== g.x && f.y !== g.y) continue;
            const d = Math.abs(f.x - g.x) + Math.abs(f.y - g.y);
            if (d > 4 || d === 0) continue;
            const b = blockers(g.x, g.y, f.x, f.y);
            if (b === 1 || (myBonds.C && b === 0)) {
              vant += (f.type === 'R' || f.type === 'C') ? 1.6 : 1;
            }
          }
          s += vant * 110;
          s += (palDist(p.x, p.y, FOE) - palDist(g.x, g.y, FOE)) * 20;  // 火力点在敌人半场
          s -= (dNow - dNew) * 8;
        }
      } else if (p.type === 'R') {
        if (p.id === homeRookId) {
          /* 家卫车：守在宫外，宫内格被它射线覆盖的越多越好 */
          let cov = 0;
          for (let y = PAL_Y0_MY; y < PAL_Y0_MY + 3; y++) {
            for (let x = 3; x <= 5; x++) {
              if (g.x === x && g.y === y) continue;
              if ((g.x === x || g.y === y) && blockers(g.x, g.y, x, y) === 0) cov++;
            }
          }
          s += cov * 55;
          const pd = palDist(g.x, g.y, SIDE);
          s += pd <= 2 ? 130 : -Math.min(300, (pd - 2) * 90);
          if (defcon >= 1 && intruder) {
            s += (Math.abs(p.x - intruder.x) + Math.abs(p.y - intruder.y) -
                  Math.abs(g.x - intruder.x) - Math.abs(g.y - intruder.y)) * 36;
          }
        } else if (defcon >= 1 && intruder) {
          s += (Math.abs(p.x - intruder.x) + Math.abs(p.y - intruder.y) -
                Math.abs(g.x - intruder.x) - Math.abs(g.y - intruder.y)) * 26;
        } else {
          s += (palDist(p.x, p.y, FOE) - palDist(g.x, g.y, FOE)) * 26;
          if (g.y !== HOME_ROW) s += 40;
        }
      } else if (p.type === 'H') {
        let cov = 0;
        for (let y = PAL_Y0; y < PAL_Y0 + 3; y++) {
          for (let x = 3; x <= 5; x++) {
            const dx = Math.abs(g.x - x), dy = Math.abs(g.y - y);
            if ((dx === 1 && dy === 2) || (dx === 2 && dy === 1)) cov++;
          }
        }
        s += cov * 70;
      } else if (p.type === 'S') {
        const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
        s += (cross ? 60 : 26) + (p.y - g.y) * FWD * 22 + (4 - Math.abs(g.x - 4)) * 5;
      } else if (p.type === 'A') {
        s += (g.y === HOME_ROW && (g.x === 3 || g.x === 5)) ? 420 : -90;
      } else if (p.type === 'E') {
        let hd = 99;
        for (const h of E_HOME_CELLS) hd = Math.min(hd, Math.abs(g.x - h.x) + Math.abs(g.y - h.y));
        s -= hd * 30;
      }
      if (arr < landT + myCd * 2.2) s -= 320;
      return s;
    };
    for (const p of myIdle) {
      if (usedId.has(p.id) || p.type === 'K') continue;
      const stayS = scoreCell(p, { x: p.x, y: p.y }, true);
      let bg = null, bs = -1e9;
      for (const g of api.legal(p.id)) {
        if (g.kind !== 'move') continue;
        const s = scoreCell(p, g, false);
        if (s != null && s > bs) { bs = s; bg = g; }
      }
      /* 停留判据：要么有超过底分的好去处，要么比原地明显更好（+15）。
         打分以目标格内禀质量为主，小梯度不会引起来回振荡。 */
      const floor = Math.max(8, (stayS == null ? -1e9 : stayS) + 15);
      if (bg && bs >= floor) posMoves.push({ p, g: bg, s: bs });
    }
    posMoves.sort((a, b) => b.s - a.s);
    for (const m of posMoves) {
      if (lim <= 0) break;
      if (issue(m.p, m.g)) lim--;
    }

    return orders;
  }
};
