/* ============================================================================
   Bradley–Terry 实力值
   ----------------------------------------------------------------------------
   积分榜只能告诉你"赢了几场"，说不出"赢了多强的对手"。BT 模型用两两对战的
   胜负关系反推每个人的实力，并且能给区间——两条区间重叠的人本来就分不出高下，
   这比硬排个 1、2、3 名更诚实。

   模型：
     s_i = exp(θ_i)                    （θ 就是实力值，可正可负）
     P(i 胜 j) = s_i / (s_i + s_j)
     和棋按"双方各得半分"处理

   拟合：带 L2 正则的梯度上升，锚点选手的 θ 固定为 0。
   为什么不用教科书上的 Zermelo 迭代：它要求每个选手至少赢过一局，否则 s→0、
   log(s) 发散。梯度上升对"从没赢过"的人只会给一个很小的负数，不会炸。

   锚点：baseline（默认 greedy）θ = 0。这样"实力值 0"有明确含义——和基准一样强。
   ========================================================================== */
'use strict';

const DEFAULT_ANCHOR = 'greedy';

/**
 * @param {Array<{a:string,b:string,scoreA:number}>} games
 * @param {{anchor?:string|string[], l2?:number, iters?:number, lr?:number}} [opt]
 * @returns {{players:Array<{name,theta,games,wins,losses,draws,ci:[number,number],score:number}>,
 *            anchor:string, spread:number}}
 */
function fit(games, opt) {
  opt = opt || {};
  const l2 = opt.l2 == null ? 2e-3 : opt.l2;
  const iters = opt.iters || 2000;
  const lr = opt.lr || 0.15;

  /* 收集选手 */
  const names = [];
  const seen = new Set();
  for (const g of games) {
    for (const n of [g.a, g.b]) {
      if (!seen.has(n)) { seen.add(n); names.push(n); }
    }
  }
  if (!names.length) return { players: [], anchor: null, spread: 0 };

  /* 锚点：默认 greedy；它不在场就取第一个选手 */
  let anchors = opt.anchor == null ? [DEFAULT_ANCHOR] : (Array.isArray(opt.anchor) ? opt.anchor : [opt.anchor]);
  anchors = anchors.filter(a => seen.has(a));
  if (!anchors.length) anchors = [names[0]];

  const idx = new Map(names.map((n, i) => [n, i]));
  const fixed = new Set(anchors.map(a => idx.get(a)));
  const G = games.map(g => ({
    i: idx.get(g.a), j: idx.get(g.b), y: g.scoreA
  }));

  const theta = run(G, names.length, fixed, { iters, lr, l2 });

  /* 平移到锚点 = 0（多个锚点取几何平均，等价于 θ 的算术平均） */
  const anchorMean = anchors.reduce((s, a) => s + theta[idx.get(a)], 0) / anchors.length;
  for (let i = 0; i < theta.length; i++) theta[i] -= anchorMean;

  const stats = new Map(names.map(n => [n, { games: 0, wins: 0, losses: 0, draws: 0 }]));
  for (const g of games) {
    const sa = stats.get(g.a), sb = stats.get(g.b);
    sa.games++; sb.games++;
    if (g.scoreA === 1) { sa.wins++; sb.losses++; }
    else if (g.scoreA === 0) { sa.losses++; sb.wins++; }
    else { sa.draws++; sb.draws++; }
  }

  const maxT = Math.max(...theta);
  const spread = maxT > 1e-9 ? maxT : 1;

  const players = names.map((n, i) => {
    const s = stats.get(n);
    return {
      name: n,
      theta: +theta[i].toFixed(3),
      /* 归一化分：基准 = 0，场上最强 = 100（和参考项目第 1 集的口径一致） */
      score: +(theta[i] / spread * 100).toFixed(1),
      games: s.games, wins: s.wins, losses: s.losses, draws: s.draws,
      ci: [0, 0]
    };
  });

  /* -------- bootstrap：按局重抽样，给 95% 区间 -------- */
  const B = opt.boot == null ? 200 : opt.boot;
  if (B > 0 && games.length >= 8) {
    const samples = new Map(names.map(n => [n, []]));
    let seed = 20260925;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let b = 0; b < B; b++) {
      const boot = new Array(G.length);
      for (let k = 0; k < G.length; k++) boot[k] = G[(rnd() * G.length) | 0];
      const th = run(boot, names.length, fixed, { iters: Math.max(300, iters >> 2), lr, l2 });
      const am = anchors.reduce((s, a) => s + th[idx.get(a)], 0) / anchors.length;
      for (let i = 0; i < th.length; i++) samples.get(names[i]).push(th[i] - am);
    }
    for (const p of players) {
      const arr = samples.get(p.name).sort((x, y) => x - y);
      if (!arr.length) continue;
      const lo = arr[Math.floor(arr.length * 0.025)];
      const hi = arr[Math.floor(arr.length * 0.975)];
      p.ci = [+lo.toFixed(3), +hi.toFixed(3)];
    }
  }

  players.sort((x, y) => y.theta - x.theta);
  players.forEach((p, i) => { p.rank = i + 1; });

  return { players, anchor: anchors.join('+'), spread: +spread.toFixed(3) };
}

/** 梯度上升。fixed 里的下标不更新（锚点） */
function run(G, n, fixed, cfg) {
  const th = new Float64Array(n);
  const { iters, lr, l2 } = cfg;
  for (let it = 0; it < iters; it++) {
    const grad = new Float64Array(n);
    for (let k = 0; k < G.length; k++) {
      const g = G[k];
      const d = th[g.i] - th[g.j];
      /* P(i 胜 j) = 1 / (1 + e^(θj-θi)) */
      const p = 1 / (1 + Math.exp(-d));
      const e = g.y - p;
      grad[g.i] += e;
      grad[g.j] -= e;
    }
    for (let i = 0; i < n; i++) {
      if (fixed.has(i)) continue;
      /* 步长随局数缩放，避免局数多时震荡 */
      th[i] += lr * (grad[i] - l2 * th[i]) / Math.max(1, Math.sqrt(G.length) / 4);
      if (th[i] > 40) th[i] = 40;
      if (th[i] < -40) th[i] = -40;
    }
  }
  return Array.from(th);
}

/** 把 tourney 的 detail 记录转成 BT 输入 */
function fromTourneyGames(detail) {
  return detail.map(g => ({ a: g.a, b: g.b, scoreA: g.score.a }));
}

/* ------------------------------- 输出 ------------------------------- */
function pad(s, n, right) {
  s = String(s);
  const w = [...s].reduce((a, c) => a + (c.charCodeAt(0) > 127 ? 2 : 1), 0);
  const sp = ' '.repeat(Math.max(0, n - w));
  return right ? sp + s : s + sp;
}

function format(rep) {
  const L = [];
  const line = '─'.repeat(74);
  L.push('');
  L.push(`  Bradley–Terry 实力值　锚点 ${rep.anchor} = 0　（区间为 95% bootstrap）`);
  L.push('  ' + line);
  L.push('  ' + pad('#', 3) + pad('选手', 20) + pad('实力值', 9, true) +
         pad('95% 区间', 20, true) + pad('归一化', 9, true) + pad('局', 5, true));
  L.push('  ' + line);
  for (const p of rep.players) {
    const ci = p.ci[1] > p.ci[0] ? `[${p.ci[0].toFixed(2)}, ${p.ci[1].toFixed(2)}]` : '—';
    L.push('  ' + pad(p.rank, 3) + pad(p.name, 20) +
      pad((p.theta >= 0 ? '+' : '') + p.theta.toFixed(2), 9, true) +
      pad(ci, 20, true) + pad(p.score.toFixed(0), 9, true) + pad(p.games, 5, true));
  }
  L.push('  ' + line);
  L.push('  区间重叠的人，实际上分不出高下——不要硬排名次。');
  L.push('  归一化分：锚点 = 0，场上最强 = 100。');
  L.push('');
  return L.join('\n');
}

module.exports = { fit, fromTourneyGames, format, DEFAULT_ANCHOR };
