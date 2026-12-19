/* ============================================================================
   阶跃 · 即时象棋 bot
   ----------------------------------------------------------------------------
   思路（三句话）：

   1. **威胁地图**。每个格子估一件事：敌人最快多久之后能吃到"站在上面的子"。
      兵种按真实速度算（车直线、马两段、象斜滑、兵只能向前），飞行中的敌人
      要先落地再冷却。落点落进"到达时刻 + 自身冷却"窗口 = 危险格，大幅降权；
      飞行中的敌弹、敌炮此刻能瞄准的格，也按命中时刻计入危险。

   2. **将猎**。敌将每动一次有 6.4s 冷却，那是 guaranteed 击杀窗口——谁能
      在窗口内抵达就直接吃（有士先耗一只士，也很赚）。炮只打命中率真实的
      目标：敌子在冷却里（闪不了）、或目标就是将；乱打会浪费 7s 装填周期。

   3. **安全交换**。吃子前看反吃风险，吃亏的交换不干；士不离宫（替死盾）；
      将只往威胁最小的宫格躲；车马炮向敌将压迫，但绝不落进敌人嘴边。
      另外利用队列语义：移动中的子被重新下令时会"落地即续行"（不吃冷却），
      所以车马可以链式长奔，兵可以一路顶到对方宫前。
   ========================================================================== */

module.exports = function (ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const PAL = {
    r: { x0: 3, x1: 5, y0: 7, y1: 9 },
    b: { x0: 3, x1: 5, y0: 0, y1: 2 }
  };

  /* ------------------------------ 小工具 ------------------------------ */
  function inB(x, y) { return x >= 0 && x < 9 && y >= 0 && y < 10; }
  function inPal(side, x, y) {
    const p = PAL[side];
    return x >= p.x0 && x <= p.x1 && y >= p.y0 && y <= p.y1;
  }
  function md(ax, ay, bx, by) { return Math.abs(ax - bx) + Math.abs(ay - by); }
  function palDist(side, x, y) {
    const p = PAL[side];
    const dx = x < p.x0 ? p.x0 - x : (x > p.x1 ? x - p.x1 : 0);
    const dy = y < p.y0 ? p.y0 - y : (y > p.y1 ? y - p.y1 : 0);
    return dx + dy;
  }

  return {
    interval: 450,
    onTurn(api) {
      try { return think(api); } catch (e) { return []; }
    }
  };

  /* ============================== 主思考 ============================== */
  function think(api) {
    const t = api.t;
    const cfg = api.cfg || {};
    const MOVE = cfg.moveMs || 5000;
    const CDR = cfg.cdRatio != null ? cfg.cdRatio : 0.8;
    const SHOTV = cfg.shotSpeed || 2.5;
    const BT = cfg.types || {};
    const mine = api.mine(), foes = api.foes();
    if (!mine.length || !foes.length) return [];

    /* ---------- 速率表：己方用 api.rate（含羁绊），敌方用基础表+可观探测 ---------- */
    const myRate = {};
    for (const tp of ['R', 'H', 'C', 'E', 'A', 'K', 'S']) {
      const r = api.rate(tp) || { spd: 1, cd: 1 };
      myRate[tp] = { per: MOVE * r.spd, cd: MOVE * CDR * r.cd };
    }
    let foeBondH = false, foeBondE = false;
    for (const f of foes) {
      if (f.moving) continue;
      if (f.type === 'H' && inPal(FOE, f.x, f.y)) foeBondH = true;
      if (f.type === 'E' && inPal(FOE, f.x, f.y)) foeBondE = true;
    }
    const foePer = {}, foeCd = {};
    for (const tp of ['R', 'H', 'C', 'E', 'A', 'K', 'S']) {
      const b = BT[tp] || { spd: 1, cd: 1 };
      let spd = b.spd, cd = b.cd;
      if (foeBondH) {
        if (tp === 'R') { spd = BT.H.spd; cd = BT.H.cd; }
        else if (tp === 'H') { spd = BT.R.spd; cd = BT.R.cd; }
      }
      if (foeBondE && tp === 'E') spd = 0.7;
      foePer[tp] = MOVE * spd;
      foeCd[tp] = MOVE * CDR * cd;
    }

    const at = (x, y) => api.at(x, y);
    const king = mine.find(p => p.type === 'K');
    const foeKing = foes.find(p => p.type === 'K');
    if (!foeKing) return [];
    let foeShields = 0;
    for (const f of foes) if (f.type === 'A') foeShields++;
    const pads = api.pads(SIDE) || [];
    const fkx = foeKing.moving ? foeKing.moving.x : foeKing.x;
    const fky = foeKing.moving ? foeKing.moving.y : foeKing.y;
    const intruders = [];
    if (king) {
      for (const f of foes) {
        const fx = f.moving ? f.moving.x : f.x, fy = f.moving ? f.moving.y : f.y;
        const d = md(fx, fy, king.x, king.y);
        if (d <= 8) intruders.push({ x: fx, y: fy, v: api.value(f.type, f.star), d: d });
      }
    }
    function minIntruder(x, y) {
      let m = 99;
      for (const q of intruders) { const d = md(q.x, q.y, x, y); if (d < m) m = d; }
      return m;
    }
    /* 军情：重兵（车/炮/马）贴到将身边 → 全军回防，别再无脑压上 */
    let emergency = false;
    for (const q of intruders) if (q.v >= 300 && q.d <= 5) emergency = true;

    /* ---------- 象：家位 / 合并会合点 ---------- */
    const E_HOMES = SIDE === 'r' ? [[2, 9], [6, 9]] : [[2, 0], [6, 0]];
    const myEs = mine.filter(p => p.type === 'E');
    const myAs = mine.filter(p => p.type === 'A');
    function E_HOME_NEAREST(x, y) {
      let m = 99;
      for (const h of E_HOMES) { const d = md(x, y, h[0], h[1]); if (d < m) m = d; }
      return m;
    }
    function mergeRendez(x, y, n, mp) {
      // 伙伴象的对角端点（距离 n 的四个斜格）＝能触发合并的会合点
      const mx = mp.moving ? mp.moving.x : mp.x, my = mp.moving ? mp.moving.y : mp.y;
      let m = 99;
      const rs = [[mx + n, my + n], [mx + n, my - n], [mx - n, my + n], [mx - n, my - n]];
      for (const r of rs) if (inB(r[0], r[1])) { const d = md(x, y, r[0], r[1]); if (d < m) m = d; }
      return m;
    }

    /* ---------- 威胁地图：每格"敌人最快多久能吃到上面的子" ---------- */
    const threat = new Array(90).fill(Infinity);
    const thFoe = new Array(90).fill(0);    // 最小值来自哪个敌人
    const th2 = new Array(90).fill(Infinity); // 次小值（排除最小值来源后的威胁）
    const shotAt = new Array(90).fill(Infinity);    // 飞行中的敌弹 → 命中时刻
    const cannonAt = new Array(90).fill(Infinity);  // 敌炮现在开火 → 命中时刻
    const cPer = MOVE * (BT.C ? BT.C.spd : 0.8);

    for (const s of (api.shots || [])) {
      if (s.side === SIDE) continue;
      const i = s.y * 9 + s.x;
      if (s.t1 < shotAt[i]) shotAt[i] = s.t1;
    }
    for (const f of foes) {
      if (f.type !== 'C' || !f.ammo || f.busy) continue;
      const tg = api.legal(f.id) || [];
      for (const g of tg) {
        if (g.kind !== 'fire' && g.kind !== 'shoot') continue;
        const imp = t + Math.max(1, md(f.x, f.y, g.x, g.y)) * cPer / SHOTV;
        const i = g.y * 9 + g.x;
        if (imp < cannonAt[i]) cannonAt[i] = imp;
      }
    }
    for (const f of foes) {
      const per = foePer[f.type], cd = foeCd[f.type], mv = f.moving;
      for (let y = 0; y < 10; y++) {
        for (let x = 0; x < 9; x++) {
          let eta;
          if (mv) {
            const land = mv.t1 > t ? mv.t1 - t : 0;
            if (mv.x === x && mv.y === y) eta = land;
            else eta = land + cd + foeTravel(mv.x, mv.y, f.type, f.star, per, cd, x, y);
          } else {
            const cdLeft = f.cdEnd > t ? f.cdEnd - t : 0;
            eta = cdLeft + foeTravel(f.x, f.y, f.type, f.star, per, cd, x, y);
          }
          const ii = y * 9 + x;
          if (eta < threat[ii]) { th2[ii] = threat[ii]; thFoe[ii] = f.id; threat[ii] = eta; }
          else if (f.id !== thFoe[ii] && eta < th2[ii]) { th2[ii] = eta; }
        }
      }
    }

    /* ---------- 落点危险判定 ----------
       hard = 落地后连一格都逃不掉（冷却 + 自身一格耗时 + 反应余量）；
       soft = 再晚一点到，但意味着"必须一直逃"，烧节奏，也降权。
       飞行中的敌弹 / 敌炮直射按精确命中时刻算（在冷却里被打中 = 必中）。 */
    function dangerAt(gx, gy, A, cdw, per, exceptFoe) {
      const i = gy * 9 + gx;
      const esc = cdw + per + 1500;
      let hard = false, soft = false;
      const th = (exceptFoe != null && thFoe[i] === exceptFoe) ? th2[i] : threat[i];
      if (th <= A + cdw) hard = true;
      else if (th <= A + cdw + 2500) soft = true;
      const sa = shotAt[i];
      if (sa > A && sa <= A + cdw) hard = true;
      else if (sa > A && sa <= A + cdw + 2500) soft = true;
      const ca = cannonAt[i];
      if (ca > A && ca <= A + cdw) hard = true;
      else if (ca > A && ca <= A + cdw + 2500) soft = true;
      return { hard: hard, soft: soft, th: th };
    }

    /* ---------- 行军耗时（己方，单条指令内多腿不吃冷却） ---------- */
    function travelMine(p, gx, gy, ox, oy) {
      const px = ox == null ? p.x : ox, py = oy == null ? p.y : oy;
      const per = myRate[p.type].per;
      if (p.type === 'R' || p.type === 'C') return md(px, py, gx, gy) * per;
      if (p.type === 'H') return 2 * per;
      if (p.type === 'E') return Math.abs(gx - px) * per;
      return per;
    }

    /* ---------- 战略项 ---------- */
    function strategic(p, g, ox, oy) {
      const px = ox == null ? p.x : ox, py = oy == null ? p.y : oy;
      let s = 0;
      if (p.type === 'K') {
        // 将：安全第一；往宫深处躲（红贴 y=9、黑贴 y=0），其次宫中心留退路
        const th = Math.min(threat[g.y * 9 + g.x], 30000);
        const depth = SIDE === 'r' ? (g.y - 7) : (2 - g.y);
        return th * 0.05 + depth * 40 + (4 - Math.abs(g.x - 4)) * 6;
      }
      if (p.type === 'S') {
        s += (palDist(FOE, px, py) - palDist(FOE, g.x, g.y)) * 55;
        s += (4 - Math.abs(g.x - 4)) * 10;
      } else if (p.type === 'C') {
        if (!p.ammo) {
          let d0 = 99, d1 = 99;
          for (const q of pads) {
            d0 = Math.min(d0, md(px, py, q.x, q.y));
            d1 = Math.min(d1, md(g.x, g.y, q.x, q.y));
          }
          s += (d0 - d1) * 45;
        } else {
          s += (md(px, py, fkx, fky) - md(g.x, g.y, fkx, fky)) * (emergency ? 0.5 : 2.0);
        }
      } else if (p.type === 'A') {
        // 替死盾：原地待命就是最大贡献；要躲也是往宫深处躲，绝不往宫前漂
        s += (SIDE === 'r' ? (g.y - 7) : (2 - g.y)) * 70;
      } else if (p.type === 'E') {
        if (p.star >= 2) {
          // 2 星以上能过河，可以参战
          s += (md(px, py, fkx, fky) - md(g.x, g.y, fkx, fky)) * (emergency ? 0.5 : 1.6);
        } else {
          // 1 星象不过河：守家；有同星伙伴时走向"合并点"（伙伴的对角端点）
          s -= (E_HOME_NEAREST(g.x, g.y) - E_HOME_NEAREST(px, py)) * 20;
          let mp = null, mpd = 99;
          for (const q of myEs) {
            if (q.id === p.id || q.star !== p.star || q.star >= 3) continue;
            const d = md(px, py, q.x, q.y);
            if (d < mpd) { mpd = d; mp = q; }
          }
          if (mp) {
            const n = p.star + 1;
            s += (mergeRendez(px, py, n, mp) - mergeRendez(g.x, g.y, n, mp)) * 60;
          }
        }
      } else {
        // 车 / 马：向敌将压迫（紧急军情时停止无脑压上）
        s += (md(px, py, fkx, fky) - md(g.x, g.y, fkx, fky)) * (emergency ? 0.5 : 2.6);
      }
      /* 别用自己的子堵死将/仕的活路：非将/仕的子落进宫里、且紧贴将或仕 = 重罚。
         （实测：车停在 (4,8)，两个仕和将同时 legal=[]，只能站着挨炮）
         真有事（吃宫里入侵者）时吃子的分远超这个罚款。 */
      if (p.type !== 'K' && p.type !== 'A' && king && inPal(SIDE, g.x, g.y)) {
        let block = md(g.x, g.y, king.x, king.y) <= 1;
        if (!block) for (const q of myAs) if (md(g.x, g.y, q.x, q.y) <= 1) { block = true; break; }
        if (block) s -= 500;
      }
      /* 回防引力：按"离将多远"分档——身边的子全力回防，远征的子也要往家挪 */
      if (intruders.length && king) {
        const dk = md(px, py, king.x, king.y);
        const w = emergency
          ? (dk <= 8 ? 12.0 : (dk <= 12 ? 7.0 : 3.0))   // 重兵贴将：全力回防拦截
          : (dk <= 6 ? 3.5 : (dk <= 10 ? 1.8 : 0.7));
        s += (minIntruder(px, py) - minIntruder(g.x, g.y)) * w;
      }
      return s;
    }

    /* ---------- 单个 (子, 落点) 打分 ---------- */
    function scoreTarget(p, g, A, fromMoving, ox, oy) {
      const cdw = myRate[p.type].cd;
      const val = p.type === 'K' ? 1500 : api.value(p.type, p.star);
      /* 吃子时，目标自己马上就被吃掉，不该由它来判定落点危险 */
      const capV = g.kind === 'cap' ? at(g.x, g.y) : null;
      const dg = dangerAt(g.x, g.y, A, cdw, myRate[p.type].per, capV ? capV.id : null);
      let s = 0;

      /* 士是将的替死盾：不主动挪窝。只有当前格子已经危险、或能吃到人时才动 */
      if (p.type === 'A' && g.kind === 'move') {
        const cx = fromMoving && ox != null ? ox : p.x;
        const cy = fromMoving && oy != null ? oy : p.y;
        const stayW = Math.max(p.cdEnd > t ? p.cdEnd - t : 0, 5000);
        const dg0 = dangerAt(cx, cy, t, stayW, myRate[p.type].per);
        if (!dg0.hard && !dg0.soft) return -1e9;
      }

      if (g.kind === 'cap') {
        const v = capV;
        const vv = v ? api.value(v.type, v.star) : 0;
        // 目标在冷却里 / 落地即进冷却 → 它闪不掉，必中
        const guaranteed = !!v && ((v.cdEnd > A) || (v.moving && v.moving.t1 <= A && v.cdEnd > A));
        const pHit = v ? (guaranteed ? 1 : (v.type === 'K' ? 0.45 : 0.25)) : 0;
        let gain = vv * pHit;
        if (v && v.type === 'K') gain = (foeShields > 0 ? 1e6 : 1e8) * pHit;
        s += gain;
        if (dg.hard) s -= val * 1.6; else if (dg.soft) s -= val * 0.65;
        if (dg.hard && vv >= val * 1.05) s += val;   // 反吃也赚，就吃
        if (v && king && md(v.x, v.y, king.x, king.y) <= 2) s += 350;
      } else if (g.kind === 'fire' || g.kind === 'shoot') {
        if (!p.ammo) return -1e9;
        const v = at(g.x, g.y);
        if (!v) return -1e9;
        const dd = md(p.x, p.y, g.x, g.y);
        const impact = t + Math.max(1, dd) * myRate.C.per / SHOTV;
        let pHit;
        if (v.moving) {
          if (v.moving.t1 <= impact) {
            const cdv = foeCd[v.type];
            pHit = impact <= v.moving.t1 + cdv ? 1 : 0.3;
          } else pHit = 0.03;   // 命中时它还在天上 → 打空
        } else {
          pHit = v.cdEnd > impact ? 1 : (v.type === 'K' ? 0.5 : 0.15);
        }
        let gain = api.value(v.type, v.star) * pHit * 1.4;
        if (v.type === 'K') gain = Math.max(gain, (foeShields > 0 ? 1e6 : 1e8) * pHit);
        s += gain;
        // 开炮后炮要原地站到弹着+冷却，自己落点危险要扣
        const dg0 = dangerAt(p.x, p.y, t, cdw, myRate[p.type].per);
        if (dg0.hard) s -= val * 0.8; else if (dg0.soft) s -= val * 0.3;
      } else if (g.kind === 'merge') {
        s += 260;   // 200 → 520，赚 320，但合并后冷却翻倍，要求落点安全
        if (dg.hard) s -= val * 1.2; else if (dg.soft) s -= val * 0.5;
      } else {
        if (dg.hard) s -= val * 1.7; else if (dg.soft) s -= val * 0.7; else s += val * 0.12;
        if (!fromMoving) {
          const stayW = Math.max(p.cdEnd > t ? p.cdEnd - t : 0, 5000);
          const dg0 = dangerAt(p.x, p.y, t, stayW, myRate[p.type].per);
          if (dg0.hard) s += val * 1.3; else if (dg0.soft) s += val * 0.55;
        }
        s += strategic(p, g, ox, oy);
      }
      return s;
    }

    /* ---------- 己方走法生成（只给"移动中的子"续行用） ---------- */
    function genSteps(px, py, p) {
      const out = [];
      const push = (x, y, kind) => { if (inB(x, y)) out.push({ x: x, y: y, kind: kind }); };
      const T = p.type;
      if (T === 'R' || T === 'C') {
        const dirs = [[0, 1], [0, -1], [1, 0], [-1, 0]];
        for (let i = 0; i < 4; i++) {
          const dx = dirs[i][0], dy = dirs[i][1];
          let x = px + dx, y = py + dy;
          while (inB(x, y)) {
            const o = at(x, y);
            if (!o) push(x, y, 'move');
            else { if (o.side !== SIDE) push(x, y, 'cap'); break; }
            x += dx; y += dy;
          }
        }
      } else if (T === 'H') {
        const J = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
        for (let i = 0; i < 8; i++) {
          const dx = J[i][0], dy = J[i][1];
          const x = px + dx, y = py + dy;
          if (!inB(x, y)) continue;
          const lx = Math.abs(dx) === 1 ? px : px + (dx > 0 ? 1 : -1);
          const ly = Math.abs(dx) === 1 ? py + (dy > 0 ? 1 : -1) : py;
          if (at(lx, ly)) continue;
          const o = at(x, y);
          if (!o) push(x, y, 'move'); else if (o.side !== SIDE) push(x, y, 'cap');
        }
      } else if (T === 'E') {
        const n = p.star + 1;
        const dirs = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
        for (let i = 0; i < 4; i++) {
          const dx = dirs[i][0], dy = dirs[i][1];
          let blocked = false;
          for (let k = 1; k < n; k++) {
            const mx = px + dx * k, my = py + dy * k;
            if (!inB(mx, my) || at(mx, my)) { blocked = true; break; }
          }
          if (blocked) continue;
          const x = px + dx * n, y = py + dy * n;
          if (!inB(x, y)) continue;
          if (p.star < 2 && (SIDE === 'r' ? y < 5 : y > 4)) continue;
          const o = at(x, y);
          if (!o) push(x, y, 'move');
          else if (o.side !== SIDE) push(x, y, 'cap');
          else if (o.type === 'E' && o.star === p.star && p.star < 3) push(x, y, 'merge');
        }
      } else if (T === 'A' || T === 'K') {
        const cand = T === 'A'
          ? [[-1, -1], [-1, 1], [1, -1], [1, 1]]
          : [[0, 1], [0, -1], [1, 0], [-1, 0]];
        for (let i = 0; i < cand.length; i++) {
          const x = px + cand[i][0], y = py + cand[i][1];
          if (!inPal(SIDE, x, y)) continue;
          const o = at(x, y);
          if (!o) push(x, y, 'move'); else if (o.side !== SIDE) push(x, y, 'cap');
        }
      } else if (T === 'S') {
        const d = SIDE === 'r' ? -1 : 1;
        const crossed = SIDE === 'r' ? py <= 4 : py >= 5;
        const cand = [[0, d]];
        if (crossed) cand.push([1, 0], [-1, 0]);
        for (let i = 0; i < cand.length; i++) {
          const x = px + cand[i][0], y = py + cand[i][1];
          if (!inB(x, y)) continue;
          const o = at(x, y);
          if (!o) push(x, y, 'move'); else if (o.side !== SIDE) push(x, y, 'cap');
        }
      }
      return out;
    }

    /* ---------- 候选指令 ---------- */
    const cands = [];

    // 静止的子：只接手“能立刻起步”的——冷却没好、或队列里已有指令的都不派。
    // （引擎对带队列的子按“排队指令的目标格”校验新令，改不动又锁不死，是僵尸令源头）
    let movCnt = 0;
    for (const p of mine) if (p.moving) movCnt++;
    let slots = Math.max(0, 3 - movCnt);   // 每方同时最多 3 个在动
    for (const p of mine) {
      if (p.moving || p.busy) continue;
      if (t < p.cdEnd || p.q > 0) continue;
      const tg = api.legal(p.id) || [];
      let best = null;
      for (let i = 0; i < tg.length; i++) {
        const g = tg[i];
        const A = t + travelMine(p, g.x, g.y, null, null);
        const s = scoreTarget(p, g, A, false, null, null);
        if (!best || s > best.s) best = { id: p.id, x: g.x, y: g.y, s: s, kind: g.kind };
      }
      if (!best) continue;
      /* 逃生优先：当前格子已经被人贴上脸的子，指令必须发出去——
         只发 4~8 条的话，逃命指令会被吃子/压将的高分指令挤掉（实测仕因此白挨炮）。 */
      {
        const stayW = Math.max(p.cdEnd > t ? p.cdEnd - t : 0, 5000);
        const dg0 = dangerAt(p.x, p.y, t, stayW, myRate[p.type].per);
        if (dg0.hard) best.s += 3000;
      }
      // 将的惰性：当前格子已经很安全就别乱挪（有得吃/有得打除外）。
      // 阈值取 24s——卒/车这类"慢刀"17s 后才到，但再坐下去就真被磨死了。
      if (p.type === 'K' && best.kind === 'move' && threat[p.y * 9 + p.x] > 24000) continue;
      // 将已经被贴上脸：哪怕没有完美落点也必须挪（站着不动必死）
      if (p.type === 'K' && best.kind === 'move') {
        const stayW = Math.max(p.cdEnd > t ? p.cdEnd - t : 0, 5000);
        const dg0 = dangerAt(p.x, p.y, t, stayW, myRate[p.type].per);
        if (dg0.hard || dg0.soft) best.force = true;
      }
      cands.push(best);
    }

    // 移动中的子：比较"落到目的地站着" vs "落地后续跑到别处"
    for (const p of mine) {
      if (!p.moving || p.busy) continue;
      const D = p.moving;
      const stayV = at(D.x, D.y);
      const stayG = { x: D.x, y: D.y, kind: stayV ? (stayV.side !== SIDE ? 'cap' : 'merge') : 'move' };
      const stayS = scoreTarget(p, stayG, D.t1, true, D.x, D.y);
      const tg = genSteps(D.x, D.y, p);
      let best = null;
      for (let i = 0; i < tg.length; i++) {
        const g = tg[i];
        const A = D.t1 + travelMine(p, g.x, g.y, D.x, D.y);
        const s = scoreTarget(p, g, A, true, D.x, D.y);
        if (!best || s > best.s) best = { id: p.id, x: g.x, y: g.y, s: s, kind: g.kind };
      }
      if (best && best.s > stayS + 30) { best.chain = true; cands.push(best); }
    }

    cands.sort((a, b) => (b.s - a.s) || (a.id - b.id));
    const out = [];
    const used = Object.create(null);
    for (let i = 0; i < cands.length; i++) {
      // 每回合最多 8 条：引擎有 64 条上限、3 个并发位，多发的会排进队列，
      // 关键时刻（逃命/回防）不能因为凑不齐位置而被丢掉。
      if (out.length >= 8) break;
      const c = cands[i];
      if (c.s < -900 && !c.force) continue;
      if (used[c.id]) continue;
      if (!c.chain) {
        if (slots <= 0) continue;   // 没空位就留着下回合——排队=锁死，比不动更糟
        slots--;
      }
      used[c.id] = 1;
      out.push({ id: c.id, x: c.x, y: c.y, append: false });
    }
    return out;
  }

  /* ---------- 敌人到某格的行军耗时（单条指令内多腿不吃冷却） ---------- */
  function foeTravel(fx, fy, tp, star, per, cd, tx, ty) {
    const dx = tx - fx, dy = ty - fy;
    const adx = Math.abs(dx), ady = Math.abs(dy);
    if (adx === 0 && ady === 0) return 0;
    if (tp === 'R') {
      if (dx === 0 || dy === 0) return (adx + ady) * per;
      return (adx + ady) * per + cd;            // 要拐弯 = 两条指令
    }
    if (tp === 'C') {
      /* 炮永远不会"落地吃"——它的合法目标里没有 cap，只会射击。
         把炮当车算行军时间会让自己的子不敢靠近蹲点的敌炮（实测：黑炮蹲我底线
         连狙仕/将三发，我的车就在两格外却以为靠近会被它落地吃）。
         炮的射击威胁由 cannonAt（可瞄准格 + 命中时刻）单独覆盖。 */
      return Infinity;
    }
    if (tp === 'H') {
      if ((adx === 1 && ady === 2) || (adx === 2 && ady === 1)) return 2 * per;
      const d = adx + ady;
      if (d <= 4) return 4 * per + cd;
      return 6 * per + 2 * cd;
    }
    if (tp === 'E') {
      const n = star + 1;
      if (adx === ady && adx >= 1 && adx <= n) return per * adx;
      const m = Math.max(adx, ady);
      const legs = Math.max(1, Math.ceil(m / n));
      return per * n * legs + cd * (legs - 1);
    }
    if (tp === 'A') return (adx === 1 && ady === 1 && inPal(FOE, tx, ty)) ? per : Infinity;
    if (tp === 'K') return (adx + ady === 1 && inPal(FOE, tx, ty)) ? per : Infinity;
    if (tp === 'S') {
      const fdir = FOE === 'r' ? -1 : 1;         // 黑卒向下(y+)，红兵向上(y-)
      const dyF = (ty - fy) * fdir;
      if (dyF < 0) return Infinity;              // 在我后面，追不上
      const crossed = FOE === 'r' ? fy <= 4 : fy >= 5;
      let steps = dyF;
      if (crossed) steps += Math.abs(tx - fx);
      else if (tx !== fx) steps = dyF + 1 + Math.abs(tx - fx);
      if (steps <= 0) return 0;
      return (steps - 1) * (per + cd) + per;     // 最后一步落地即吃，不用等冷却
    }
    return Infinity;
  }
};
