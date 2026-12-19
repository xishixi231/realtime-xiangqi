/* ============================================================================
   阶段二 · 多轮对战（tourney）
   ----------------------------------------------------------------------------
   赛制：循环赛（round-robin），每对选手在**同一组种子**下打两局（先后手各一局）。

   为什么每对都打同一组种子：
     种子决定开局后的随机序列（含各 bot 的 PRNG）。若每对用不同种子，
     排名差异里混进了运气成分。固定种子池 = 所有人面对同一副牌。

   计分：3 胜 / 1 平 / 0 负。
   同分排序：同分组小循环积分 → 胜场 → 子力净胜 → 对手分（Buchholz）→ 名字。
   ========================================================================== */
'use strict';
const { playMatch } = require('./match');
const { key: ledgerKey } = require('./ledger');
const path = require('path');
const { Worker } = require('worker_threads');

/**
 * @param {Array<{name:string, spec:object}>} players
 * @param {object} opt
 *   seeds     种子数组（会整组复用到每一对上）
 *   config / budget / interval / adjudicate / scoring('3-1-0'|'1-0.5-0') / onProgress
 */
/* 动态派活：N 个 worker 谁空谁领下一局。
   两个关键点：

   1. 动态派活而不是切块。切块版实测只有 1.27×——每块里的对局长短差得远，
      总时长由最慢那块决定。改成谁空谁领之后，快的多拿。

   2. **worker 打到局数上限就换新的**。引擎每打一局会留下约 50MB 不释放
      （实测 12 局从 38MB 涨到 647MB），672 局会把内存撑到几十 G。
      回收一个 worker 的代价只是重建一次沙箱（几十毫秒），比 OOM 便宜得多。 */
const GAMES_PER_WORKER = 8;

function runPool(players, jobs, common, n, onDone) {
  return new Promise((resolve, reject) => {
    const out = new Map();
    const width = Math.min(n, jobs.length);
    let cursor = 0;
    let alive = 0;
    let failed = false;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(out);
    };

    const spawn = () => {
      const w = new Worker(path.join(__dirname, 'worker.js'), {
        workerData: { players, common }
      });
      alive++;
      let played = 0;

      w.on('message', m => {
        if (m.t === 'done') { out.set(m.k, m.res); played++; if (onDone) onDone(out.size, jobs.length, m.k, m.res); delete m.res.replay; return; }
        if (m.t !== 'ready') return;
        /* 回收判断放在 ready 里：worker 打完一局后总是先 done 再 ready，
           在这里决定"发下一局还是收工"，不会出现"刚发完工又关闭"的竞态。 */
        if (played >= GAMES_PER_WORKER || cursor >= jobs.length) w.postMessage({ t: 'stop' });
        else w.postMessage({ t: 'job', job: jobs[cursor++] });
      });

      w.on('error', e => {
        if (failed) return;
        failed = true;
        reject(e);
      });

      w.on('exit', code => {
        alive--;
        if (failed) return;
        if (code !== 0) { failed = true; reject(new Error('worker 退出码 ' + code)); return; }
        if (cursor < jobs.length) spawn();          // 还有活 → 补一个新的（回收）
        else if (alive === 0) finish();             // 全干完 → 收尾
      });
    };

    if (!jobs.length) return finish();
    for (let i = 0; i < width; i++) spawn();
  });
}

/* 对外入口：**不开并发时同步返回**，保持老调用点（回归测试、脚本）不用改。
   开了并发才返回 Promise，调用方 await 一下即可。 */
function tourney(players, opt) {
  opt = opt || {};
  players = validatePlayers(players);
  if (!((opt.workers || 0) > 1)) return tourneyRun(players, opt, null);

  return (async () => {
    const seeds = opt.seeds || [1001, 1008, 1015];
    const cachedMap = opt.cached || null;
    const identOf = n => (opt.ident && opt.ident.get(n)) || '-';
    const pairs = [];
    for (let i = 0; i < players.length; i++)
      for (let j = i + 1; j < players.length; j++) pairs.push([players[i], players[j]]);

    const jobs = [];
    for (const [A, B] of pairs) {
      const i = players.indexOf(A), j = players.indexOf(B);
      for (const seed of seeds) {
        for (const aIsRed of [true, false]) {
          const redName = aIsRed ? A.name : B.name;
          const blackName = aIsRed ? B.name : A.name;
          const ck = ledgerKey(redName, blackName, seed, opt.jitterProfile);
          const rh = identOf(redName), bh = identOf(blackName);
          let hit = cachedMap ? cachedMap.get(ck) : null;
          if (hit && (hit.rh !== rh || hit.bh !== bh)) hit = null;
          if (hit) continue;
          jobs.push({ k: ck, i, j, seed, aIsRed });
        }
      }
    }

    const pre = jobs.length ? await runPool(players, jobs, {
      record: opt.record, jitterProfile: opt.jitterProfile,
      config: opt.config,
      budget: opt.budget,
      interval: opt.interval,
      adjudicate: opt.adjudicate
    }, Math.min(opt.workers, jobs.length), (done, total, k, res) => {
      /* 并发期就把每局结果交给调用方（原先是等聚合时才给），
         这样 cli 能边跑边写账本，三小时的任务中途挂掉不至于全丢。 */
      if (opt.onPlayed && k) {
        const p = String(k).split('|');
        opt.onPlayed(k, Object.assign({}, res, {
          rh: identOf(p[0]), bh: identOf(p[1])
        }));
      }
      if (opt.onProgress) opt.onProgress({ done, total, a: '并发', b: jobs.length + ' 局', seed: '-', aSide: '-' });
    }) : new Map();

    return tourneyRun(players, opt, pre);
  })();
}

function validatePlayers(players) {
  if (!Array.isArray(players)) throw new TypeError('players 必须是数组');
  const seen = new Set();
  return players.map(p => {
    const name = String(p && p.name || '').trim();
    if (!name) throw new Error('每名选手都必须有主办方分配的唯一身份');
    if (/[|,\r\n]/.test(name)) throw new Error('选手身份不能包含逗号、竖线或换行：' + name);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error('选手身份重复：' + name);
    seen.add(key);
    const spec = p.spec && p.spec.kind !== 'builtin'
      ? Object.assign({}, p.spec, { name })
      : p.spec;
    return Object.assign({}, p, { name, spec });
  });
}

function tourneyRun(players, opt, precomputed) {
  opt = opt || {};
  const seeds = opt.seeds || [1001, 1008, 1015];
  const scoring = opt.scoring || '3-1-0';
  const pts = scoring === '1-0.5-0'
    ? { win: 1, draw: 0.5, loss: 0 }
    : { win: 3, draw: 1, loss: 0 };
  const pointsFor = (score, reason) => {
    if (scoring === 'king3-material1-draw0-loss-1') {
      if (score === 1) return reason === 'king' ? 3 : 1;
      return score === 0.5 ? 0 : -1;
    }
    return score === 1 ? pts.win : score === 0.5 ? pts.draw : pts.loss;
  };
  const log = opt.onProgress || (() => {});

  const table = new Map();
  for (const p of players) {
    table.set(p.name, {
      name: p.name, played: 0, wins: 0, draws: 0, losses: 0,
      points: 0, material: 0, buchholz: 0, opp: [], violations: 0,
      decidedByKing: 0, decidedByMaterial: 0
    });
  }

  const pairs = [];
  for (let i = 0; i < players.length; i++)
    for (let j = i + 1; j < players.length; j++) pairs.push([players[i], players[j]]);

  const games = [];
  let done = 0;
  let reused = 0;
  const total = pairs.length * seeds.length * 2;
  const cachedMap = opt.cached || null;
  const identOf = n => (opt.ident && opt.ident.get(n)) || '-';

  /* 并发预跑的结果由外层 tourney() 传进来；同步路径下就是 null */
  for (const [A, B] of pairs) {
    for (const seed of seeds) {
      for (const aIsRed of [true, false]) {
        /* 打过的局直接取账本，只有缺口才真打。
           键是"谁执红 | 谁执黑 | 种子"——红黑不可互换，所以不排序。 */
        const redName = aIsRed ? A.name : B.name;
        const blackName = aIsRed ? B.name : A.name;
        const ck = ledgerKey(redName, blackName, seed, opt.jitterProfile);
        const rh = identOf(redName), bh = identOf(blackName);
        let res = cachedMap ? cachedMap.get(ck) : null;
        /* 同名但改过代码 → 旧局作废，必须重打。否则迭代过的作品会一直吃老本 */
        if (res && (res.rh !== rh || res.bh !== bh)) res = null;
        if (res) {
          reused++;
        } else if (precomputed && precomputed.has(ck)) {
          res = precomputed.get(ck);
          if (opt.onPlayed) opt.onPlayed(ck, Object.assign({}, res, { rh, bh }));
        } else {
          res = playMatch({
            red: aIsRed ? A.spec : B.spec,
            black: aIsRed ? B.spec : A.spec,
            seed,
            record: opt.record, jitterProfile: opt.jitterProfile,
            config: opt.config,
            budget: opt.budget,
            interval: opt.interval,
            adjudicate: opt.adjudicate
          });
          if (opt.onPlayed) opt.onPlayed(ck, Object.assign({}, res, { rh, bh }));
        }

        const aSide = aIsRed ? 'r' : 'b';
        const bSide = aIsRed ? 'b' : 'r';
        const aScore = res.score[aSide];
        const bScore = res.score[bSide];

        const ta = table.get(A.name), tb = table.get(B.name);
        ta.played++; tb.played++;
        ta.points += pointsFor(aScore, res.reason);
        tb.points += pointsFor(bScore, res.reason);
        if (aScore === 1) { ta.wins++; tb.losses++; }
        else if (bScore === 1) { tb.wins++; ta.losses++; }
        else { ta.draws++; tb.draws++; }

        const materialDiff = res.material[aSide] - res.material[bSide];
        ta.material += materialDiff;
        tb.material -= materialDiff;
        if (res.reason === 'king') { ta.decidedByKing++; tb.decidedByKing++; }
        if (res.reason === 'material') { ta.decidedByMaterial++; tb.decidedByMaterial++; }
        ta.violations += res.violations.filter(v => v.side ? v.side === aSide : v.bot === A.name).length;
        tb.violations += res.violations.filter(v => v.side ? v.side === bSide : v.bot === B.name).length;

        games.push({
          a: A.name, b: B.name, seed, aSide, winner: res.winner,
          score: { a: aScore, b: bScore }, t: res.t, reason: res.reason,
          material: res.material, violations: res.violations.length, rules: res.rules
        });

        done++;
        log({ done, total, a: A.name, b: B.name, seed, aSide, res });
      }
    }
  }

  /* 对手分：击败过的对手越强，这个分越高。只算本场参赛者的最终分。 */
  for (const g of games) {
    const ta = table.get(g.a), tb = table.get(g.b);
    if (!ta.opp.includes(g.b)) ta.opp.push(g.b);
    if (!tb.opp.includes(g.a)) tb.opp.push(g.a);
  }
  const standings = [...table.values()];
  const byName = new Map(standings.map(s => [s.name, s]));
  for (const s of standings) {
    s.buchholz = s.opp.reduce((acc, n) => acc + (byName.get(n).points || 0), 0);
  }

  /* 同分组的小循环赛积分是每人的单一排序键，不会像两两比较直胜那样形成环。 */
  const miniPoints = new Map(standings.map(s => [s.name, 0]));
  const pointGroups = new Map();
  for (const s of standings) {
    const group = pointGroups.get(s.points) || [];
    group.push(s.name);
    pointGroups.set(s.points, group);
  }
  for (const names of pointGroups.values()) {
    if (names.length < 2) continue;
    const group = new Set(names);
    for (const g of games) {
      if (!group.has(g.a) || !group.has(g.b)) continue;
      miniPoints.set(g.a, miniPoints.get(g.a) + pointsFor(g.score.a, g.reason));
      miniPoints.set(g.b, miniPoints.get(g.b) + pointsFor(g.score.b, g.reason));
    }
  }

  standings.sort((x, y) =>
    y.points - x.points ||
    miniPoints.get(y.name) - miniPoints.get(x.name) ||
    y.wins - x.wins ||
    y.material - x.material ||
    y.buchholz - x.buchholz ||
    x.name.localeCompare(y.name));

  standings.forEach(s => { s.miniPoints = miniPoints.get(s.name) || 0; });
  standings.forEach((s, i) => { s.rank = i + 1; });

  /* ---- Bradley–Terry 实力值 ----
     积分榜回答"赢了几场"，BT 回答"赢的是谁"。两套都给，因为它们的失败模式不同：
     积分榜在人数多、局数少时会被签运带偏；BT 在没有循环交手时会不可识别。 */
  let bt = null;
  if (opt.bt !== false && games.length) {
    try {
      const { fit, fromTourneyGames } = require('./bt');
      bt = fit(fromTourneyGames(games), {
        anchor: opt.anchor, boot: opt.boot, iters: opt.btIters, l2: opt.btL2
      });
    } catch (e) {
      bt = { error: String(e && e.message || e), players: [] };
    }
  }

  return {
    scoring,
    seeds: seeds.slice(),
    players: players.map(p => p.name),
    games: games.length,
    standings: standings.map(s => ({
      rank: s.rank, name: s.name, played: s.played,
      wins: s.wins, draws: s.draws, losses: s.losses,
      points: s.points, miniPoints: s.miniPoints, material: s.material, buchholz: s.buchholz,
      violations: s.violations,
      rate: s.played ? +((s.wins + s.draws * 0.5) / s.played).toFixed(4) : 0
    })),
    bt,
    detail: games,
    reused
  };
}

/* ------------------------------- 输出 ------------------------------- */
function cw(s) { return [...String(s)].reduce((a, c) => a + (c.charCodeAt(0) > 127 ? 2 : 1), 0); }
function pad(s, n, right) {
  s = String(s);
  const sp = ' '.repeat(Math.max(0, n - cw(s)));
  return right ? sp + s : s + sp;
}

function formatTourney(rep) {
  const L = [];
  const line = '─'.repeat(86);
  L.push('');
  L.push(`  循环赛 · ${rep.players.length} 名选手 · ${rep.games} 局 · 种子 [${rep.seeds.join(', ')}] · ${rep.scoring}`);
  L.push('  ' + line);
  L.push('  ' + pad('#', 3) + pad('选手', 20) + pad('赛', 4, true) + pad('胜', 4, true) +
         pad('平', 4, true) + pad('负', 4, true) + pad('积分', 7, true) +
         pad('小循环', 8, true) + pad('子力', 10, true) + pad('对手分', 9, true));
  L.push('  ' + line);
  for (const s of rep.standings) {
    L.push('  ' + pad(s.rank, 3) + pad(s.name, 20) + pad(s.played, 4, true) +
      pad(s.wins, 4, true) + pad(s.draws, 4, true) + pad(s.losses, 4, true) +
      pad(s.points, 7, true) + pad(s.miniPoints, 8, true) +
      pad(s.material >= 0 ? '+' + s.material : s.material, 10, true) +
      pad(s.buchholz, 9, true));
  }
  L.push('  ' + line);
  L.push('  计分 ' + rep.scoring + ' · 小循环为同分组内部积分，子力为全程净胜，对手分为所遇选手积分之和');
  L.push('');
  return L.join('\n');
}

module.exports = { tourney, formatTourney };
