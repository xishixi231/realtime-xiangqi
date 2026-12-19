/* k3：以冷却窗口和落点安全为核心的轻量即时象棋 AI。 */
module.exports = function k3Bot() {
  return {
    interval: 300,
    onTurn(api) {
      const now = api.t;
      const mine = api.mine();
      const foes = api.foes();
      const moving = mine.filter(p => p.moving).length;
      const slots = Math.max(0, api.cfg.maxMov - moving);
      if (!slots) return [];

      const foeKing = foes.find(p => p.type === 'K');
      const myKing = mine.find(p => p.type === 'K');
      const occupied = new Map();
      for (const p of api.pieces) if (!p.moving) occupied.set(p.x + ',' + p.y, p);

      // 当前已能直接攻击各格的敌子；移动中的敌子没有合法攻击目标。
      const attacks = new Map();
      for (const f of foes) {
        if (f.moving || f.busy) continue;
        for (const z of api.legal(f.id)) {
          if (z.kind === 'cap' || z.kind === 'fire' || z.kind === 'shoot') {
            const key = z.x + ',' + z.y;
            if (!attacks.has(key)) attacks.set(key, []);
            attacks.get(key).push(f);
          }
        }
      }

      const kingThreat = myKing && attacks.get(myKing.x + ',' + myKing.y);
      const actions = [];
      for (const p of mine) {
        if (p.moving || p.busy || p.q || now < p.cdEnd) continue;
        const value = api.value(p.type, p.star);
        const fromKey = p.x + ',' + p.y;
        const hereAttackers = attacks.get(fromKey) || [];
        const endangered = hereAttackers.length > 0;
        const goals = api.legal(p.id);
        for (const g of goals) {
          const target = occupied.get(g.x + ',' + g.y);
          const afterAttackers = attacks.get(g.x + ',' + g.y) || [];
          let score = 0;
          const travel = travelTime(api, p, g);

          if (g.kind === 'fire' || g.kind === 'shoot') {
            if (!p.ammo || !target || target.side === api.side) continue;
            const flight = Math.max(1, manhattan(p, g)) * api.cfg.moveMs * api.rate('C').spd / api.cfg.shotSpeed;
            const gain = api.value(target.type, target.star);
            score = gain * 1.7 + 80;
            // 弹道抵达前就可能恢复行动的敌人，极易直接起步躲弹。
            if (target.cdEnd <= now + flight + 250 && target.type !== 'K') score -= gain * 1.25;
            if (target.type === 'K') score += 12000;
            if (target.type === 'A') score += 500;
          } else if (g.kind === 'cap') {
            if (!target || target.side === api.side) continue;
            const gain = api.value(target.type, target.star);
            score = gain + 90;
            if (target.type === 'K') score += 1000000;
            if (target.type === 'A' && foeKing) score += 250;
            if (gain < value && target.type !== 'K') score -= (value - gain) * 0.35;
          } else if (g.kind === 'merge') {
            score = 500 * p.star;
          } else {
            score = 12 - Math.abs(g.x - 4) * 1.5;
            if (foeKing) {
              const advance = manhattan(p, foeKing) - manhattan(g, foeKing);
              const weight = p.type === 'R' ? 19 : p.type === 'H' ? 15 : p.type === 'S' ? 9 : 3;
              score += advance * weight;
            }
            if (p.type === 'S') score += (api.side === 'r' ? p.y - g.y : g.y - p.y) * 16;
            if (p.type === 'C' && !p.ammo) {
              const pads = api.pads(api.side);
              const oldD = Math.min(...pads.map(q => manhattan(p, q)));
              const newD = Math.min(...pads.map(q => manhattan(g, q)));
              score += (oldD - newD) * 130;
              if (newD === 0) score += 90;
            }
            // 士、将和普通象优先维持九宫防线，不为小额推进分随意出走。
            if ((p.type === 'A' || p.type === 'E' || p.type === 'K') && !endangered) score -= 100;
          }

          // 落点若能立即被吃，按交换比处罚；杀将不受此限制。
          if (afterAttackers.length && (!target || target.type !== 'K')) {
            let cheapest = Infinity;
            for (const f of afterAttackers) cheapest = Math.min(cheapest, api.value(f.type, f.star));
            const risk = Math.max(0, value - cheapest * 0.65);
            score -= value * 0.55 + risk * 0.45;
          }
          if (endangered && g.kind !== 'fire' && g.kind !== 'shoot') {
            score += value * 0.55 + 70;
            if (!afterAttackers.length) score += value * 0.35;
          }
          if (p.type === 'K' && kingThreat) {
            score += afterAttackers.length ? -20000 : 30000;
          }
          // 长途移动收益随时间折损，参数随每局物理配置变化。
          if (g.kind !== 'cap' && g.kind !== 'fire' && g.kind !== 'shoot') {
            score -= travel / Math.max(1, api.cfg.moveMs) * 2;
          }
          score += api.rnd() * 0.01;
          actions.push({ id: p.id, x: g.x, y: g.y, score });
        }
      }

      actions.sort((a, b) => b.score - a.score);
      const out = [];
      const used = new Set();
      for (const a of actions) {
        if (used.has(a.id)) continue;
        // 完全无意义的等待优于让防守子送死；攻将、吃子和逃生仍优先执行。
        if (a.score < -120 && !kingThreat) continue;
        used.add(a.id);
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        if (out.length >= slots) break;
      }
      return out;
    }
  };
};

function manhattan(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function travelTime(api, p, g) {
  let legs = manhattan(p, g);
  if (p.type === 'H') legs = 2;
  else if (p.type === 'E') legs = p.star + 1;
  else if (p.type === 'A' || p.type === 'K' || p.type === 'S') legs = 1;
  return legs * api.cfg.moveMs * api.rate(p.type).spd;
}
