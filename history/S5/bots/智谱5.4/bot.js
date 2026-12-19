/* 智谱5.4 — 并发纪律 + 观测威胁逃跑 + 炮位狙击 + 兵海试探 + 双象汇合 */
module.exports = function (ctx) {
  const ME = (ctx && ctx.side) || 'r';
  const FOE = ME === 'r' ? 'b' : 'r';
  const FWD = ME === 'r' ? -1 : 1;
  const inPal = (x, y, s) => x >= 3 && x <= 5 && (s === 'r' ? y >= 7 : y <= 2);
  const K2 = (x, y) => x * 10 + y;
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];

  return {
    interval: 300,
    onTurn(api) {
      const t = api.t, cfg = api.cfg;
      const mine = api.mine(), foes = api.foes();
      const maxMov = cfg.maxMov || 3;
      const U = cfg.moveMs / 5000;
      const out = [];
      const rateCache = {};
      const rt = ty => rateCache[ty] || (rateCache[ty] = api.rate(ty));
      const perTile = ty => cfg.moveMs * rt(ty).spd;
      const foeK = foes.find(p => p.type === 'K');

      /* ---- 静止子占位表（移动子不占格） ---- */
      const occ = new Map();
      for (const p of api.pieces) if (!p.moving) occ.set(K2(p.x, p.y), p);

      /* ---- 观测威胁图 inc：敌炮弹落点 / 敌移动子终点 / 敌已装填炮的瞄准 ---- */
      const inc = new Map();
      const addT = (x, y, t1, src) => {
        const k = K2(x, y), c = inc.get(k);
        if (!c || t1 < c.t1) inc.set(k, { t1: t1, src: src });
      };
      for (const s of api.shots) if (s.side === FOE) addT(s.x, s.y, s.t1, null);
      for (const p of foes) if (p.moving) addT(p.moving.x, p.moving.y, p.moving.t1, p);
      const foeDirect = foes.some(p => p.type === 'C' && !p.moving && inPal(p.x, p.y, FOE));
      const foeCPer = cfg.moveMs * 0.8;
      for (const c of foes) {
        if (c.type !== 'C' || c.moving || !c.ammo || t < c.cdEnd) continue;
        for (const d of DIRS) {
          let x = c.x + d[0], y = c.y + d[1], screen = null;
          while (x >= 0 && x <= 8 && y >= 0 && y <= 9) {
            const v = occ.get(K2(x, y));
            if (v) {
              if (!screen) {
                if (foeDirect && v.side === ME) {
                  addT(x, y, t + (Math.abs(x - c.x) + Math.abs(y - c.y)) * foeCPer / cfg.shotSpeed, c);
                  break;
                }
                screen = v;
              } else {
                if (v.side === ME) addT(x, y, t + (Math.abs(x - c.x) + Math.abs(y - c.y)) * foeCPer / cfg.shotSpeed, c);
                break;
              }
            }
            x += d[0]; y += d[1];
          }
        }
      }

      /* ---- 并发占用 ---- */
      let used = 0;
      for (const p of mine) if (p.moving) used += p.type === 'S' ? 0.5 : 1;
      let planned = 0;
      const canGo = cost => used + planned + cost <= maxMov + 1e-6;
      let foeUsed = 0;
      for (const p of foes) if (p.moving) foeUsed += p.type === 'S' ? 0.5 : 1;
      const foeFree = maxMov - foeUsed;

      /* ---- 我方受威胁清单（含移动子落点受威胁） ---- */
      const threatList = [];
      for (const p of mine) {
        if (p.moving) {
          const d = inc.get(K2(p.moving.x, p.moving.y));
          if (d && d.t1 > p.moving.t1) threatList.push({ p: p, th: d, landing: true });
          continue;
        }
        const th = inc.get(K2(p.x, p.y));
        if (th) threatList.push({ p: p, th: th, landing: false });
      }

      /* ---- 将：只在观测到威胁时走，选余量最大的落点 ---- */
      const king = mine.find(p => p.type === 'K');
      if (king && !king.moving && !king.busy && !king.q && t >= king.cdEnd && inc.has(K2(king.x, king.y))) {
        let best = null;
        for (const g of api.legal(king.id)) {
          if (g.kind !== 'move' || inc.has(K2(g.x, g.y))) continue;
          let margin = 99;
          for (const w of threatList) {
            const s = w.th.src;
            if (s) margin = Math.min(margin, api.dist(g, s));
          }
          const travel = api.dist(king, g) * perTile('K');
          const sc = margin * 10 - travel * 0.002;
          if (!best || sc > best.sc) best = { sc: sc, x: g.x, y: g.y };
        }
        if (best) out.push({ id: king.id, x: best.x, y: best.y, append: false, pr: 200 });
      }

      /* ---- 受威胁子逃跑（兵不逃：会复活且裁决计满值，省并发位） ---- */
      const unrescued = [];
      threatList.sort((a, b) => api.value(b.p.type, b.p.star || 1) - api.value(a.p.type, a.p.star || 1));
      for (const w of threatList) {
        const p = w.p;
        if (p.type === 'K' || p.type === 'S' || w.landing) { unrescued.push(w); continue; }
        if (t >= p.cdEnd && !p.q && !p.busy && canGo(1)) {
          let best = null;
          for (const g of api.legal(p.id)) {
            if (g.kind !== 'move' || inc.has(K2(g.x, g.y))) continue;
            const travel = api.dist(p, g) * perTile(p.type);
            let sc = 40 - travel * 0.002;
            if (w.th.src) sc += api.dist(g, w.th.src) * 3;
            if (p.type === 'A' && !inPal(g.x, g.y, ME)) sc -= 60;  // 士留宫保替死
            if (p.type === 'E' && !inPal(g.x, g.y, ME)) sc -= 30;  // 象留宫保疾行
            if (!best || sc > best.sc) best = { sc: sc, x: g.x, y: g.y };
          }
          if (best) {
            out.push({ id: p.id, x: best.x, y: best.y, append: false, pr: 100 + api.value(p.type, p.star || 1) / 10 });
            planned += 1;
          } else unrescued.push(w);
        } else unrescued.push(w);
      }
      const rescueNeed = unrescued.reduce((s, w) => s + (w.p.type === 'S' ? 0.5 : 1), 0);

      /* ---- 投机危险：给将预留 1 个并发位；非保证行动前查被瞄子能否拿到名额 ---- */
      const foeArmedC = foes.some(p => p.type === 'C' && !p.moving && p.ammo);
      const palC = { x: 4, y: ME === 'r' ? 8 : 2 };
      const foeNear = foes.some(p => (p.type === 'R' || p.type === 'H' || p.type === 'C') && api.dist(p, palC) <= 6);
      const reserve1 = (foeArmedC || foeNear) ? 1 : 0;
      const gateOK = cost => {
        if (!canGo(cost)) return false;
        if (rescueNeed > 0 && used + planned + cost + rescueNeed > maxMov + 1e-6) return false;
        if (reserve1 > 0 && used + planned + cost + 1 > maxMov + 1e-6) return false;
        return true;
      };

      /* ---- 吃子（走到吃）：按受害者逃逸延迟建概率模型 ---- */
      for (const p of mine) {
        if (p.type === 'K' || p.moving || p.busy || p.q || t < p.cdEnd) continue;
        const cost = p.type === 'S' ? 0.5 : 1;
        for (const g of api.legal(p.id)) {
          if (g.kind !== 'cap') continue;
          const v = occ.get(K2(g.x, g.y));
          if (!v) continue;
          const travel = api.dist(p, g) * perTile(p.type);
          const prob = (v.cdEnd <= t + travel && foeFree > 0) ? 0.5 : 0.88;
          let ev = v.type === 'S' ? 12 : api.value(v.type, v.star || 1) * prob;  // 吃兵无子利
          if (inc.has(K2(g.x, g.y))) ev -= api.value(p.type, p.star || 1) * 0.8;
          ev -= travel * 0.006 * U;
          if (ev > 60 && canGo(cost)) {
            out.push({ id: p.id, x: g.x, y: g.y, append: false, pr: 55 + ev / 100 });
            planned += cost;
          }
        }
      }

      /* ---- 炮击：不占并发位；命中概率 = 受害者冷却 + 对方空余并发位 ---- */
      for (const c of mine) {
        if (c.type !== 'C' || c.moving || c.busy || !c.ammo || c.q || t < c.cdEnd) continue;
        let best = null;
        for (const g of api.legal(c.id)) {
          if (g.kind !== 'fire' && g.kind !== 'shoot') continue;
          const v = occ.get(K2(g.x, g.y));
          if (!v || v.side !== FOE) continue;
          const fl = api.dist(c, v) * perTile('C') / cfg.shotSpeed;
          const prob = (v.cdEnd <= t + fl && foeFree > 0) ? (v.type === 'K' ? 0.45 : 0.4) : 0.92;
          const ev = api.value(v.type, v.star || 1) * prob;
          if (!best || ev > best.ev) best = { ev: ev, x: g.x, y: g.y };
        }
        if (best && best.ev > 140 * U) out.push({ id: c.id, x: best.x, y: best.y, append: false, pr: 60 });
      }

      /* ---- 双象汇合：同星同落点、落地差 ≤600ms，需 2 个并发位 ----
         注意：引擎的 legal 只产出 'move'/'cap'，从不产出 'merge'（汇合靠
         "两只各自飞向同一空格且同时落地" 在引擎内判定），所以这里必须用
         kind==='move' 找出共同的空目标格，而不是筛 'merge'。 */
      const idleE = mine.filter(p => p.type === 'E' && !p.moving && !p.busy && !p.q && t >= p.cdEnd);
      const byTarget = new Map();
      for (const e of idleE) for (const g of api.legal(e.id)) {
        if (g.kind !== 'move') continue;
        const k = K2(g.x, g.y);
        if (occ.has(k)) continue;
        if (!byTarget.has(k)) byTarget.set(k, []);
        byTarget.get(k).push({ e: e, g: g });
      }
      const merges = [];
      for (const arr of byTarget.values()) {
        for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) {
          const a = arr[i], b = arr[j];
          if (a.e.star !== b.e.star || a.e.star >= 3) continue;
          const da = api.dist(a.e, a.g), db = api.dist(b.e, b.g);
          if (Math.abs(da - db) * perTile('E') > 550 * U) continue;
          const gain = api.value('E', a.e.star + 1) - api.value('E', a.e.star) * 2;
          merges.push({ gain: gain, a: a, b: b, x: a.g.x, y: a.g.y });
        }
      }
      merges.sort((a, b) => b.gain - a.gain);
      const mergedIds = new Set();
      for (const m of merges) {
        if (mergedIds.has(m.a.e.id) || mergedIds.has(m.b.e.id)) continue;
        if (!gateOK(2)) break;
        out.push({ id: m.a.e.id, x: m.x, y: m.y, append: false, pr: 70 });
        out.push({ id: m.b.e.id, x: m.x, y: m.y, append: false, pr: 70 });
        planned += 2;
        mergedIds.add(m.a.e.id); mergedIds.add(m.b.e.id);
      }

      /* ---- 兵：廉价试探兵力，安全前提下推进/横移（0.5 并发位） ---- */
      for (const s of mine) {
        if (s.type !== 'S' || s.moving || s.busy || s.q || t < s.cdEnd) continue;
        const d = s.turned ? -FWD : FWD;
        let best = null;
        for (const g of api.legal(s.id)) {
          if (g.kind !== 'move' || inc.has(K2(g.x, g.y))) continue;
          let sc = (g.y - s.y === d) ? 30 : 4;
          if (foeK) sc += (api.dist(s, foeK) - api.dist(g, foeK)) * 1.5;
          if (!best || sc > best.sc) best = { sc: sc, x: g.x, y: g.y };
        }
        if (best && best.sc >= 4 && gateOK(0.5)) {
          out.push({ id: s.id, x: best.x, y: best.y, append: false, pr: 20 });
          planned += 0.5;
        }
      }

      /* ---- 无弹炮回炮位（炮位装填 ×3；已在炮位绝不动，动了重置装填） ---- */
      const pads = api.pads(ME);
      for (const c of mine) {
        if (c.type !== 'C' || c.moving || c.busy || c.q || t < c.cdEnd || c.ammo) continue;
        if (pads.some(q => q.x === c.x && q.y === c.y)) continue;
        if (!gateOK(1)) break;
        let best = null;
        for (const q of pads) {
          if (occ.has(K2(q.x, q.y)) || inc.has(K2(q.x, q.y))) continue;
          const travel = api.dist(c, q) * perTile('C');
          if (!best || travel < best.travel) best = { travel: travel, x: q.x, y: q.y };
        }
        if (best) { out.push({ id: c.id, x: best.x, y: best.y, append: false, pr: 15 }); planned += 1; }
      }

      /* ---- 汇总：去重、限 12 条 ---- */
      out.sort((a, b) => (b.pr || 0) - (a.pr || 0));
      const seen = new Set(), fin = [];
      for (const o of out) {
        if (fin.length >= 12) break;
        if (seen.has(o.id)) continue;
        seen.add(o.id);
        fin.push({ id: o.id, x: o.x, y: o.y, append: false });
      }
      return fin;
    }
  };
};
