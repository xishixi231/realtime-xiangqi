/**
 * 示例机器人 —— 复制这个文件改造成你自己的 AI。
 *
 *   node arena/runner/cli.js spar --bot ./arena/bots/example.js
 *
 * 约定：
 *   module.exports = ({ side, interval }) => ({ interval, onTurn(api) -> [{id,x,y,append}] })
 *   onTurn 返回空数组 = 本回合不下令。
 */

module.exports = function exampleBot(ctx) {
  const gap = (ctx && ctx.interval) || 600;

  return {
    interval: gap,

    onTurn(api) {
      const me = api.side;
      const t = api.t;

      /* 只有"闲着"的子能接新指令：没在移动、没在开火、队列空、冷却结束 */
      const idle = api.mine().filter(
        p => !p.moving && !p.busy && !p.q && t >= p.cdEnd
      );
      if (!idle.length) return [];

      const foeKing = api.foes().find(p => p.type === 'K');
      const acts = [];

      for (const p of idle) {
        const base = api.value(p.type);
        for (const g of api.legal(p.id)) {
          let s = 0;

          if (g.kind === 'fire') {
            /* 炮的远程击杀：收益极高，但必须先有弹药 */
            if (!p.ammo) continue;
            const v = api.at(g.x, g.y);
            if (!v) continue;
            s = api.value(v.type) * 1.6 + 30;
          } else if (g.kind === 'cap') {
            const v = api.at(g.x, g.y);
            if (!v) continue;
            s = api.value(v.type) * 0.9;
            /* 吃亏的交换不要（除非换掉对方的将） */
            if (api.value(v.type) < base * 0.6 && v.type !== 'K') s -= base * 0.5;
          } else {
            s = 6 - Math.abs(g.x - 4) * 0.6;              // 轻微的中路偏好
            if (p.type === 'C' && !p.ammo) {
              /* 没弹药的炮应该回炮位装填（那里快 3 倍） */
              const pads = api.pads(p.side);
              const dNow = Math.min(...pads.map(q => Math.abs(p.x - q.x) + Math.abs(p.y - q.y)));
              const dNew = Math.min(...pads.map(q => Math.abs(g.x - q.x) + Math.abs(g.y - q.y)));
              s += (dNow - dNew) * 55;
            }
          }

          /* 朝对方将的方向压上 */
          if (foeKing) s += (dist(p, foeKing) - dist(g, foeKing)) * 3;

          /* 别往敌人嘴边站：落点旁边有敌子就大幅扣分 */
          for (const q of api.foes()) {
            if (dist(q, g) <= 1) { s -= base * 0.45; break; }
          }

          /* 已经残血的子优先躲远点 */
          if (base > 300 && foeKing && dist(p, foeKing) < 3) s -= base * 0.15;

          acts.push({ id: p.id, x: g.x, y: g.y, append: false, s });
        }
      }

      acts.sort((a, b) => b.s - a.s);

      /* 并发上限由引擎控制，这里给 2 条就够；同一子不重复下令 */
      const out = [];
      const used = new Set();
      for (const a of acts) {
        if (out.length >= 2) break;
        if (used.has(a.id)) continue;
        used.add(a.id);
        out.push({ id: a.id, x: a.x, y: a.y, append: a.append });
      }
      return out;
    }
  };
};

function dist(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}
