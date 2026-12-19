/* ============================================================================
   GLM3.5f · 基于 hg 统一基模（cannon 分支骨架）的独立改造版。
   自研改动（思路受公开陪练启发，代码为本文件独立实现）：
   1) 锁窗捕获：用受害者"解锁时刻"（冷却+开炮+并发压力）判定捕获是否必然成立；
   2) 敌方并发压力进 ETA：满员时敌人实际动不了，威胁与机会都按真实节奏估算；
   3) 在途棋子的落点与延长线威胁（路线预测）进 exposure，王不再躲进"下一拍挨打"的格子；
   4) 炮对炮决斗规避；5) 材力阶段（defend/press/hold/frenzy）驱动的攻防节奏；
   6) 王的逃跑质量评估（落点之后的下一跳安全性）；7) 每条指令下达前用真实棋盘复查王危险。
   时间全部按 40ms 引擎步长向上取整，保证与裁判时钟同轴。
   ========================================================================== */

module.exports = function bot(ctx) {
  const side = ctx.side, enemy = side === 'r' ? 'b' : 'r';
  const home = side === 'r' ? 9 : 0, forward = side === 'r' ? -1 : 1;
  const kinds = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const memory = Object.create(null), destinations = Object.create(null);
  const board = new Array(90).fill(null);
  const BIG = 1e12, TICK = 40, GAP = 120, PAD = GAP + TICK;
  const ceil40 = ms => Math.ceil((ms - 1e-7) / TICK) * TICK;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const sq = (x, y) => y * 9 + x;
  const dist = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  const palace = (x, y, s) => x >= 3 && x <= 5 && (s === 'r' ? y >= 7 : y <= 2);
  const palDist = (x, y, s) => Math.max(3 - x, 0, x - 5) + Math.max(s === 'r' ? 7 - y : y - 2, 0);
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const horseSteps = [[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops = new Uint8Array(90), hopQueue = new Uint8Array(90);
  let lastContact = 0, priorAlive = [];
  /* 判定口径跟踪：兵死后的复活等待（8000×2^n，封顶 64000ms），等待中按满值计入判定子力 */
  const soldierLog = new Map();          // id -> revives（死前值）
  const deadPend = [];                   // {id, side, deadAt, wait}
  /* 回合工作量熔断：attack 调用计数，超限后跳过昂贵的路线细算，保证不超时 */
  let workUnits = 0;
  const WORK_CAP = 12000;

  return { interval: GAP, onTurn(api) {
    try {
    const now = api.t, cfg = api.cfg, unit = cfg.moveMs;
    const shots = api.shots || [];
    const own = api.mine(), foes = api.foes(), bond = api.bonds();
    const king = own.find(p => p.type === 'K'), targetKing = foes.find(p => p.type === 'K');
    if (!king || !targetKing) return [];
    board.fill(null);

    /* ---- 敌方九宫羁绊（决定敌方实际速率与直射） ---- */
    const eb = { C: false, H: false, E: 0, R: false };
    for (const p of api.pieces)
      if (!p.moving && p.side === enemy && palace(p.x, p.y, enemy)) {
        if (p.type === 'E') eb.E = Math.max(eb.E, p.star);
        else if (p.type === 'C' || p.type === 'H' || p.type === 'R') eb[p.type] = true;
      }

    /* ---- 速率表：己方用 api.rate（含羁绊），敌方用基表+已侦察羁绊 ---- */
    const per = {}, cool = {}, ep = {}, ec = {};
    for (const ty of kinds) {
      const r = api.rate(ty);
      per[ty] = ceil40(unit * r.spd);
      cool[ty] = ceil40(unit * cfg.cdRatio * r.cd);
      const base = cfg.types[eb.H && ty === 'R' ? 'H' : eb.H && ty === 'H' ? 'R' : ty];
      ep[ty] = ceil40(unit * base.spd);
      ec[ty] = ceil40(unit * cfg.cdRatio * base.cd);
    }
    if (eb.E) ep.E = ceil40(unit * [0, 0.70, 0.58, 0.46][eb.E]);

    /* ---- 全局盘点：占位表、在途权重、复活士、炮弹归属记忆 ---- */
    let myMov = 0, foeMov = 0, shields = 0, eShieldsAll = 0, enemyShields = 0;
    let elephantN = 0, myMat = 0, foeMat = 0, earliestFoe = BIG, earliestMine = BIG;
    for (const p of api.pieces) {
      if (!p.moving) board[sq(p.x, p.y)] = p;
      const old = memory[p.id];
      const resting = !p.moving && !p.busy && now >= p.cdEnd;
      let shotEnd = p.busy && old && old.busy ? old.shotEnd : 0;
      if (p.busy && !(shotEnd > now)) {
        let latest = -BIG;
        for (const sh of shots) if (sh.side === p.side && (sh.x === p.x || sh.y === p.y)) {
          const start = sh.t1 - dist(p, sh) * unit * cfg.types.C.spd / cfg.shotSpeed;
          if (start <= now + TICK && start >= (old ? old.seen : now - GAP) - TICK && start > latest) {
            latest = start; shotEnd = sh.t1;
          }
        }
      }
      let free = false;
      if (p.moving && p.type === 'R' && palace(p.x, p.y, p.side)) {
        free = p.side === side
          ? !!(destinations[p.id] && destinations[p.id].free && destinations[p.id].start >= now - GAP)
          : eb.R;
      }
      const w = p.moving && !free ? (p.type === 'S' ? 0.5 : 1) : 0;
      if (p.type !== 'K') {
        /* 正式判定口径：含兵（复活等待中的兵由 deadPend 另计） */
        if (p.side === side) myMat += api.value(p.type, p.star); else foeMat += api.value(p.type, p.star);
      }
      if (p.type === 'S') soldierLog.set(p.id, p.revives || 0);
      if (deadPend.length && p.type === 'S') {
        const i = deadPend.findIndex(d => d.id === p.id);
        if (i >= 0) deadPend.splice(i, 1);
      }
      if (p.side === side) {
        myMov += w;
        if (w) earliestMine = Math.min(earliestMine, ceil40(p.moving.t1) - now);
        if (p.type === 'A' && !p.moving) shields++;
        if (p.type === 'E') elephantN++;
      } else {
        foeMov += w;
        if (w) earliestFoe = Math.min(earliestFoe, ceil40(p.moving.t1) - now);
        if (p.type === 'A') { eShieldsAll++; if (!p.moving) enemyShields++; }
      }
      memory[p.id] = {
        rest: resting ? (old && old.rest >= 0 ? old.rest : now) : -1,
        seen: now, busy: p.busy, shotEnd
      };
      if (!p.moving && !p.q && p.side === side && destinations[p.id] && destinations[p.id].start < now)
        delete destinations[p.id];
    }

    /* ---- 吃子时钟（90s 判和）与复活兵的判定子力 ---- */
    {
      const present = new Set();
      for (const p of api.pieces) present.add(p.id);
      for (const p of priorAlive) {
        if (present.has(p.id)) continue;
        lastContact = now;
        if (p.type === 'S' && !deadPend.some(d => d.id === p.id)) {
          const rev = p.revives || 0;
          deadPend.push({ id: p.id, side: p.side, deadAt: now, wait: Math.min(64000, 8000 * Math.pow(2, rev)) });
        }
      }
      for (let i = deadPend.length - 1; i >= 0; i--)
        if (present.has(deadPend[i].id)) deadPend.splice(i, 1);
      priorAlive = api.pieces;
      let pendMine = 0, pendFoe = 0;
      for (const d of deadPend) if (now - d.deadAt < d.wait + 80) {
        if (d.side === side) pendMine++; else pendFoe++;
      }
      myMat += pendMine * 100; foeMat += pendFoe * 100;
    }

    /* ---- 对局阶段（正式判定口径：含将以外的全部存活与复活中棋子） ---- */
    const material = myMat - foeMat;
    const finishBy = Math.min(cfg.maxMs || 600000, lastContact > 0 ? lastContact + cfg.drawMs : (cfg.maxMs || 600000));
    const defend = clamp((material - 720) / 950, 0, 1);
    const press = clamp((770 - material) / 850, 0, 1);
    const frenzy = material < 0 ? clamp(1 - (finishBy - now) / Math.max(12000, unit * 9), 0, 1) : 0;
    const enemyE = foes.filter(p => p.type === 'E').length;
    const hold = clamp((material - Math.max(0, cfg.eMax - enemyE) * 200 - 880) / 750, 0, 1);
    const holdEnd = material > 0 ? clamp(1 - (finishBy - now) / Math.max(5000, unit * 4), 0, 1) : 0;
    const timeFrac = now / Math.max(1, cfg.maxMs || 600000);
    const protect = defend > 0.2 && (timeFrac > 0.5 || material >= 900);

    const val = p => api.value(p.type, p.star);
    const worth = p => {
      const base = p.type === 'K' ? (eShieldsAll ? 950 : 50000)
        : p.type === 'A' ? 500 : p.type === 'C' ? 630
        : p.type === 'S' ? 70 + 27 * Math.min(p.revives || 0, 3) : val(p);
      const pos = p.moving || p, d = palDist(pos.x, pos.y, side);
      return base + ('RHCS'.includes(p.type) && d <= 3 ? 520 / (d + 1) : 0);
    };
    const mineValue = p => p.type === 'K' ? 120000 : p.type === 'A' ? 950
      : p.type === 'S' ? 40 : p.type === 'E' && p.star === 1 ? 150
      : val(p) * (1 + defend * 0.3);

    /* ---- 几何 ---- */
    function occupied(x, y, omit, dead) {
      const p = board[sq(x, y)];
      return p && p.id !== omit && p.id !== dead ? p : null;
    }
    function blockers(ax, ay, bx, by, omit, dead) {
      if (ax !== bx && ay !== by && Math.abs(ax - bx) !== Math.abs(ay - by)) return 99;
      const dx = Math.sign(bx - ax), dy = Math.sign(by - ay);
      const n = Math.max(Math.abs(bx - ax), Math.abs(by - ay));
      let count = 0;
      for (let j = 1; j < n; j++) if (occupied(ax + dx * j, ay + dy * j, omit, dead)) count++;
      return count;
    }
    function attack(p, ax, ay, bx, by, rates, direct, omit, dead) {
      workUnits++;
      const dx = bx - ax, dy = by - ay, xx = Math.abs(dx), yy = Math.abs(dy), ty = p.type;
      if (!xx && !yy) return BIG;
      if (ty === 'R' || ty === 'C') {
        if (dx && dy) return BIG;
        const b = blockers(ax, ay, bx, by, omit, dead);
        if (ty === 'R') return b === 0 ? (xx + yy) * rates.R : BIG;
        return b === 1 || (b === 0 && direct) ? (xx + yy) * rates.C / cfg.shotSpeed : BIG;
      }
      if (ty === 'H') {
        if (xx + yy !== 3 || Math.min(xx, yy) !== 1) return BIG;
        if (occupied(ax + (xx === 2 ? Math.sign(dx) : 0), ay + (yy === 2 ? Math.sign(dy) : 0), omit, dead)) return BIG;
        return 2 * rates.H;
      }
      if (ty === 'E') {
        if (xx !== p.star + 1 || yy !== xx) return BIG;
        if (p.star === 1 && (p.side === 'r' ? by < 5 : by > 4)) return BIG;
        return blockers(ax, ay, bx, by, omit, dead) === 0 ? xx * rates.E : BIG;
      }
      if (ty === 'A') return xx === 1 && yy === 1 && palace(bx, by, p.side) ? rates.A : BIG;
      if (ty === 'K') return xx + yy === 1 && palace(bx, by, p.side) ? rates.K : BIG;
      const f = (p.side === 'r' ? -1 : 1) * (p.turned ? -1 : 1);
      const cross = p.turned || (p.side === 'r' ? ay <= 4 : ay >= 5);
      return (dx === 0 && dy === f) || (cross && yy === 0 && xx === 1) ? rates.S : BIG;
    }

    /* ---- 敌方就绪时刻：冷却/开炮/装填 + 并发满员的排队延迟 ---- */
    function ready(f, walking) {
      if (f.moving) {
        let r = ceil40(f.moving.t1) - now + ec[f.type];
        if (f.type === 'C' && !f.ammo && !walking) r += cfg.reloadMs;
        return r;
      }
      let r = Math.max(0, ceil40(f.cdEnd) - now);
      if (f.busy) {
        let flight = memory[f.id].shotEnd > now ? memory[f.id].shotEnd - now : 0;
        if (!flight) for (const sh of shots) if (sh.side === enemy) flight = Math.max(flight, sh.t1 - now);
        const fast = (f.x === 1 || f.x === 7) && f.y === (enemy === 'r' ? 7 : 2);
        return ceil40(flight) + ec.C + (walking ? 0 : cfg.reloadMs / (fast ? 3 : 1));
      }
      if (f.type === 'C' && !f.ammo && !walking) {
        const onPad = (f.x === 1 || f.x === 7) && f.y === (enemy === 'r' ? 7 : 2);
        const reload = cfg.reloadMs / (onPad ? 3 : 1);
        const m = memory[f.id];
        r += Math.max(0, reload - (m.rest >= 0 ? now - m.rest : 0));
      }
      const w = f.type === 'S' ? 0.5 : 1;
      const freeR = f.type === 'R' && eb.R && palace(f.x, f.y, enemy);
      if (!freeR && foeMov + w > cfg.maxMov + 1e-9 && earliestFoe < BIG)
        r = Math.max(r, Math.min(earliestFoe, unit * 2.2));
      return r;
    }

    /* ---- 受害者解锁时刻：最早可能再次起步的时间 ---- */
    function vUnlock(v) {
      let end = Math.max(0, ceil40(v.cdEnd) - now);
      if (v.busy) {
        let fl = memory[v.id].shotEnd > now ? memory[v.id].shotEnd - now : 0;
        if (!fl) for (const sh of shots) if (sh.side === enemy) fl = Math.max(fl, sh.t1 - now);
        end = Math.max(end, ceil40(fl) + ec.C);
      }
      const w = v.type === 'S' ? 0.5 : 1;
      const freeR = v.type === 'R' && eb.R && palace(v.x, v.y, enemy);
      if (!freeR && foeMov + w > cfg.maxMov + 1e-9 && earliestFoe < BIG) end = Math.max(end, earliestFoe);
      return end;
    }

    /* ---- 敌方在途棋子的落点与延长线路线（威胁与捕获机会共用） ---- */
    const info = [], arrivals = [];
    for (const f of foes) {
      const m = f.moving, x = m ? m.x : f.x, y = m ? m.y : f.y;
      const routes = [];
      if (m) {
        const at = ceil40(m.t1) - now;
        routes.push({ x, y, at, prob: 1, stop: 'RC'.includes(f.type) ? 0.45 : (f.type === 'H' ? 0.05 : 1) });
        if (f.type === 'R' || f.type === 'C') {
          const dx = Math.sign(x - f.x), dy = Math.sign(y - f.y);
          for (let j = 1; j <= 3; j++) {
            const tx = x + j * dx, ty2 = y + j * dy;
            if (tx < 0 || tx > 8 || ty2 < 0 || ty2 > 9) break;
            const oc = board[sq(tx, ty2)];
            if (oc && oc.side === enemy) break;
            routes.push({ x: tx, y: ty2, at: at + j * ep[f.type], prob: (oc ? 0.9 : 0.62) * Math.pow(0.78, j), stop: oc ? 0.85 : 0.32 });
            if (oc) break;
          }
        } else if (f.type === 'H' && dist(f, m) === 1) {
          const dx = x - f.x, dy = y - f.y;
          for (const s of [-1, 1]) {
            const tx = x + dx + (dy ? s : 0), ty2 = y + dy + (dx ? s : 0);
            if (tx < 0 || tx > 8 || ty2 < 0 || ty2 > 9) continue;
            const oc = board[sq(tx, ty2)];
            if (oc && oc.side === enemy) continue;
            routes.push({ x: tx, y: ty2, at: at + ec.H + 2 * ep.H, prob: oc ? 0.7 : 0.45, stop: 1 });
          }
        }
        for (const r of routes) arrivals.push({ f, r });
      }
      info.push({ p: f, x, y, routes, ready: ready(f, false), walkReady: ready(f, true) });
    }

    /* ---- 危险暴露：谁能在 [落地, 落地+冷却] 窗口内打到 (x,y) ---- */
    function exposure(p, x, y, land, cd, dead) {
      let risk = 0, first = BIG, hard = BIG, count = 0;
      const high = land + cd + PAD;
      for (const f of info) {
        if (f.p.id === dead) continue;
        const ty = f.p.type;
        /* 太远的敌人连窗口外的 first 都影响不了，直接跳过几何计算 */
        if (f.ready > high + unit * 3) continue;
        /* 在途敌子的威胁起点是它的落点（routes[0]），不是出发格 */
        let eta = f.p.moving ? BIG : f.ready + attack(f.p, f.x, f.y, x, y, ep, eb.C, p.id, dead);
        let cert = 1;
        if (f.p.moving && workUnits < WORK_CAP) {
          for (const rt of f.routes) {
            if (rt.x === x && rt.y === y && rt.at >= land - TICK) {
              if (rt.at < hard && rt.prob >= 0.99) hard = rt.at;
              if (rt.at < eta) { eta = rt.at; cert = rt.prob; }
              if (rt.at <= high) { risk = Math.max(risk, rt.prob); count++; }
            }
            if (rt.stop >= 0.3 && rt.prob >= 0.3 && rt.at < high + unit * 2) {
              const gx = rt.x - x, gy = rt.y - y;
              const ok = ty === 'R' || ty === 'C' ? (gx === 0 || gy === 0)
                : ty === 'H' ? (Math.abs(gx) + Math.abs(gy) === 3 && Math.min(Math.abs(gx), Math.abs(gy)) === 1)
                : ty === 'E' ? (Math.abs(gx) === Math.abs(gy))
                : ty === 'A' || ty === 'K' ? (Math.abs(gx) + Math.abs(gy) === 1) : true;
              if (ok) {
                const rd = ty === 'C' && !f.p.ammo ? cfg.reloadMs : 0;
                const a = rt.at + ec[ty] + rd + attack(f.p, rt.x, rt.y, x, y, ep, eb.C, p.id, dead);
                if (a < eta) { eta = a; cert = rt.prob * rt.stop; }
              }
            }
          }
        }
        /* 王落地冷却期间，敌车可拐角再攻；敌炮可普通走位后落点吃王 */
        if (land > 0 && p.type === 'K' && ty === 'R' && f.x !== x && f.y !== y && f.ready + ec.R < high) {
          for (const c of [{ x: f.x, y }, { x, y: f.y }]) {
            const at = occupied(c.x, c.y, p.id, dead);
            if (at && at.side === enemy) continue;
            if (blockers(f.x, f.y, c.x, c.y, p.id, dead) === 0 && blockers(c.x, c.y, x, y, p.id, dead) === 0) {
              const a = f.ready + (Math.abs(f.x - x) + Math.abs(f.y - y)) * ep.R + ec.R;
              if (a < eta) { eta = a; cert = f.p.moving ? 0.3 : 0.68; }
            }
          }
        }
        if (land > 0 && p.type === 'K' && ty === 'C' && f.walkReady < land && !board[sq(x, y)] &&
            (f.x === x || f.y === y) && (f.x !== x || f.y !== y) &&
            blockers(f.x, f.y, x, y, p.id, dead) === 0) {
          const a = Math.max(land + TICK, f.walkReady + (Math.abs(f.x - x) + Math.abs(f.y - y)) * ep.C);
          if (a < eta) { eta = a; cert = f.p.moving ? 0.25 : 0.56; }
        }
        if (eta < first) first = eta;
        if (eta <= high) {
          const strength = cert * clamp(0.5 + 0.58 * (high - eta) / (cd + PAD), 0.5, 1);
          risk = Math.max(risk, strength); count++;
        }
      }
      for (const sh of shots) if (sh.side === enemy && sh.x === x && sh.y === y) {
        const e = ceil40(sh.t1) - now;
        if (e >= land - TICK) {
          if (e <= high) { risk = 1; count++; }
          if (e < hard) hard = e;
          if (e < first) first = e;
        }
      }
      return { risk: Math.min(1.45, risk + (count > 1 ? 0.09 * (count - 1) : 0)), first, hard, count };
    }
    function danger(p) { return exposure(p, p.x, p.y, 0, unit * 2, -1); }

    /* ---- 炮对炮决斗：目标格是否处在敌炮的即时射线上 ---- */
    function duel(p, x, y, landT) {
      if (p.type !== 'C') return 0;
      let d = 0;
      for (const f of info) {
        if (f.p.type !== 'C' || (f.x !== x && f.y !== y)) continue;
        const d2 = Math.abs(f.x - x) + Math.abs(f.y - y);
        if (!d2) continue;
        const b = blockers(f.x, f.y, x, y, p.id, -1);
        if (b !== 1 && !(b === 0 && eb.C)) continue;
        const delay = Math.max(0, f.ready - landT);
        d = Math.max(d, (f.p.moving ? 0.4 : 1) * (b ? 0.7 : 1) *
          clamp(1.3 - (delay + d2 * ep.C / cfg.shotSpeed) / (4.5 * unit), 0.15, 1));
      }
      return d;
    }
    function reverseCap(v, p) {
      if (v.type === 'C') return false;
      return attack(v, v.x, v.y, p.x, p.y, ep, eb.C, -1, -1) < BIG;
    }
    /* 被堵死的敌子无处可逃，捕获概率按高置信计 */
    const exitsCache = new Map();
    function exitsOf(v) {
      let n = exitsCache.get(v.id);
      if (n === undefined) {
        n = 0;
        for (const a of api.legal(v.id)) if (a.kind === 'move' || a.kind === 'cap') n++;
        exitsCache.set(v.id, n);
      }
      return n;
    }

    /* ---- 王状态 ---- */
    const kingHaz = king.moving ? { first: BIG, hard: BIG, count: 0 } : danger(king);
    const kingEta = kingHaz.first;
    const kingPosition = king.moving ? king.moving : king;
    let exits = 0;
    for (const d of dirs) {
      const x = kingPosition.x + d[0], y = kingPosition.y + d[1];
      if (palace(x, y, side) && !board[sq(x, y)]) exits++;
    }
    const kingUnderFire = kingHaz.hard < BIG;
    const kingNeedsMove = kingUnderFire || kingEta <= Math.max(2 * GAP, unit * (shields ? 0.6 : 1.15));

    const available = own.filter(p => !p.moving && !p.busy && now >= p.cdEnd && !p.q);
    let slots = Math.max(0, cfg.maxMov - myMov);
    if (!available.length) return [];

    if (!enemyShields) {
      horseHops.fill(99);
      const k = targetKing.moving || targetKing;
      let head = 0, tail = 1;
      hopQueue[0] = sq(k.x, k.y); horseHops[hopQueue[0]] = 0;
      while (head < tail) {
        const v = hopQueue[head++], x = v % 9, y = (v / 9) | 0;
        for (const d of horseSteps) {
          const xx = x + d[0], yy = y + d[1];
          if (xx < 0 || xx > 8 || yy < 0 || yy > 9) continue;
          const q = sq(xx, yy);
          if (horseHops[q] === 99) { horseHops[q] = horseHops[v] + 1; hopQueue[tail++] = q; }
        }
      }
    }

    const front = home + 2 * forward;
    const gunN = own.filter(p => p.type === 'C' && palace((p.moving || p).x, (p.moving || p).y, side)).length;
    const gunSupport = own.filter(p => p.type === 'C' && !p.moving && p.ammo);
    function between(ax, ay, bx, by, x, y) {
      return (ax === bx && ax === x && (y - ay) * (y - by) < 0) || (ay === by && ay === y && (x - ax) * (x - bx) < 0);
    }
    function screenFeature(p, x, y, after) {
      if (!gunSupport.length || p.type === 'C' || p.type === 'K' || p.type === 'A') return 0;
      let s = 0;
      for (const c of gunSupport) {
        const column = c.x === x && c.y !== y, row = c.y === y && c.x !== x;
        if (!column && !row) continue;
        for (const f of info) {
          if (f.p.type === 'S' || (f.p.type === 'E' && f.p.star === 1)) continue;
          const dx = f.x - c.x, dy = f.y - c.y;
          if (dx && dy) continue;
          if (!between(c.x, c.y, f.x, f.y, x, y)) continue;
          const b = blockers(c.x, c.y, f.x, f.y, p.id, -1);
          if (b === 0 && !bond.C) s += Math.min(360, worth(f.p)) * 0.16 / (1 + after / unit);
          if (b === 1 && bond.C) s -= Math.min(400, worth(f.p)) * 0.19 / (1 + after / unit);
        }
      }
      return s;
    }

    function feature(p, x, y, after) {
      let s = 0;
      const ty = p.type;
      if (ty === 'C') {
        const palIn = palace(p.x, p.y, side);
        if (palace(x, y, side)) s += (gunN - (palIn ? 1 : 0) > 0 ? 110 : 600);
        if ((x === 1 || x === 7) && y === (side === 'r' ? 7 : 2)) s += 45;
        if (x === 4 && y === front) s -= 560;
      }
      if (ty === 'E') {
        if (palace(x, y, side)) s += 90;
        if (p.star === 1 && (x === 2 || x === 6) && y === home)
          s -= (elephantN < cfg.eMax && finishBy - now > cfg.eSpawnMs + unit ? 300 : 60);
        if (p.star === 3 && palace(x, y, side)) s += 380;
      }
      if (ty === 'R' || ty === 'H' || ty === 'S') {
        const d = palDist(x, y, enemy);
        s -= d * (ty === 'S' ? 29 + press * 13 + frenzy * 34 : 10 + press * 17 + frenzy * 41);
        if (ty === 'S' && !p.turned && y === (9 - home)) s -= 40;
        if (ty === 'S' && p.turned) s -= dist({ x, y }, targetKing.moving || targetKing) * 26;
        s -= Math.abs(x - 4) * (ty === 'S' ? 11 : 3);
        if (ty === 'R' && defend > 0) s -= defend * palDist(x, y, side) * 13;
        if (ty !== 'S' && hold > 0) s -= hold * 30 * Math.max(0, palDist(x, y, side) - 3);
        if (!enemyShields && ty === 'H') s -= horseHops[sq(x, y)] * 90;
        if (!enemyShields && ty === 'S') s -= dist({ x, y }, targetKing.moving || targetKing) * 60;
      }
      if (ty === 'A' || ty === 'K') return s;
      s += screenFeature(p, x, y, after);
      const aggr = 0.88 - defend * 0.24 + press * 0.26 + 0.5 * frenzy;
      if (workUnits < WORK_CAP * 1.4) for (const f of info) {
        const a = attack(p, x, y, f.x, f.y, per, bond.C || (ty === 'C' && palace(x, y, side)), p.id, -1);
        if (a >= BIG) continue;
        let v = worth(f.p);
        if (f.p.type === 'K') v = enemyShields ? 600 : 1600;
        if (f.p.type === 'A') v = 650;
        const chance = (f.p.cdEnd - now > after + a ? 1 : f.p.moving ? 0.5 : 0.36);
        s += v * chance / (1 + a / unit + after / (unit * 4)) * aggr;
      }
      return s;
    }

    /* ---- 动作生成 ---- */
    const actions = [];
    for (const p of available) {
      const ty = p.type, pv = mineValue(p);
      const haz = ty === 'K' ? kingHaz : danger(p);
      const curDanger = haz.first;
      const fleeingShot = haz.hard < BIG;
      const flee = fleeingShot || curDanger < Math.max(2 * GAP, unit * 0.62);
      const clearsKing = ty !== 'K' && !king.moving && dist(p, king) === 1 && exits === 0;
      const currentFeature = feature(p, p.x, p.y, 0);
      const duelHere = duel(p, p.x, p.y, 0);
      const legal = api.legal(p.id);
      for (const g of legal) {
        const fire = g.kind === 'fire' || g.kind === 'shoot';
        if (fire && !p.ammo) continue;
        const victim = board[sq(g.x, g.y)];
        const travel = fire ? ceil40(dist(p, g) * unit * cfg.types.C.spd / cfg.shotSpeed)
          : ty === 'H' ? 2 * per.H : ty === 'E' ? ceil40(Math.abs(g.x - p.x) * unit * api.rate('E').spd)
          : dist(p, g) * per[ty];
        const dead = victim && victim.side === enemy ? victim.id : -1;
        let r = exposure(p, fire ? p.x : g.x, fire ? p.y : g.y,
          fire ? 0 : travel, fire ? travel + cool.C : cool[ty], fire ? -1 : dead);
        let score = -42 + frenzy * 20 - travel / unit * (11 + defend * 7);
        let guaranteed = false, capScore = 0, eventKill = null;

        /* 1) 静止受害者：锁窗判定 */
        if (dead >= 0 && !victim.moving) {
          const U = vUnlock(victim);
          if (now + travel + TICK <= U) { guaranteed = true; capScore = worth(victim); }
          else {
            let prob;
            if (U <= TICK) prob = victim.type === 'K' ? 0.02 : victim.type === 'A' ? 0.6 : victim.type === 'E' ? 0.52 : 0.2;
            else prob = clamp(0.7 - (U - (now + travel)) / (unit * 2), 0.12, 0.7);
            if (!fire && cfg.intercept && dist(p, g) === 1 && reverseCap(victim, p)) {
              score -= pv * (cfg.policy === 'later' ? 1.05 : 0.6);
              prob *= 0.45;
            }
            if (exitsOf(victim) === 0) prob = Math.max(prob, 0.72);
            /* 判和临近且子力落后：非把握吃子也值得赌，否则判定必负 */
            if (frenzy > 0) prob = Math.min(0.85, prob + frenzy * 0.3);
            capScore = worth(victim) * prob;
          }
        }
        /* 2) 在途受害者的落点/延长线捕获窗口 */
        if (!fire) for (const { f, r: rt } of arrivals) {
          if (rt.x !== g.x || rt.y !== g.y) continue;
          const stay = rt.at + (rt.stop >= 0.9 ? ec[f.type] : Math.min(ep[f.type], ec[f.type]));
          if (travel >= rt.at + TICK && travel < stay - TICK) {
            const mult = rt.stop >= 0.9 ? 1 : 0.45;
            const w = worth(f) * rt.prob * mult;
            if (w > capScore) { capScore = w; guaranteed = rt.prob >= 0.99 && rt.stop >= 0.9; }
          }
        }
        /* 3) 对撞换子：对方在途腿与我的起步腿恰好互换（引擎按腿判定） */
        if (!fire && cfg.intercept) {
          for (const f of foes) {
            if (!f.moving) continue;
            if (f.x === g.x && f.y === g.y && f.moving.x === p.x && f.moving.y === p.y) {
              const legs = f.type === 'E' ? f.star + 1 : 1;
              const start = ceil40(f.moving.t1) - ep[f.type] * legs;
              if (cfg.policy === 'later' && now > start + 1) eventKill = f;
              else score -= pv * 2;
              break;
            }
          }
        }
        if (eventKill) {
          capScore = Math.max(capScore, worth(eventKill) * 1.17);
          if (eventKill.type === 'K' && !enemyShields) score += 200000;
          guaranteed = true;
          r = exposure(p, g.x, g.y, travel, cool[ty], eventKill.id);
        }
        /* 4) 保护模式下不做无把握的交换 */
        if (protect && ty !== 'K' && dead >= 0 && !guaranteed && victim && victim.type !== 'K' && !flee) continue;
        if (ty === 'K' && dead >= 0 && !guaranteed && !eventKill) continue;
        score += capScore * (guaranteed ? 1 : 1 - 0.32 * hold);

        if (fire) {
          const locked = dead >= 0 && vUnlock(victim) > travel + TICK;
          if (locked) r = exposure(p, p.x, p.y, 0, travel + cool.C, dead);
          score += 22;
          score -= pv * r.risk * (1.3 + defend * 0.35);
          if (victim && victim.type === 'C' && locked) score += pv * 0.9;
          if (!locked) score -= 16 + travel / unit * 18 + pv * duelHere * 0.25;
          if (victim && victim.type === 'K' && !locked && enemyShields) score -= 30;
          if (flee && (!locked || haz.hard < travel)) score -= pv * 0.95;
          if (fleeingShot && haz.hard < travel + cool.C) score -= pv * 1.6;
          actions.push({ p, g, score, fire: true, travel, dead, guaranteed });
          continue;
        }

        score -= pv * r.risk * (ty === 'K' ? 3.6 : 1.5 + defend * 0.55 + hold * 0.44 - frenzy * 0.42);
        if (flee) score += pv * (fleeingShot ? 2.6 : 0.76) * Math.max(0.33, 1 - curDanger / (unit * 2));
        score += feature(p, g.x, g.y, travel) - currentFeature;
        if (ty === 'C') {
          const duelThere = duel(p, g.x, g.y, travel);
          const canTrade = p.ammo && duelThere > 0 && duelHere > 0 && dist(p, g) === 1;
          score -= pv * (duelThere - duelHere) * (canTrade ? 0.25 : 1.08);
          if (duelThere > 0 && duelHere < 0.1 && !p.ammo) score -= pv * duelThere * 0.25;
        }
        if (!flee && !guaranteed && ty !== 'K' && (ty !== 'E' || p.star > 1) && hold > 0) {
          const depth = palDist(g.x, g.y, side);
          score -= hold * (ty === 'S' ? 36 : 58 + 20 * Math.max(0, travel / unit - 1) + 15 * Math.max(0, depth - 2));
          if (holdEnd > 0 && lastContact > 0) score -= holdEnd * (ty === 'S' ? 70 : 155);
        }

        if (ty === 'K') {
          if (!kingNeedsMove && (!guaranteed || capScore < 300)) continue;
          if (!kingUnderFire && r.risk > 0.28 && curDanger > 2 * GAP) continue;
          if (kingNeedsMove) score += 350000;
          if (!shields && r.risk > 0.23 && r.first < travel + cool.K && !kingUnderFire &&
              haz.hard === BIG && curDanger > GAP && r.risk > 0.63) continue;
          score += Math.min(4 * unit, Math.max(-unit, r.first - travel - cool.K)) / unit * 15000;
          let escapeQuality = 0;
          for (const d of dirs) {
            const x2 = g.x + d[0], y2 = g.y + d[1];
            if (!palace(x2, y2, side) || occupied(x2, y2, p.id, dead)) continue;
            score += 1700;
            if (!shields && (kingNeedsMove || kingEta < unit * 3)) {
              const r2 = exposure(p, x2, y2, travel + cool.K + per.K + TICK, cool.K, dead);
              escapeQuality = Math.max(escapeQuality, 1 - Math.min(1, r2.risk));
            }
          }
          if (!shields) score += escapeQuality * 14000;
          score -= dist(g, { x: 4, y: home + forward }) * 1000;
          for (const f of foes) if (f.moving && (f.type === 'R' || f.type === 'C') &&
            f.moving.x === g.x && f.moving.y === g.y) score -= 500000;
        } else if (ty === 'A') {
          if (!flee && capScore <= 0) continue;
          if (shields === 1) {
            if (!king.moving && kingEta < Math.max(travel, unit * 2)) continue;
            score -= 780;
          }
        } else if (ty === 'C' && !p.ammo && !flee) {
          score -= 180;
        }

        const besideKing = dist(g, kingPosition) === 1;
        if (ty !== 'K' && ty !== 'A' && besideKing) score -= exits <= 1 ? 1250 : 100;
        const clearing = clearsKing && !besideKing;
        if (clearing) score += kingEta < unit * 4 ? 70000 : 650;

        /* 不落到友军在途落点，也不与友军第一腿重叠 */
        let conflict = false;
        for (const q of own) if (q.id !== p.id && q.moving) {
          const dest = destinations[q.id] || q.moving;
          if (dest.x === g.x && dest.y === g.y) { conflict = true; break; }
        }
        if (!conflict) actions.push({ p, g, score, fire: false, travel, dead, guaranteed, clearing });
      }
    }

    /* ---- 双象汇合升星 ---- */
    if (slots >= 2) for (let i = 0; i < available.length; i++) {
      const a = available[i];
      if (a.type !== 'E' || a.star >= 3) continue;
      for (let j = i + 1; j < available.length; j++) {
        const b = available[j];
        if (b.type !== 'E' || a.star !== b.star) continue;
        const first = palace(a.x, a.y, side) && !palace(b.x, b.y, side) ? b : a;
        const second = first === a ? b : a;
        const la = api.legal(a.id), lb = api.legal(b.id);
        for (const g of la) if (g.kind === 'move' && lb.some(h => h.kind === 'move' && h.x === g.x && h.y === g.y)) {
          const duration = (a.star + 1) * per.E;
          const bk = sq(b.x, b.y), saved = board[bk];
          board[bk] = null;
          const r = exposure(a, g.x, g.y, duration, 2 * cool.E, -1);
          board[bk] = saved;
          if (r.risk > 0.38) continue;
          const homeMerge = palace(g.x, g.y, side);
          const score = 710 + (elephantN >= cfg.eMax ? 180 : 0) + a.star * 310 + (homeMerge ? 145 : 0) - val(a) * r.risk * 4;
          actions.push({ p: first, g, score, travel: duration, pair: second, fire: false });
        }
      }
    }

    /* ---- 下单 ---- */
    const out = [], used = new Set(), claimed = new Set(), arriving = [];
    let kingOrdered = false;
    for (const p of own) if (p.moving && !((p.type === 'R') && palace(p.x, p.y, side) && bond.R)) {
      const d = destinations[p.id];
      arriving.push({
        time: d ? Math.max(ceil40(p.moving.t1) - now, d.end - now) : ceil40(p.moving.t1) - now,
        weight: p.type === 'S' ? 0.5 : 1
      });
    }
    const initialRisk = king.moving
      ? exposure(king, kingPosition.x, kingPosition.y, ceil40(king.moving.t1) - now, cool.K, -1)
      : kingHaz;
    const palaceRooks = own.filter(p => p.type === 'R' && !p.moving && palace(p.x, p.y, side));

    actions.sort((a, b) => b.score - a.score || a.travel - b.travel || a.p.id - b.p.id);
    const preferred = Object.create(null);
    for (const a of actions) if (!(a.p.id in preferred)) preferred[a.p.id] = a.fire;
    actions.sort((a, b) => Number(b.fire && preferred[b.p.id]) - Number(a.fire && preferred[a.p.id]) ||
      b.score - a.score || a.travel - b.travel || a.p.id - b.p.id);

    for (const a of actions) {
      if (a.score <= 0) continue;
      const key = sq(a.g.x, a.g.y), start = sq(a.p.x, a.p.y);
      if (used.has(a.p.id) || claimed.has(key)) continue;
      if (a.pair && used.has(a.pair.id)) continue;
      const isFree = a.p.type === 'R' && palace(a.p.x, a.p.y, side) &&
        palaceRooks.some(q => q.id !== a.p.id && !used.has(q.id));
      const cost = a.fire || isFree ? 0 : a.pair ? 2 : a.p.type === 'S' ? 0.5 : 1;
      if (cost > slots + 1e-9 || (a.fire && slots < 1)) continue;

      /* 非王的指令：王有威胁、且这颗子与王同线/邻近时，复查移开它是否恶化王的处境 */
      if (!a.fire && a.p.type !== 'K' && !kingOrdered && !a.clearing &&
          initialRisk.first < unit * 8 &&
          (dist(a.p, king) <= 3 || a.p.x === kingPosition.x || a.p.y === kingPosition.y)) {
        if (a.p.type === 'A' && shields <= 1 && kingEta < 2 * unit) continue;
        const b = board[start], ps = a.pair ? sq(a.pair.x, a.pair.y) : -1, b2 = ps >= 0 ? board[ps] : null;
        board[start] = null; if (ps >= 0) board[ps] = null;
        const h = king.moving
          ? exposure(king, kingPosition.x, kingPosition.y, ceil40(king.moving.t1) - now, cool.K, -1)
          : danger(king);
        board[start] = b; if (ps >= 0) board[ps] = b2;
        if (h.first < initialRisk.first - GAP &&
            h.first < Math.max(0, ceil40(king.cdEnd) - now) + (king.moving ? cool.K : 2 * GAP)) continue;
        if (slots - cost < 1 && cost > 0) {
          const deadline = Math.max(0, h.first - 2 * GAP);
          let freed = slots - cost;
          for (const q of arriving) if (q.time <= deadline) freed += q.weight;
          if (freed < 1 && h.first < Math.max(a.travel, per.K + cool.K + unit) &&
              (!king.moving || h.first > ceil40(king.moving.t1) - now)) continue;
        }
      }
      if (a.fire) {
        const screen = blockers(a.p.x, a.p.y, a.g.x, a.g.y, -1, -1);
        if (screen > 1 || (screen === 0 && !(bond.C && own.some(q =>
          q.type === 'C' && !q.moving && board[sq(q.x, q.y)] === q && palace(q.x, q.y, side))))) continue;
      }
      out.push({ id: a.p.id, x: a.g.x, y: a.g.y, append: false });
      used.add(a.p.id);
      claimed.add(key);
      if (!a.fire) {
        destinations[a.p.id] = { x: a.g.x, y: a.g.y, start: now, end: now + a.travel, free: isFree };
        board[start] = null;
        if (cost) arriving.push({ time: a.travel, weight: cost });
      }
      if (a.p.type === 'K') kingOrdered = true;
      if (a.pair) {
        out.push({ id: a.pair.id, x: a.g.x, y: a.g.y, append: false });
        used.add(a.pair.id);
        destinations[a.pair.id] = { x: a.g.x, y: a.g.y, start: now, end: now + a.travel, free: false };
        board[sq(a.pair.x, a.pair.y)] = null;
      }
      slots -= cost;
    }
    return out;
    } catch (e) { return []; }
  }};
};
