/**
 * swarm —— 兵海型陪练（规则 v2.1）
 *
 * 专门吃新规则的红利：**兵只占 0.5 个并发名额**。
 *
 * 别人的 bot 把兵当"便宜但慢"的消耗品，一个名额换一个兵；
 * swarm 把并发全给兵——上限 1 的时候两只兵同时走，上限 3 的时候五只兵一起压。
 * 车马炮只在"兵过不去"或者"将被打"的时候动。
 *
 * 它的存在是为了检验一件事：**选手有没有认真读 v2.1 的并发规则**。
 * 如果一只 bot 在 maxMov=1 的局里仍然一次只动一个子，它会被 swarm 用数量压死。
 *
 * 综合胜率不会高（兵太慢），但它在小并发局里的表现会明显好于其他流派——
 * 这种"随参数反向波动"正是补流派想要的东西。
 */
module.exports = function swarmBot(ctx) {
  const ME = ctx && ctx.side === 'b' ? 'b' : 'r';
  const FWD = ME === 'r' ? -1 : 1;

  return {
    interval: 120,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg || {};
      const maxMov = cfg.maxMov || 3;

      const mine = api.mine();
      const foes = api.foes();
      const king = mine.find(p => p.type === 'K');
      const enemyKing = foes.find(p => p.type === 'K');

      const idle = mine.filter(p => !p.moving && !p.busy && !p.q && t >= p.cdEnd);
      if (!idle.length) return [];

      /* 友军在途的落点不能占，否则会让整条命令卡住 */
      const reserved = {};
      for (const p of mine) {
        if (p.moving) reserved[p.moving.x + ',' + p.moving.y] = true;
      }

      const kingDanger = king ? dangerAt(king.x, king.y) : 0;

      const soldiers = [];
      const others = [];

      for (const p of idle) {
        const legal = api.legal(p.id);
        for (const g of legal) {
          if (reserved[g.x + ',' + g.y]) continue;
          const target = api.at(g.x, g.y);
          const isFire = g.kind === 'fire' || g.kind === 'shoot';
          if (isFire && !p.ammo) continue;

          if (p.type === 'S') {
            const s = soldierScore(p, g, target);
            if (s > 0) soldiers.push({ id: p.id, x: g.x, y: g.y, s });
          } else {
            const s = otherScore(p, g, target, kingDanger);
            if (s > 0) others.push({ id: p.id, x: g.x, y: g.y, s });
          }
        }
      }

      /* 先给兵，再考虑别的——这是这个 bot 的全部个性 */
      soldiers.sort((a, b) => b.s - a.s);
      others.sort((a, b) => b.s - a.s);

      const out = [];
      const used = {};
      let budget = maxMov;

      for (const a of soldiers) {
        if (used[a.id]) continue;
        if (0.5 > budget + 1e-9) break;
        used[a.id] = true;
        budget -= 0.5;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        if (budget < 0.5) break;
      }

      /* 剩下的名额（只有 ≥1 才够）给最能救命的那个非兵动作 */
      for (const a of others) {
        if (used[a.id]) continue;
        if (1 > budget + 1e-9) break;
        if (a.s < 120) break;                 // 非兵只在"值得"的时候动
        used[a.id] = true;
        budget -= 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        break;                                 // 一个就够，别抢兵的名额
      }

      return out;

      /* ---------------- 兵的评分 ---------------- */
      function soldierScore(p, g, target) {
        let s = 0;
        const dy = g.y - p.y;

        /* 向前（掉头的兵，前 = 往回） */
        const forward = p.turned ? -FWD : FWD;
        if (dy === forward && g.x === p.x) s += 55;

        /* 横走只在前进被堵时用 */
        if (dy === 0 && g.x !== p.x) s += 18;

        /* 吃子：兵吃子一般亏，只在吃掉挡路的或者拆士时做 */
        if (target && target.side !== ME) {
          const v = api.value(target.type, target.star);
          s += v * 0.35;
          if (target.type === 'A') s += 120;
        }

        /* 过河加分：到了对方半场才有横走权 */
        const crossed = ME === 'r' ? g.y <= 4 : g.y >= 5;
        if (crossed) s += 30;

        /* 到底线会掉头，之后再无前进空间，所以进底线略微降权 */
        const backRank = ME === 'r' ? 0 : 9;
        if (g.y === backRank) s -= 15;

        /* 别一个人冲太深：离本方最近的兵超过 3 行就等等 */
        const deepest = mine.filter(q => q.type === 'S')
          .reduce((m, q) => Math.min(m, ME === 'r' ? q.y : 9 - q.y), 9);
        const myDepth = ME === 'r' ? g.y : 9 - g.y;
        if (myDepth < deepest - 2) s -= 25;

        return s;
      }

      /* ---------------- 非兵的评分 ---------------- */
      function otherScore(p, g, target, danger) {
        let s = 0;

        if (p.type === 'K') {
          /* 将只做避险 */
          if (danger <= 0) return 0;
          const after = dangerAt(g.x, g.y);
          s = (danger - after) * 1.2 + (after < danger ? 300 : 0);
          return s;
        }

        /* 吃子：有便宜就吃 */
        if (target && target.side !== ME) {
          const v = api.value(target.type, target.star);
          s += v * 0.8;
        }

        /* 将被打时，能挡能杀就上 */
        if (danger > 0) {
          const d0 = distTo(g.x, g.y, king.x, king.y);
          s += (3 - d0) * 90;
          if (canReachKing(p, g)) s += 400;
        }

        /* 闲着也是闲着：朝对方将的方向挪，别占兵的路线 */
        if (!s) {
          const d0 = distTo(p.x, p.y, enemyKing.x, enemyKing.y);
          const d1 = distTo(g.x, g.y, enemyKing.x, enemyKing.y);
          s += (d0 - d1) * 12;
        }
        return s;
      }

      function canReachKing(p, g) {
        const legal = api.legal(p.id);
        return legal.some(x => x.x === enemyKing.x && x.y === enemyKing.y);
      }

      /* 被将死的紧迫度：敌子一步能到这格就给个正数 */
      function dangerAt(x, y) {
        let n = 0;
        for (const f of foes) {
          if (f.type === 'C' && !f.ammo) continue;
          const legal = api.legal(f.id);
          for (const g of legal) {
            if (g.x === x && g.y === y) { n += 1; break; }
          }
        }
        return n;
      }

      function distTo(x1, y1, x2, y2) {
        return Math.max(Math.abs(x1 - x2), Math.abs(y1 - y2));
      }
    }
  };
};
