/* ============================================================================
   自测 · 与基准对练（spar）
   ----------------------------------------------------------------------------
   选手按需要选择公开基准或陪练，检查程序并比较不同版本的表现：
     random    —— 地板。赢不了它说明程序根本没跑通
     greedy    —— 有想法但不强。过不了它说明只是运气好
     heuristic —— 旧版最强基线，用于练习对照
     hunter    —— 公开强基准，用于自测，不设正式参赛门槛

   对练不记正式名次，也不要求 hunter 20 局。可用 --min 自定本次练习的得分率目标。
   ========================================================================== */
'use strict';
const { playMatch } = require('./match');

/* 固定种子池：同一批种子对所有人依次使用，避免"谁先跑谁运气好" */
function seedPool(n, base) {
  const out = [];
  for (let i = 0; i < n; i++) out.push((base || 1000) + i * 7);
  return out;
}

/**
 * @param {object} bot      {kind, name, source?|name}
 * @param {object} opt
 *   opponents  对手数组：内置基准写名字（'random'），
 *              文件形式的基准给 spec（hunter 就是这种）
 *   games      每对基准打几局（偶数，前后手各半）
 *   config / budget / interval / adjudicate / onProgress
 */
function spar(bot, opt) {
  opt = opt || {};
  const opponents = opt.opponents || ['random', 'greedy', 'heuristic'];
  const games = Math.max(2, (opt.games || 6) & ~1);   // 强制偶数
  const seeds = opt.seeds || seedPool(games, 1000);
  const log = opt.onProgress || (() => {});

  const rows = [];
  let totalScore = 0, totalGames = 0;
  let violations = 0, timeouts = 0;
  const allMs = [];

  for (const raw of opponents) {
    const foe = typeof raw === 'string' ? { kind: 'builtin', name: raw } : raw;
    const label = foe.name || 'foe';
    const r = { opponent: label, kind: foe.kind || 'builtin', games: 0, wins: 0, draws: 0, losses: 0, score: 0, ms: [] };

    for (let i = 0; i < games; i++) {
      const asRed = i % 2 === 0;
      const seed = seeds[i % seeds.length];
      const res = playMatch({
        red: asRed ? bot : foe,
        black: asRed ? foe : bot,
        seed,
        jitterProfile: opt.jitterProfile,
        config: opt.config,
        budget: opt.budget,
        interval: opt.interval,
        adjudicate: opt.adjudicate
      });

      const mine = asRed ? 'r' : 'b';
      const sc = res.score[mine];
      r.games++; r.score += sc;
      if (sc === 1) r.wins++; else if (sc === 0.5) r.draws++; else r.losses++;

      const ownViolations = res.violations.filter(v => v.side ? v.side === mine : v.bot === bot.name);
      violations += ownViolations.length;
      const rep = res.bots[mine];
      if (rep && rep.timeouts) timeouts += rep.timeouts;
      if (rep && rep.avgMs != null) r.ms.push(rep.avgMs);

      log({ opponent: label, game: i + 1, of: games, seed, asRed, score: sc, res });
    }

    r.rate = r.score / r.games;
    r.avgMs = r.ms.length ? +(r.ms.reduce((a, b) => a + b, 0) / r.ms.length).toFixed(2) : 0;
    r.maxMs = r.ms.length ? Math.max(...r.ms) : 0;
    delete r.ms;

    totalScore += r.score;
    totalGames += r.games;
    allMs.push(r.avgMs);
    rows.push(r);
  }

  const overallRate = totalScore / totalGames;
  const fails = [];
  if (opt.min != null) {
    for (const r of rows) {
      if (r.rate < opt.min) fails.push('对 ' + r.opponent + ' 得分率 ' + (r.rate * 100).toFixed(0) + '%（本次自测目标 ≥' + (opt.min * 100).toFixed(0) + '%）');
    }
  }
  /* 超时不再直接判死。沙箱的 50ms 是墙钟，机器抖一下就会误杀——实测均耗 1.3ms
     的 hunter 也会中招。match.js 已经做了"每局前 3 次豁免"（超时本身会丢一步），
     只有越过豁免线的才进 violations。这里的 timeouts 只用来告诉你抖了多少次。 */
  if (violations > 0) fails.push('本方出现 ' + violations + ' 次违规（超时越过豁免线 / 报错 / 非法指令）');

  return {
    bot: bot.name || 'bot',
    games: totalGames,
    score: +totalScore.toFixed(2),
    rate: +overallRate.toFixed(4),
    rows,
    violations,
    timeouts,
    avgMs: allMs.length ? +(allMs.reduce((a, b) => a + b, 0) / allMs.length).toFixed(2) : 0,
    qualified: fails.length === 0, // 保留字段供已有结果读取；仅表示本次自测检查通过
    fails
  };
}

/** 把结果打成给人看的表 */
function formatSpar(rep) {
  const L = [];
  const pad = (s, n, right) => {
    s = String(s);
    const w = [...s].reduce((a, c) => a + (c.charCodeAt(0) > 127 ? 2 : 1), 0);
    const sp = ' '.repeat(Math.max(0, n - w));
    return right ? sp + s : s + sp;
  };
  const line = '─'.repeat(64);
  L.push('');
  L.push(`  ${rep.bot}  ·  与基准对练 ${rep.games} 局`);
  L.push('  ' + line);
  L.push('  ' + pad('对手', 14) + pad('胜', 5, true) + pad('平', 5, true) +
         pad('负', 5, true) + pad('得分率', 9, true) + pad('均耗时', 9, true));
  L.push('  ' + line);
  for (const r of rep.rows) {
    const nm = r.opponent + (r.kind === 'builtin' ? '' : ' *');
    L.push('  ' + pad(nm, 14) +
      pad(r.wins, 5, true) + pad(r.draws, 5, true) + pad(r.losses, 5, true) +
      pad((r.rate * 100).toFixed(0) + '%', 9, true) +
      pad(r.avgMs.toFixed(1) + 'ms', 9, true));
  }
  L.push('  ' + line);
  L.push('  ' + pad('合计', 14) + pad('', 15) +
         pad((rep.rate * 100).toFixed(0) + '%', 9, true) +
         pad(rep.avgMs.toFixed(1) + 'ms', 9, true));
  L.push('');
  if (rep.timeouts > 0) {
    L.push('  · 途中抖了 ' + rep.timeouts + ' 次回合超时（每局前 3 次豁免，代价是那一回合空过）');
  }
  if (rep.qualified) {
    L.push('  ✅ 本次自测检查通过');
  } else {
    L.push('  ❌ 未通过：');
    for (const f of rep.fails) L.push('     · ' + f);
  }
  if (rep.rows.some(r => r.kind !== 'builtin')) {
    L.push('  * 带星号的是公开基准或陪练；对练结果不影响正式参赛资格。');
  }
  L.push('');
  return L.join('\n');
}

module.exports = { spar, formatSpar, seedPool };
