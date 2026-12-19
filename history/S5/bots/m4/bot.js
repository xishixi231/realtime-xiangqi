/* ============================================================================
   m4 — 时间窗口调度器（自行实现）

   HY4 基模只算一张"格子威胁图"，然后给每个子一个很小的位置分，
   结果是大多数回合它选择不动 —— 实测对公开陪练只有 15% 得分率。

   这一版换掉评价核心：
     1. exposure()：对每个候选落点，用当期物理参数现算"敌子最早何时能打到这一格"，
        逐个敌子考虑 起步就绪时刻 + 行军耗时、已在途敌子的落地格与第二段续攻、
        车的拐角、炮的"走过去再吃"、已出膛的炮弹。得到 risk(0~1.5) 与 first(毫秒)。
     2. feature()：从候选落点出发，对每个敌子算"我多久能打到它"，按价值/时间折现求和，
        再减去当前站位的同一项。这一项是进攻欲望的来源。
     3. 名额按小数预算分配（兵 0.5），将受威胁时预留整名额，炮击优先发出。
   所有毫秒阈值都从 api.cfg / api.rate 现算，不写死 5000ms / 3 并发。
   ========================================================================== */

module.exports = function m4bot(ctx) {
  'use strict';

  const SIDE = (ctx && ctx.side === 'b') ? 'b' : 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const HOME = SIDE === 'r' ? 9 : 0;
  const FWD = SIDE === 'r' ? -1 : 1;
  const BIG = 1e12;
  const KINDS = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const ESPD = [0, 0.70, 0.58, 0.46];

  const sq = (x, y) => y * 9 + x;
  const palace = (x, y, s) => x >= 3 && x <= 5 && (s === 'r' ? y >= 7 : y <= 2);
  const palDist = (x, y, s) => Math.max(3 - x, 0, x - 5) + Math.max(s === 'r' ? 7 - y : y - 2, 0);
  const dist = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const JUMPS = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];

  const board = new Array(90).fill(null);
  const mem = Object.create(null);      // 炮装填 / 开炮时刻的记忆
  const dest = Object.create(null);     // 我方已下令的目的地，避免撞车
  const lastPos = Object.create(null);  // 每只子上一次的落点（防来回走）
  const hops = new Uint8Array(90);
  const hopQ = new Uint8Array(90);

  /* 象的走法表：EPATH[star][origin] = [{dst, via:[中间格]}] */
  const EPATH = [null, [], [], []];
  for (let star = 1; star <= 3; star++) {
    const n = star + 1;
    for (let o = 0; o < 90; o++) {
      const x = o % 9, y = (o / 9) | 0;
      const list = [];
      for (let dx = -1; dx <= 1; dx += 2) for (let dy = -1; dy <= 1; dy += 2) {
        const tx = x + dx * n, ty = y + dy * n;
        if (tx < 0 || tx > 8 || ty < 0 || ty > 9) continue;
        if (star === 1 && (SIDE === 'r' ? ty < 5 : ty > 4)) continue;
        const via = [];
        let ok = true;
        for (let k = 1; k < n; k++) {
          const mx = x + dx * k, my = y + dy * k;
          if (mx < 0 || mx > 8 || my < 0 || my > 9) { ok = false; break; }
          via.push(sq(mx, my));
        }
        if (ok) list.push({ dst: sq(tx, ty), via: via });
      }
      EPATH[star][o] = list;
    }
  }

  let quietSince = 0;                   // 棋盘最近一次"有动作"的时刻

  return {
    interval: 100,

    onTurn(api) {
      const now = api.t;
      const cfg = api.cfg;
      const unit = cfg.moveMs;
      const shotSpeed = cfg.shotSpeed || 2.5;
      const maxMov = cfg.maxMov || 3;
      const reloadMs = cfg.reloadMs || 3000;
      const pad = 40 + unit * 0.024;
      const shots = api.shots || [];
      const own = api.mine();
      const foes = api.foes();
      const king = own.find(p => p.type === 'K');
      const foeKing = foes.find(p => p.type === 'K');
      if (!king || !foeKing) return [];
      const myBond = api.bonds() || {};

      /* ---------- 棋盘、并发占用、羁绊 ---------- */
      board.fill(null);
      let myMov = 0, foeMov = 0, myShields = 0, foeShields = 0, myE = 0, anyMoving = false;
      const eb = { C: false, H: false, E: 0 };
      const myPads = api.pads(SIDE);
      const foePads = api.pads(FOE);
      const onMyPad = (x, y) => (x === myPads[0].x && y === myPads[0].y) || (x === myPads[1].x && y === myPads[1].y);
      const onFoePad = (x, y) => (x === foePads[0].x && y === foePads[0].y) || (x === foePads[1].x && y === foePads[1].y);

      for (let i = 0; i < api.pieces.length; i++) {
        const p = api.pieces[i];
        if (!p.moving) board[sq(p.x, p.y)] = p; else anyMoving = true;
        if (p.side === SIDE) {
          if (p.moving) {
            const free = p.type === 'R' && myBond.R && palace(p.x, p.y, SIDE);
            myMov += free ? 0 : (p.type === 'S' ? 0.5 : 1);
          }
          if (p.type === 'A' && !p.moving) myShields++;
          if (p.type === 'E') myE++;
        } else {
          if (p.moving) foeMov += p.type === 'S' ? 0.5 : 1;
          if (p.type === 'A' && !p.moving) foeShields++;
          if (!p.moving && palace(p.x, p.y, FOE)) {
            if (p.type === 'C') eb.C = true;
            else if (p.type === 'H') eb.H = true;
            else if (p.type === 'E') eb.E = Math.max(eb.E, p.star);
          }
        }
        /* 记忆：炮静止且冷却好的起点（装填进度），以及开炮的弹道终点 */
        const old = mem[p.id];
        const resting = !p.moving && !p.busy && now >= p.cdEnd;
        let shotEnd = (p.busy && old && old.busy) ? old.shotEnd : 0;
        if (p.busy && !(shotEnd > now)) {
          for (let k = 0; k < shots.length; k++) {
            const sh = shots[k];
            if (sh.side !== p.side) continue;
            if (sh.x !== p.x && sh.y !== p.y) continue;
            if (sh.t1 > shotEnd) shotEnd = sh.t1;
          }
        }
        mem[p.id] = {
          rest: resting ? (old && old.rest >= 0 ? old.rest : now) : -1,
          seen: now, busy: p.busy, shotEnd: shotEnd
        };
      }
      if (anyMoving || shots.length) quietSince = now;

      /* ---------- 倍率 ---------- */
      const per = {}, cool = {}, ep = {}, ec = {};
      for (let i = 0; i < KINDS.length; i++) {
        const ty = KINDS[i];
        const r = api.rate(ty);
        per[ty] = unit * r.spd;
        cool[ty] = unit * cfg.cdRatio * r.cd;
        const b = cfg.types[eb.H ? (ty === 'R' ? 'H' : ty === 'H' ? 'R' : ty) : ty];
        ep[ty] = unit * b.spd;
        ec[ty] = unit * cfg.cdRatio * b.cd;
      }
      if (eb.E) ep.E = unit * ESPD[Math.max(1, Math.min(3, eb.E))];

      /* ---------- 敌子就绪时刻 ---------- */
      function ready(f, walking) {
        if (f.moving) return f.moving.t1 - now + ec[f.type];
        let r = Math.max(0, f.cdEnd - now);
        if (f.busy) {
          const m = mem[f.id];
          let flight = m && m.shotEnd > now ? m.shotEnd - now : 0;
          if (!flight) for (let k = 0; k < shots.length; k++) {
            if (shots[k].side === f.side && shots[k].t1 - now > flight) flight = shots[k].t1 - now;
          }
          return flight + ec.C + (walking ? 0 : reloadMs / (onFoePad(f.x, f.y) ? 3 : 1));
        }
        if (f.type === 'C' && !f.ammo && !walking) {
          const m = mem[f.id];
          const need = reloadMs / (onFoePad(f.x, f.y) ? 3 : 1);
          r += Math.max(0, need - (m && m.rest >= 0 ? now - m.rest : 0));
        }
        return r;
      }
      const info = foes.map(f => ({
        p: f,
        x: f.moving ? f.moving.x : f.x,
        y: f.moving ? f.moving.y : f.y,
        ready: ready(f, false),
        walk: ready(f, true)
      }));

      /* ---------- 几何：某子从 A 打到 B 要多久 ---------- */
      function occ(x, y, omit, dead) {
        const p = board[sq(x, y)];
        return (p && p.id !== omit && p.id !== dead) ? p : null;
      }
      function blockers(ax, ay, bx, by, omit, dead) {
        if (ax !== bx && ay !== by && Math.abs(ax - bx) !== Math.abs(ay - by)) return 99;
        const dx = Math.sign(bx - ax), dy = Math.sign(by - ay);
        const n = Math.max(Math.abs(ax - bx), Math.abs(ay - by));
        let c = 0;
        for (let j = 1; j < n; j++) if (occ(ax + dx * j, ay + dy * j, omit, dead)) c++;
        return c;
      }
      function attack(p, ax, ay, bx, by, rates, direct, omit, dead) {
        const dx = bx - ax, dy = by - ay, xx = Math.abs(dx), yy = Math.abs(dy), ty = p.type;
        if (!xx && !yy) return BIG;
        if (ty === 'R' || ty === 'C') {
          if (dx && dy) return BIG;
          const b = blockers(ax, ay, bx, by, omit, dead);
          if (ty === 'R') return b === 0 ? (xx + yy) * rates.R : BIG;
          return (b === 1 || (b === 0 && direct)) ? (xx + yy) * rates.C / shotSpeed : BIG;
        }
        if (ty === 'H') {
          if (xx + yy !== 3 || Math.min(xx, yy) !== 1) return BIG;
          if (occ(ax + (xx === 2 ? Math.sign(dx) : 0), ay + (yy === 2 ? Math.sign(dy) : 0), omit, dead)) return BIG;
          return 2 * rates.H;
        }
        if (ty === 'E') {
          if (xx !== p.star + 1 || yy !== xx) return BIG;
          if (p.star === 1 && (p.side === 'r' ? by < 5 : by > 4)) return BIG;
          return blockers(ax, ay, bx, by, omit, dead) === 0 ? xx * rates.E : BIG;
        }
        if (ty === 'A') return (xx === 1 && yy === 1 && palace(bx, by, p.side)) ? rates.A : BIG;
        if (ty === 'K') return (xx + yy === 1 && palace(bx, by, p.side)) ? rates.K : BIG;
        const f = (p.side === 'r' ? -1 : 1) * (p.turned ? -1 : 1);
        const cross = p.turned || (p.side === 'r' ? ay <= 4 : ay >= 5);
        return ((dx === 0 && dy === f) || (cross && yy === 0 && xx === 1)) ? rates.S : BIG;
      }

      /* ---------- exposure：站到 (x,y) 的风险 ---------- */
      function exposure(p, x, y, land, cd, dead) {
        let risk = 0, first = BIG, count = 0;
        const isK = p.type === 'K';
        for (let i = 0; i < info.length; i++) {
          const f = info[i], fp = f.p;
          if (fp.id === dead) continue;
          let eta = f.ready + attack(fp, f.x, f.y, x, y, ep, eb.C, p.id, dead);
          const m = fp.moving;
          if (m) {
            const e = m.t1 - now;
            if (m.x === x && m.y === y) {
              if (e >= land - 40 && e <= land + cd + pad) eta = Math.min(eta, e);
              if (isK && f.ready < land && Math.abs(fp.x - x) + Math.abs(fp.y - y) === 1) eta = Math.min(eta, land);
            }
            /* 落地后第二段续攻 */
            const a2 = attack(fp, m.x, m.y, x, y, ep, eb.C, p.id, dead);
            if (a2 < BIG) eta = Math.min(eta, e + ec[fp.type] + a2);
          }
          /* 车拐角：从"生效位置"（在途就是落点）先到拐点、冷却、再到目标。
             这一条对将和车最致命 —— 它们的冷却长达 6~10 秒，足够对手走两段。 */
          if (fp.type === 'R' && (isK || p.type === 'R' || p.type === 'C' || p.type === 'H')) {
            const bx0 = m ? m.x : fp.x, by0 = m ? m.y : fp.y;
            const base = m ? (m.t1 - now) + ec.R : f.ready;
            if (bx0 !== x && by0 !== y) {
              for (let c = 0; c < 2; c++) {
                const cx = c ? x : bx0, cy = c ? by0 : y;
                if (cx === bx0 && cy === by0) continue;
                if (occ(cx, cy, p.id, dead)) continue;
                if (blockers(bx0, by0, cx, cy, p.id, dead) !== 0) continue;
                if (blockers(cx, cy, x, y, p.id, dead) !== 0) continue;
                const tt = base + (Math.abs(bx0 - cx) + Math.abs(by0 - cy)) * ep.R + ec.R +
                           (Math.abs(cx - x) + Math.abs(cy - y)) * ep.R;
                if (tt < eta) eta = tt;
              }
            }
          }
          if (m) {
            /* 炮：目标格还空着时，可以先走过去再吃 */
            if (isK && fp.type === 'C' && f.walk < land && !board[sq(x, y)] &&
                (fp.x === x || fp.y === y) && (fp.x !== x || fp.y !== y) &&
                blockers(fp.x, fp.y, x, y, p.id, dead) === 0) {
              const tt = Math.max(land + 40, f.walk + (Math.abs(fp.x - x) + Math.abs(fp.y - y)) * ep.C);
              if (tt < eta) eta = tt;
            }
          }
          if (eta < first) first = eta;
          if (eta <= land + cd + pad) {
            const st = Math.min(1, Math.max(0.15, (land + cd + pad - eta) / (cd + pad)));
            if (st > risk) risk = st;
            count++;
          }
        }
        for (let k = 0; k < shots.length; k++) {
          const sh = shots[k];
          if (sh.side !== FOE || sh.x !== x || sh.y !== y) continue;
          const e = sh.t1 - now;
          if (e >= land - 40 && e <= land + cd + pad) { risk = 1; count++; if (e < first) first = e; }
        }
        return { risk: Math.min(1.5, risk + (count > 1 ? 0.12 * (count - 1) : 0)), first: first };
      }
      function danger(p) { return exposure(p, p.x, p.y, 0, unit * 2, -1).first; }

      /* ---------- 价值 ---------- */
      const val = p => api.value(p.type, p.star);
      const worth = p => {
        const base = p.type === 'K' ? (foeShields ? 2400 : 40000)
          : p.type === 'A' ? 1500
          : p.type === 'C' ? 850
          : p.type === 'S' ? 80          /* 兵死了在裁决里仍按满值算，吃兵几乎不赚子力 */
          : val(p);
        const pos = p.moving || p;
        const d = palDist(pos.x, pos.y, SIDE);
        const near = (p.type === 'R' || p.type === 'H' || p.type === 'C' || p.type === 'S') && d <= 2;
        return base + (near ? 1000 / (d + 1) : 0);
      };
      const mineValue = p => p.type === 'K' ? 120000 : p.type === 'A' ? 1500 : p.type === 'S' ? 80 : val(p);

      /* ---------- 马到敌将的跳数（敌无士时马是杀器） ---------- */
      const foeKPos = foeKing.moving || foeKing;
      if (!foeShields) {
        hops.fill(99);
        let head = 0, tail = 1;
        hopQ[0] = sq(foeKPos.x, foeKPos.y);
        hops[hopQ[0]] = 0;
        while (head < tail) {
          const v = hopQ[head++], x = v % 9, y = (v / 9) | 0;
          for (let j = 0; j < 8; j++) {
            const xx = x + JUMPS[j][0], yy = y + JUMPS[j][1];
            if (xx < 0 || xx > 8 || yy < 0 || yy > 9) continue;
            const q = sq(xx, yy);
            if (hops[q] === 99) { hops[q] = hops[v] + 1; hopQ[tail++] = q; }
          }
        }
      }

      /* ---------- feature：从 (x,y) 出发的进攻潜力 ---------- */
      function feature(p, x, y, after) {
        let s = 0;
        const ty = p.type;
        if (ty === 'C') {
          if (palace(x, y, SIDE)) s += myBond.C ? 180 : 600;
          if (onMyPad(x, y)) s += 45;
        } else if (ty === 'E') {
          if (palace(x, y, SIDE)) s += 100;
          /* 象位空着才会计时补象：别站在象位上 */
          if (p.star === 1 && ((x === 2 || x === 6) && y === HOME)) s -= 220;
        } else if (ty === 'R' || ty === 'H' || ty === 'S') {
          s -= palDist(x, y, FOE) * (ty === 'S' ? 28 : 20);
          s -= Math.abs(x - 4) * 3;
          if (!foeShields && ty === 'H') s -= hops[sq(x, y)] * 90;
          if (!foeShields && ty === 'S') s -= (Math.abs(x - foeKPos.x) + Math.abs(y - foeKPos.y)) * 60;
        }
        if (ty === 'A' || ty === 'K') return s;
        const direct = !!myBond.C || (ty === 'C' && palace(x, y, SIDE));
        for (let i = 0; i < info.length; i++) {
          const f = info[i];
          const a = attack(p, x, y, f.x, f.y, per, direct, p.id, -1);
          if (a >= BIG) continue;
          let v = worth(f.p);
          if (f.p.type === 'K') v = foeShields ? 600 : 1600;
          else if (f.p.type === 'A') v = 650;
          const chance = f.p.cdEnd - now > after + a ? 1 : (f.p.moving ? 0.5 : 0.35);
          s += v * chance / (1 + a / unit + after / (unit * 4));
        }
        return s;
      }

      /* ---------- 候选招法 ---------- */
      const kingEta = king.moving ? BIG : danger(king);
      const kingPos = king.moving ? king.moving : king;
      let exits = 0;
      for (let d = 0; d < 4; d++) {
        const x = kingPos.x + DIRS[d][0], y = kingPos.y + DIRS[d][1];
        if (palace(x, y, SIDE) && !board[sq(x, y)]) exits++;
      }
      const avail = own.filter(p => !p.moving && !p.busy && now >= p.cdEnd && !p.q);
      let slots = Math.max(0, maxMov - myMov);
      if (!avail.length) return [];
      if (!slots && !own.some(q => q.type === 'R' && !q.moving && palace(q.x, q.y, SIDE) && myBond.R)) return [];

      const actions = [];
      /* 子力领先且已进入后半局：稳一点，让对局走到裁决就是赢；落后则要敢拼 */
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < own.length; i++) if (own[i].type !== 'S' && own[i].type !== 'K') myMat += api.value(own[i].type, own[i].star);
      for (let i = 0; i < foes.length; i++) if (foes[i].type !== 'S' && foes[i].type !== 'K') foeMat += api.value(foes[i].type, foes[i].star);
      const lead = myMat - foeMat;
      const frac = now / (cfg.maxMs || 600000);
      const riskMul = (lead > 400 && frac > 0.35) ? 1.35 : (lead < -400 ? 0.85 : 1);
      for (let i = 0; i < avail.length; i++) {
        const p = avail[i];
        const ty = p.type, pv = mineValue(p);
        const curDanger = danger(p);
        const flee = curDanger < unit * 1.25;
        const curFeat = feature(p, p.x, p.y, 0);
        const clearsKing = ty !== 'K' && !king.moving && dist(p, king) === 1 && exits === 0;
        const legal = api.legal(p.id);
        for (let j = 0; j < legal.length; j++) {
          const g = legal[j];
          const fire = g.kind === 'fire' || g.kind === 'shoot';
          if (fire && !p.ammo) continue;
          const victim = board[sq(g.x, g.y)];
          const travel = fire ? dist(p, g) * per.C / shotSpeed
            : ty === 'H' ? 2 * per.H
            : ty === 'E' ? Math.abs(g.x - p.x) * per.E
            : (ty === 'R' || ty === 'C') ? dist(p, g) * per[ty]
            : per[ty];
          const dead = (victim && victim.side === FOE) ? victim.id : -1;
          let r = exposure(p, fire ? p.x : g.x, fire ? p.y : g.y,
                           fire ? 0 : travel, fire ? travel + cool.C : cool[ty], fire ? -1 : dead);
          let score = -32 - travel / unit * 8;
          let guaranteed = false, capS = 0, eventKill = null;

          /* 第一段落点（对撞只发生在相邻互换） */
          let fx = g.x, fy = g.y;
          if (!fire && (ty === 'R' || ty === 'C')) { fx = p.x + Math.sign(g.x - p.x); fy = p.y + Math.sign(g.y - p.y); }
          else if (!fire && ty === 'H') { fx = p.x + (Math.abs(g.x - p.x) === 2 ? Math.sign(g.x - p.x) : 0); fy = p.y + (Math.abs(g.y - p.y) === 2 ? Math.sign(g.y - p.y) : 0); }

          for (let q = 0; q < foes.length; q++) {
            const f = foes[q];
            if (!f.moving) continue;
            if (!fire && cfg.intercept && f.x === fx && f.y === fy && f.moving.x === p.x && f.moving.y === p.y) {
              const legs = f.type === 'E' ? f.star + 1 : f.type === 'H' ? 2 : dist(f, f.moving);
              const start = f.moving.t1 - ep[f.type] * legs;
              if (cfg.policy === 'later' && now > start + 1) eventKill = f;
              else if (cfg.policy === 'earlier' || cfg.policy === 'both') score -= pv * 2;
            }
            if (!fire && f.moving.x === g.x && f.moving.y === g.y &&
                travel > f.moving.t1 - now + 40 && travel < f.moving.t1 - now + ec[f.type] - pad) {
              const last = f.type !== 'R' && f.type !== 'C' && (f.type !== 'H' || dist(f, f.moving) > 1);
              const rw = worth(f) * (last ? 1 : 0.25);
              if (rw > capS) { capS = rw; guaranteed = last; }
            }
          }
          if (eventKill) {
            capS = worth(eventKill) * 1.2; guaranteed = true;
            r = exposure(p, g.x, g.y, travel, cool[ty], eventKill.id);
          }
          if (dead >= 0) {
            guaranteed = now + travel + 40 < victim.cdEnd || (foeMov >= maxMov && travel < unit * 0.55);
            const prob = guaranteed ? 1 : victim.type === 'K' ? 0.12 : (victim.type === 'A' || victim.type === 'E') ? 0.68 : 0.20;
            const v2 = worth(victim) * prob;
            if (v2 > capS) capS = v2;
          }
          if (ty === 'K' && dead >= 0 && !guaranteed && !eventKill) continue;
          score += capS;

          if (fire) {
            const locked = dead >= 0 && now + travel + 40 < victim.cdEnd;
            if (locked) r = exposure(p, p.x, p.y, 0, travel + cool.C, dead);
            score += 35;
            score -= pv * r.risk * 1.25;
            if (flee && !locked) score -= pv * 0.7;
            actions.push({ p: p, g: g, score: score, fire: true, travel: travel, dead: dead, guaranteed: guaranteed });
            continue;
          }

          /* 大子（车 900 / 炮 450）丢一个就是 900 分的裁决差，风险权重要比兵重得多 */
          const rw = ty === 'K' ? 4 : (ty === 'R' ? 3.2 : ty === 'C' ? 2.8 : ty === 'H' ? 2.4 : 1.6);
          score -= pv * r.risk * rw * riskMul;
          if (flee) score += pv * 1.4 * Math.max(0.15, 1 - curDanger / (unit * 1.5));
          score += feature(p, g.x, g.y, travel) - curFeat;
          /* 防来回走：回到上一次的落点要扣分（同时满足"单纯来回走不算有效变招"） */
          const lp = lastPos[p.id];
          if (lp && lp.x === g.x && lp.y === g.y) score -= 260;

          if (ty === 'K') {
            if (curDanger > per.K + cool.K && !capS) continue;
            if (r.risk > 0.01 && curDanger > unit * 0.4) continue;
            score += 180000;
            if (curDanger <= unit * 0.4) score += 1000000;
            score += Math.min(4 * unit, Math.max(-unit, r.first - travel - cool.K)) / unit * 12000;
            for (let d = 0; d < 4; d++) {
              const x = g.x + DIRS[d][0], y = g.y + DIRS[d][1];
              if (palace(x, y, SIDE) && !occ(x, y, p.id, dead)) score += 1800;
            }
            score -= (Math.abs(g.x - 4) + Math.abs(g.y - (HOME + FWD))) * 1000;
            /* 落点有己方子能反打到它，就等于有人替将挡刀 */
            let cov = 0;
            for (let q = 0; q < own.length; q++) {
              const d2 = own[q];
              if (d2.id === p.id || d2.moving || d2.busy || now < d2.cdEnd || d2.type === 'K') continue;
              if (attack(d2, d2.x, d2.y, g.x, g.y, per, !!myBond.C, p.id, dead) < BIG) cov++;
            }
            score += cov * 2500;
            for (let q = 0; q < foes.length; q++) {
              const f = foes[q];
              if (f.moving && (f.type === 'R' || f.type === 'C') && f.moving.x === g.x && f.moving.y === g.y) score -= 500000;
            }
          } else if (ty === 'A') {
            if (!flee && !capS) continue;
            if (myShields === 1) score -= 1500;
          } else if (ty === 'C' && !p.ammo && !flee) {
            /* 移动会打断装填 */
            score -= 180;
          }

          const beside = dist(g, kingPos) === 1;
          if (ty !== 'K' && ty !== 'A' && beside) score -= exits <= 1 ? 1600 : 180;
          const clearing = clearsKing && !beside;
          if (clearing) score += kingEta < unit * 4 ? 70000 : 650;

          let conflict = false;
          for (let q = 0; q < own.length; q++) {
            const o = own[q];
            if (o.id === p.id || !o.moving) continue;
            const dd = dest[o.id] || o.moving;
            if (dd.x === g.x && dd.y === g.y) { conflict = true; break; }
          }
          if (!conflict) actions.push({ p: p, g: g, score: score, fire: false, travel: travel, dead: dead, guaranteed: guaranteed, clearing: clearing });
        }
      }

      /* ---------- 象的学校：3 步内的「合并 / 让位」规划 ----------
         补象每 12s 在空象位白送一只 1 星象（上限 4 只），而升星把 200 变 520、520 变 1300。
         所以象的正确用法不是"走一步看一眼"，而是排一个几手的合并链：
         先合 → 把高星象挪出合并点 → 等家里补出新的 1 星 → 再合。
         这里做一个小深度搜索，估值 = 星级子力 − 占着象位的罚分 − 步数成本 − 首步风险。 */
      const EUnits = [];
      for (let i = 0; i < avail.length; i++) if (avail[i].type === 'E') EUnits.push(avail[i]);
      if (EUnits.length) {
        const EV = [0, api.value('E', 1), api.value('E', 2), api.value('E', 3)];
        const isHome = k => { const x = k % 9, y = (k / 9) | 0; return y === HOME && (x === 2 || x === 6); };
        const occP = new Uint8Array(90);
        for (let k = 0; k < 90; k++) occP[k] = board[k] ? 1 : 0;
        const units = EUnits.map(p => ({ id: p.id, star: p.star, sq: sq(p.x, p.y) }));
        for (let i = 0; i < units.length; i++) occP[units[i].sq] = 2;
        const pathClear = (from, path) => {
          for (let i = 0; i < path.length; i++) {
            const k = path[i];
            if (k === from) continue;
            if (occP[k]) return false;
          }
          return true;
        };
        const stateVal = us => {
          let v = 0, n = 0;
          for (let i = 0; i < us.length; i++) {
            if (!us[i]) continue;
            n++;
            v += EV[us[i].star];
            if (isHome(us[i].sq)) v -= 150;
            const ux = us[i].sq % 9;
            if (ux === 0 || ux === 8) v -= 120;   /* 贴边以后凑不出合并点 */
          }
          /* 象位空着且没到上限 → 每 12s 白补一只 1 星象。这是白拿的子力，必须算进估值 */
          if (n < cfg.eMax) {
            let empty = 0;
            if (!us.some(u => u && isHome(u.sq) && u.sq % 9 === 2)) empty++;
            if (!us.some(u => u && isHome(u.sq) && u.sq % 9 === 6)) empty++;
            v += 180 * empty;
          }
          return v;
        };
        const opts = us => {
          const out = [];
          for (let i = 0; i < us.length; i++) {
            const u = us[i];
            if (!u) continue;
            const ps = EPATH[u.star][u.sq];
            for (let m = 0; m < ps.length; m++) {
              if (occP[ps[m].dst]) continue;
              if (!pathClear(u.sq, ps[m].via)) continue;
              out.push({ i: i, j: -1, star: u.star, dst: ps[m].dst, via: ps[m].via });
            }
          }
          for (let i = 0; i < us.length; i++) {
            const u = us[i];
            if (!u || u.star >= 3) continue;
            for (let j = i + 1; j < us.length; j++) {
              const w = us[j];
              if (!w || w.star !== u.star) continue;
              const pi = EPATH[u.star][u.sq], pj = EPATH[w.star][w.sq];
              for (let m = 0; m < pi.length; m++) {
                if (occP[pi[m].dst] || !pathClear(u.sq, pi[m].via)) continue;
                for (let n = 0; n < pj.length; n++) {
                  if (pj[n].dst !== pi[m].dst || !pathClear(w.sq, pj[n].via)) continue;
                  out.push({ i: i, j: j, star: u.star, dst: pi[m].dst, via: pi[m].via, via2: pj[n].via });
                  break;
                }
              }
            }
          }
          return out;
        };
        const v0 = stateVal(units);
        let bestScore = v0 + 40, bestPlan = null, nodes = 0;
        const dfs = (us, depth, cost, first, merged) => {
          if (++nodes > 700) return;
          const tot = stateVal(us) - cost;
          if (tot > bestScore) { bestScore = tot; bestPlan = first; }
          if (depth === 0) return;
          const os = opts(us);
          for (let q = 0; q < os.length; q++) {
            const o = os[q];
            const a = us[o.i], b = o.j >= 0 ? us[o.j] : null;
            const sa = a.sq, sb = b ? b.sq : -1;
            occP[sa] = 0; if (b) occP[sb] = 0;
            occP[o.dst] = 2;
            const na = { id: a.id, star: o.j >= 0 ? o.star + 1 : o.star, sq: o.dst };
            us[o.i] = na; if (b) us[o.j] = null;
            let c = cost + 50 + 20 * (o.star + 1) + (o.j >= 0 ? 30 : 0);
            let f = first;
            if (!f) {
              const gx = o.dst % 9, gy = (o.dst / 9) | 0;
              const dur = (o.star + 1) * per.E;
              let rk;
              if (o.j >= 0) {
                occP[sb] = 1;
                rk = exposure(EUnits[o.i], gx, gy, dur, 2 * cool.E, -1).risk;
                occP[sb] = 0;
              } else {
                rk = exposure(EUnits[o.i], gx, gy, dur, cool.E, -1).risk;
              }
              c += rk * EV[o.j >= 0 ? o.star + 1 : o.star] * 0.5;
              f = { id: a.id, mate: b ? b.id : -1, dst: o.dst, star: o.star, risk: rk };
            }
            dfs(us, depth - 1, c, f, merged || o.j >= 0);
            us[o.i] = a; if (b) us[o.j] = b;
            occP[o.dst] = 0; occP[sa] = 2; if (b) occP[sb] = 2;
          }
        };
        dfs(units, 3, 0, null, false);
        /* 只有"最终真的合得起来"的规划才值得抢名额；纯挪位让常规打分去决定 */
        if (bestPlan && (bestPlan.mate >= 0 || bestScore - v0 > 300)) {
          const gx = bestPlan.dst % 9, gy = (bestPlan.dst / 9) | 0;
          /* 合并要两只象同时在途（占 2 个名额），而且必须两只都闲着才凑得出来 ——
             所以给合并远高于普通走动的优先级，别让炮抢宫位这类单子把名额吃光。 */
          const boost = bestPlan.mate >= 0
            ? 1200 + (bestScore - v0) * 2
            : 420 + (bestScore - v0);
          if (bestPlan.mate < 0) {
            for (let i = 0; i < actions.length; i++) {
              const a = actions[i];
              if (a.p.id === bestPlan.id && !a.fire && a.g.x === gx && a.g.y === gy) {
                if (a.score < boost) a.score = boost;
              }
            }
          } else {
            const pa = own.find(p => p.id === bestPlan.id);
            const pb = own.find(p => p.id === bestPlan.mate);
            const first = (palace(pa.x, pa.y, SIDE) && !palace(pb.x, pb.y, SIDE)) ? pb : pa;
            const second = first === pa ? pb : pa;
            actions.push({
              p: first, g: { x: gx, y: gy, kind: 'move' }, score: boost,
              fire: false, travel: (bestPlan.star + 1) * per.E, pair: second,
              dead: -1, guaranteed: false
            });
          }
        }
      }

      if (!actions.length) return [];

      /* ---------- 排序与名额分配 ---------- */
      const reserve = kingEta < per.K + cool.K + unit && !king.moving;
      actions.sort((a, b) => (b.score - a.score) || (a.travel - b.travel) || (a.p.id - b.p.id));
      /* 一只子如果最优招是炮击，就让它先开炮（否则名额被移动占满后炮击发不出去） */
      const prefer = Object.create(null);
      for (let i = 0; i < actions.length; i++) if (!(actions[i].p.id in prefer)) prefer[actions[i].p.id] = actions[i].fire;
      actions.sort((a, b) =>
        (Number(b.fire && prefer[b.p.id]) - Number(a.fire && prefer[a.p.id])) ||
        (b.score - a.score) || (a.travel - b.travel) || (a.p.id - b.p.id));

      const out = [], used = new Set(), claimed = new Set();
      let kingOrdered = false;
      const issue = (a, sc) => {
        out.push({ id: a.p.id, x: a.g.x, y: a.g.y, append: false });
        used.add(a.p.id);
        if (!a.fire) { claimed.add(sq(a.g.x, a.g.y)); dest[a.p.id] = { x: a.g.x, y: a.g.y }; }
        if (a.p.type === 'K') kingOrdered = true;
        if (a.pair) {
          out.push({ id: a.pair.id, x: a.g.x, y: a.g.y, append: false });
          used.add(a.pair.id);
          dest[a.pair.id] = { x: a.g.x, y: a.g.y };
        }
        slots -= sc;
      };
      for (let i = 0; i < actions.length; i++) {
        const a = actions[i];
        if (a.score <= 0 || used.has(a.p.id) || claimed.has(sq(a.g.x, a.g.y))) continue;
        if (a.pair && used.has(a.pair.id)) continue;
        const free = a.p.type === 'R' && palace(a.p.x, a.p.y, SIDE) && !!myBond.R;
        const cost = a.fire ? 0 : a.pair ? 2 : a.p.type === 'S' ? 0.5 : free ? 0 : 1;
        if (cost > slots + 1e-9 || (a.fire && slots < 1)) continue;
        if (a.p.type !== 'K' && !a.clearing && reserve && !kingOrdered && slots - cost < 1) continue;
        if (a.fire && out.some(o => o.x === a.g.x && o.y === a.g.y)) continue;
        issue(a, cost);
      }

      /* ---------- 主动变招：局面停手太久且没有在途子/炮弹时，找一个安全的走法 ---------- */
      if (!out.length && !anyMoving && !shots.length && now - quietSince > 4000 + unit * 1.6) {
        let best = null;
        for (let i = 0; i < actions.length; i++) {
          const a = actions[i];
          if (a.fire || a.pair || a.p.type === 'K' || a.p.type === 'A') continue;
          if (used.has(a.p.id) || claimed.has(sq(a.g.x, a.g.y))) continue;
          const lp = lastPos[a.p.id];
          if (lp && lp.x === a.g.x && lp.y === a.g.y) continue;
          const r = exposure(a.p, a.g.x, a.g.y, a.travel, cool[a.p.type], -1);
          if (r.risk > 0.01) continue;
          const cost = a.p.type === 'S' ? 0.5 : 1;
          if (cost > slots + 1e-9) continue;
          if (!best || a.score > best.score) best = a;
        }
        if (best) { issue(best, best.p.type === 'S' ? 0.5 : 1); quietSince = now; }
      }

      if (!out.length) return [];
      /* 炮击排在最前：名额检查在起步那一刻做，炮要先于移动发出 */
      out.sort((a, b) => {
        const pa = own.find(p => p.id === a.id), pb = own.find(p => p.id === b.id);
        const fa = pa && pa.type === 'C' && board[sq(a.x, a.y)] ? 1 : 0;
        const fb = pb && pb.type === 'C' && board[sq(b.x, b.y)] ? 1 : 0;
        return fb - fa;
      });
      for (let i = 0; i < out.length; i++) lastPos[out[i].id] = { x: out[i].x, y: out[i].y };
      return out;
    }
  };
};
