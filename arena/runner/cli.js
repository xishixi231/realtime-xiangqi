#!/usr/bin/env node
/* ============================================================================
   AI 竞技场命令行
   ----------------------------------------------------------------------------
   node arena/runner/cli.js check   --bot ./my.js
   node arena/runner/cli.js spar    --bot ./my.js --games 6
   node arena/runner/cli.js tourney --bots ./a.js,./b.js,builtin:heuristic --seeds 3
   node arena/runner/cli.js match   --red ./a.js --black builtin:greedy --seed 7
   node arena/runner/cli.js bots

   选手标识两种写法：
     builtin:random | builtin:greedy | builtin:heuristic   进程内基准
     ./path/to/bot.js                                      沙箱选手（推荐）
   ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { getEngine } = require('./match');
const { playMatch } = require('./match');
const { spar, formatSpar, seedPool } = require('./spar');
const { tourney, formatTourney } = require('./tourney');
const { freeze, loadFrozen, verifyFrozen, formatFreeze, formatVerify } = require('./freeze');

const RESULTS = path.resolve(__dirname, '..', 'results');

/* ------------------------------ 参数解析 ------------------------------ */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) out[k] = true;
      else { out[k] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

/* 解析逻辑放在 runner/spec.js，选手包里的本地裁判 require 同一份 */
const { parseSpec, resolveFoe, readTree } = require('./spec');

/* 对练对手支持三种写法：内置名 / builtin:x / 路径。
   hunter 是**文件形式的基准**（沙箱跑，不在引擎的 builtin 表里），
   所以按名字找不到时去 bots/baseline/ 找同名 .js —— 让选手能写
   `--opponents hunter` 而不必记住完整路径。 */
const BUILTIN_NAMES = ['random', 'greedy', 'heuristic'];
/* resolveFoe 统一在 spec.js 里，各工具和 spar 共用一套解析规则 */

const SUBMISSIONS = path.resolve(__dirname, '..', 'bots', 'submissions');

/** 天花板基准，循环赛里也要有它。
    以前 challenge 只把三个门槛拉进循环赛，结果选手跑完看到"第 1 名"，
    就以为自己赢了全部基准——它赢的只是三个门槛，压根没和 hunter 交过手。
    文档写的是"你 + 四个基准"，代码得跟上。 */
function hunterSpec() {
  const f = path.resolve(__dirname, '..', 'bots', 'baseline', 'hunter.js');
  return fs.existsSync(f) ? [{ name: 'hunter', spec: parseSpec(f) }] : [];
}

/** 列出 bots/submissions 下所有作品（目录形式优先，也接受散落的 .js） */
function listSubmissions(exclude) {
  return readTree(SUBMISSIONS, exclude);
}

/** --config moveMs=3000,maxMov=2 */
function parseConfig(str) {
  if (!str || str === true) return undefined;
  const cfg = {};
  for (const kv of String(str).split(',')) {
    if (!kv.trim()) continue;
    const [k, v] = kv.split('=');
    cfg[k.trim()] = v === undefined ? true : (isFinite(+v) ? +v : v);
  }
  return cfg;
}

function commonOpt(args) {
  return {
    budget: args.budget ? +args.budget : undefined,
    interval: args.interval ? +args.interval : undefined,
    config: parseConfig(args.config),
    adjudicate: args['no-adjudicate'] ? 'none' : undefined,
    /* 默认按种子抖动规则参数（每格用时/冷却/并发/装填/弹速）。
       不留这个开关的话，回归测试和"复现某一局"就永远拿不到固定规则。 */
    jitter: args['no-jitter'] ? false : undefined,
    /* --exam：正式赛档。区间极端（并发 1~6、每格 0.5~12 秒）。
       选手自测不带这个旗标，拿到的是保守的 train 档。 */
    jitterProfile: args.exam ? 'exam' : 'train'
  };
}

function save(cmd, payload) {
  fs.mkdirSync(RESULTS, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(RESULTS, ts + '-' + cmd);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'result.json');
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  return file;
}

/* -------------------------------- 子命令 ------------------------------- */
function cmdBots() {
  const X = getEngine();
  console.log('\n内置基准（进程内运行，代码在 engine/xiangqi.js）:');
  for (const k of Object.keys(X.BOTS)) console.log('  builtin:' + k);
  const dir = path.resolve(__dirname, '..', 'bots', 'baseline');
  console.log('\n外置基准（沙箱运行，代码在 bots/baseline/）:');
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.js')) console.log('  ' + path.join(dir, f));
  }
  console.log('');
}

function cmdCheck(args) {
  const spec = parseSpec(args.bot || args._[0]);
  const X = getEngine();
  const res = playMatch({
    red: spec, black: { kind: 'builtin', name: 'random' },
    seed: args.seed ? +args.seed : 1,
    ...commonOpt(args)
  });
  const rep = res.bots.r;
  console.log('\n  冒烟测试：' + spec.name + '（红）vs random（黑），种子 ' + res.seed);
  console.log('  ' + '─'.repeat(52));
  console.log('  回合数        ' + rep.turns);
  console.log('  平均耗时      ' + (rep.avgMs == null ? '-' : rep.avgMs + ' ms') + '（预算 ' + (commonOpt(args).budget || 50) + ' ms）');
  console.log('  最慢回合      ' + (rep.maxMs == null ? '-' : rep.maxMs + ' ms'));
  console.log('  超时 / 报错   ' + (rep.timeouts || 0) + ' / ' + (rep.errors || 0));
  console.log('  非法指令      ' + (rep.rejected || 0));
  console.log('  对局结果      ' + (res.winner === 'draw' ? '和棋' : res.winner + ' 胜') + ' · ' + res.reason + ' · ' + (res.t / 1000).toFixed(1) + 's');
  if (spec.file && fs.existsSync(spec.file)) {
    console.log('  作品 sha256   ' + crypto.createHash('sha256').update(fs.readFileSync(spec.file)).digest('hex'));
  }
  if (rep.logs && rep.logs.length) {
    console.log('\n  机器人在沙箱里打的日志（前 10 条）：');
    for (const l of rep.logs.slice(0, 10)) console.log('    ' + l);
  }
  console.log('');
  if (res.violations.length) {
    console.log('  ⚠ 违规记录：');
    for (const v of res.violations.slice(0, 10)) console.log('    · [' + v.bot + '/' + v.kind + '] ' + v.msg);
    console.log('');
    process.exitCode = 2;
  } else {
    console.log('  ✅ 没有违规\n');
  }
  /* 默认落盘。以前只有 --out 才写，结果选手跑了几十次 spar，工作区里一条记录都没有——
     主办方没法核验"他到底测没测"，归档里也没有过程证据。
     证据的价值远大于几 KB 的磁盘。加 --no-out 才跳过。 */
  if (!args['no-out']) {
    const file = save('check', res);
    if (!args.quiet) console.log('  结果已存到 ' + file + '\n');
  }
}

function practiceOpponents(args) {
  return (args.opponents && args.opponents !== true
    ? String(args.opponents).split(',')
    : ['6.1sol', '6.2sol', '6.2astra'].map(name => 'bots/sparring/' + name + '.js')).map(resolveFoe);
}

function cmdSpar(args) {
  const spec = parseSpec(args.bot || args._[0]);
  const games = args.games ? +args.games : 6;
  /* 默认用往季强手和两种流派对练；正式收卷不重跑对练。 */
  const opponents = practiceOpponents(args);

  const rep = spar(spec, {
    opponents, games,
    min: args.min != null && args.min !== true ? +args.min : undefined,
    seeds: seedPool(games, args.base ? +args.base : 1000),
    workers: args.jobs ? +args.jobs : undefined,
    ...commonOpt(args),
    onProgress: p => {
      if (args.quiet) return;
      const mark = p.score === 1 ? '胜' : p.score === 0.5 ? '平' : '负';
      process.stdout.write(`\r  对练 ${p.opponent} ${p.game}/${p.of} → ${mark}   `);
    }
  });
  if (!args.quiet) process.stdout.write('\r' + ' '.repeat(50) + '\r');
  console.log(formatSpar(rep));
  if (!args['no-out']) {
    const file = save('spar', rep);
    if (!args.quiet) console.log('  结果已存到 ' + file + '\n');
  }
  if (!rep.qualified) process.exitCode = 1;
}

async function cmdTourney(args) {
  /* --- 两种取选手方式：--frozen 快照（正式赛）/ --bots 列表（日常） --- */
  let players;
  if (args.frozen && args.frozen !== true) {
    const specs = loadFrozen(path.resolve(args.frozen));
    if (specs.length < 2) throw new Error('快照里不到 2 名选手：' + args.frozen);
    players = specs.map(s => ({ name: s.name, spec: s }));
    console.log('\n  从冻结快照读入 ' + players.length + ' 名选手：' + path.resolve(args.frozen));
    const late = specs.filter(s => s.frozen && s.frozen.late);
    if (late.length) console.log('  ⚠ 其中 ' + late.length + ' 份是截止后提交的（成绩照算，记录里会标出）');
  } else {
    const list = args.bots && args.bots !== true ? String(args.bots).split(',') : [];
    if (list.length < 2) throw new Error('至少需要 2 名选手：--bots a.js,b.js，或用 --frozen <快照目录>');
    const labels = args.names && args.names !== true ? String(args.names).split(',') : [];
    if (args.names && (labels.length !== list.length || labels.some(n => !n.trim())))
      throw new Error('--names 必须为每个机器人提供一个非空的主办方身份');
    players = list.map((s, i) => {
      const spec = parseSpec(s);
      const name = labels[i] || spec.name;
      /* Builtin specs use `name` as the registry key; keep that field intact
         while the surrounding player record carries the organizer identity. */
      if (spec.kind !== 'builtin') spec.name = name;
      return { name, spec };
    });
  }

  const identities = new Set();
  for (const p of players) {
    const id = String(p.name).trim().toLowerCase();
    if (!id || identities.has(id)) throw new Error('循环赛选手身份为空或重复：' + p.name);
    identities.add(id);
  }
  for (const p of players) {
    if (p.spec.kind !== 'builtin') p.spec.name = p.name;
  }

  const nSeeds = args.seeds && args.seeds !== true ? +args.seeds : 3;
  const seeds = seedPool(nSeeds, args.base ? +args.base : 1000);

  /* ---- 对局账本：打过的局不再重打 ---- */
  const led = require('./ledger');
  const { fnv1a } = require('./api');
  const fsx = require('fs');
  const ident = new Map();
  for (const p of players) {
    const s = p.spec;
    let src = s.source;
    if (!src && s.file && fsx.existsSync(s.file)) src = fsx.readFileSync(s.file, 'utf8');
    ident.set(p.name, src ? fnv1a(src).toString(36) : 'builtin');
  }
  const ledger = led.load();

  /* 收编一批旧结果（人工断言：那批局是在当前规则、当前代码下打的）。
     必须放在建缓存之前 —— 否则刚收编进来的局进不了本次的 cached 表，
     等于白收编：下一行就又把它们当缺口重打一遍。 */
  if (args.adopt && args.adopt !== true) {
    if (ledger.fp && ledger.fp !== led.fingerprint()) {
      console.log('  ⚠ 账本指纹是 ' + ledger.fp + '，当前是 ' + led.fingerprint() + '，先按空账处理');
      ledger.games = {};
    }
    const n = led.adopt(ledger, path.resolve(String(args.adopt)), ident);
    led.save(ledger);
    console.log('  从 ' + args.adopt + ' 收编了 ' + n + ' 局（断言：同规则 + 同代码）');
  }

  const cacheInfo = led.cache(ledger);
  const cached = cacheInfo.map;
  if (cacheInfo.stale) {
    console.log('  ⚠ 规则变了（账本 ' + ledger.fp + ' → 现在 ' + cacheInfo.fp + '），旧局全部作废');
    ledger.games = {};
    cached.clear();
  }
  if (cached.size) console.log('  账本里有 ' + cached.size + ' 局可复用（同规则、同代码才算）');

  let savedTick = 0;

  const rep = await tourney(players, {
    seeds,
    cached,
    ident,
    record: !!args.replays,
    onPlayed: (k, res) => {
      if (args.replays && res.replay) {
        const dir = path.join(RESULTS,'.replays');
        fs.mkdirSync(dir,{recursive:true});
        const id = require('node:crypto').createHash('sha256').update(k).digest('hex');
        fs.writeFileSync(path.join(dir,id+'.json'),JSON.stringify(res.replay));
      }
      ledger.games[k] = {
        winner: res.winner, score: res.score, t: res.t, reason: res.reason,
        material: res.material, violations: res.violations, rules: res.rules,
        rh: res.rh, bh: res.bh
      };
      /* 长跑保命：每 100 局落一次盘。
         以前只在跑完后写一次，4500 局要三个小时——中途挂掉等于全丢。 */
      if (++savedTick % 100 === 0) led.save(ledger);
    },
    scoring: args.scoring && args.scoring !== true ? String(args.scoring) : '3-1-0',
    anchor: args.anchor && args.anchor !== true ? String(args.anchor) : undefined,
    boot: args.boot && args.boot !== true ? +args.boot : undefined,
    workers: args.jobs ? +args.jobs : undefined,
    ...commonOpt(args),
    onProgress: p => {
      if (args.quiet) return;
      process.stdout.write(`\r  ${p.a} vs ${p.b}  ${p.done}/${p.total}   `);
    }
  });
  if (!args.quiet) process.stdout.write('\r' + ' '.repeat(50) + '\r');
  if (rep.reused) console.log('  复用 ' + rep.reused + ' 局，新打 ' + (rep.detail.length - rep.reused) + ' 局');
  console.log(formatTourney(rep));
  if (rep.bt && rep.bt.players && rep.bt.players.length) {
    const { format } = require('./bt');
    console.log(format(rep.bt));
  }
  led.save(ledger);
  if (args.out) console.log('  结果已存到 ' + save('tourney', rep) + '\n');
}

/* ------------------------------ 冻结与核验 ------------------------------ */
function cmdFreeze(args) {
  const res = freeze({
    dir: args.dir && args.dir !== true ? String(args.dir) : undefined,
    deadline: args.deadline && args.deadline !== true ? String(args.deadline) : undefined,
    label: args.label && args.label !== true ? String(args.label) : undefined,
    out: args.to && args.to !== true ? String(args.to) : undefined
  });
  console.log(formatFreeze(res));
  if (args.json) console.log('  manifest.json 已写入 ' + path.join(res.dir, 'manifest.json') + '\n');
}

function cmdVerifyFrozen(args) {
  const dir = (args.dir && args.dir !== true) ? String(args.dir) : (args._[0] && String(args._[0]));
  if (!dir) throw new Error('要核验哪个快照：--dir arena/results/xxxx-frozen');
  const v = verifyFrozen(path.resolve(dir));
  console.log(formatVerify(v, dir));
  if (!v.ok) process.exitCode = 5;
}


function cmdMatch(args) {
  const red = parseSpec(args.red), black = parseSpec(args.black);
  const record = !!(args.record || args.replay);
  const res = playMatch({
    red, black,
    seed: args.seed ? +args.seed : 1,
    record,
    ...commonOpt(args)
  });
  const name = s => s.kind === 'builtin' ? 'builtin:' + s.name : s.name;
  console.log('');
  console.log(`  ${name(red)}（红） vs ${name(black)}（黑）  种子 ${res.seed}`);
  console.log('  ' + '─'.repeat(52));
  console.log('  结果    ' + (res.winner === 'draw' ? '和棋' : res.winner + ' 胜') + '（' + res.reason + '）');
  console.log('  用时    ' + (res.t / 1000).toFixed(1) + 's · ' + res.steps + ' 步');
  console.log('  阵亡    红 ' + res.captures.r + ' / 黑 ' + res.captures.b);
  console.log('  存活    红 ' + res.alive.r + ' / 黑 ' + res.alive.b);
  console.log('  子力    红 ' + res.material.r + ' / 黑 ' + res.material.b);
  if (res.violations.length) {
    console.log('  违规    ' + res.violations.length + ' 条');
    for (const v of res.violations.slice(0, 5)) console.log('          · [' + v.bot + '/' + v.kind + '] ' + v.msg);
  }
  console.log('');
  if (args.out) console.log('  结果已存到 ' + save('match', res) + '\n');
  if (res.replay) {
    const file = typeof args.record === 'string' ? args.record
      : path.resolve(RESULTS, '..', 'replay', 'samples', `match-s${res.seed}.json`);
    writeReplay(file, res.replay);
    console.log('  回放已存到 ' + file);
    console.log('  用浏览器打开 arena/replay/viewer.html 拖进去即可播放\n');
  }
}

/** 写回放文件，顺手校验一遍能不能复现 */
function writeReplay(file, replay) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(replay), 'utf8');
  const { verify } = require('../replay/player');
  const v = verify(replay);
  if (!v.ok) {
    console.error('  ⚠ 回放自检失败：重放结果与原始不一致');
    console.error('    原始 ' + JSON.stringify(v.want));
    console.error('    重放 ' + JSON.stringify({ t: v.got.t, winner: v.got.winner, captures: v.got.captures }));
  }
  return v.ok;
}

function cmdRecord(args) {
  const red = parseSpec(args.red || 'builtin:heuristic');
  const black = parseSpec(args.black || 'builtin:greedy');
  const seed = args.seed ? +args.seed : 1;
  const res = playMatch({ red, black, seed, record: true, ...commonOpt(args) });
  const base = (args.o && args.o !== true) ? args.o
    : path.resolve(RESULTS, '..', 'replay', 'samples', `${red.name}-vs-${black.name}-s${seed}.json`);
  writeReplay(base, res.replay);
  const kb = (fs.statSync(base).size / 1024).toFixed(1);
  console.log('');
  console.log(`  已录制 ${red.name} vs ${black.name}（种子 ${seed}）`);
  console.log('  ' + '─'.repeat(52));
  console.log('  结果    ' + (res.winner === 'draw' ? '和棋' : res.winner + ' 胜') + '（' + res.reason + '）· ' + (res.t / 1000).toFixed(1) + 's');
  console.log('  指令    ' + res.replay.orders.length + ' 条 · 文件 ' + kb + ' KB');
  console.log('  回放    ' + base);
  console.log('');
  console.log('  打开 arena/replay/viewer.html，把上面这个文件拖进页面就能看。\n');
}

async function cmdChallenge(args) {
  const me = parseSpec(args.bot || args._[0]);
  const games = args.games ? +args.games : 6;
  const nSeeds = args.seeds && args.seeds !== true ? +args.seeds : 2;
  const seeds = seedPool(nSeeds, args.base ? +args.base : 1000);
  const opt = commonOpt(args);

  console.log('');
  console.log('  ══ 一键挑战 · ' + me.name + ' ══');
  console.log('  ' + '─'.repeat(58));

  /* ---- 第一步：冒烟 ---- */
  console.log('\n  [1/3] 冒烟测试');
  const smoke = playMatch({ red: me, black: { kind: 'builtin', name: 'random' }, seed: 1, ...opt });
  const sr = smoke.bots.r;
  console.log('        回合 ' + sr.turns + ' · 均耗时 ' + (sr.avgMs == null ? '-' : sr.avgMs + 'ms') +
              ' · 超时 ' + (sr.timeouts || 0) + ' · 报错 ' + (sr.errors || 0) + ' · 非法指令 ' + (sr.rejected || 0));
  if (smoke.violations.length) {
    console.log('        ⚠ 有 ' + smoke.violations.length + ' 条违规，成绩可能无效');
    for (const v of smoke.violations.slice(0, 3)) console.log('          · [' + v.kind + '] ' + v.msg);
    if (smoke.violations.some(v => v.bot === me.name)) {
      console.log('        ❌ 本方冒烟有违规，停止挑战流程');
      process.exitCode = 1;
      return;
    }
  } else {
    console.log('        ✅ 无违规');
  }

  /* ---- 第二步：与基准对练 ---- */
  console.log('\n  [2/3] 与基准对练');
  const sp = spar(me, { opponents: practiceOpponents(args), games, seeds: seedPool(games, 1000), ...opt });
  for (const r of sp.rows) {
    console.log('        ' + pad2(r.opponent, 12) + pad2(r.wins + '胜 ' + r.draws + '平 ' + r.losses + '负', 14) +
                ' 得分率 ' + (r.rate * 100).toFixed(0) + '%');
  }
  console.log('        ' + (sp.qualified ? '✅ 本次自测检查通过' : '❌ 未满足：' + sp.fails.join('；')));

  /* ---- 第三步：和全体选手打循环赛 ---- */
  const others = listSubmissions(me).map(s => ({ name: s.name, spec: s }));
  if (process.env.DEBUG) {
    console.log('  [debug] 你自己：' + me.name + ' (' + me.file + ')');
    console.log('  [debug] 同目录其他作品：' + (others.length ? others.map(o => o.name + '(' + o.spec.file + ')').join(', ') : '无'));
  }
  const field = [{ name: me.name, spec: me }]
    .concat(['random', 'greedy', 'heuristic'].map(n => ({ name: n, spec: { kind: 'builtin', name: n } })))
    .concat(hunterSpec())
    .concat(others);

  /* 重名去重（比如你和某个基准同名） */
  const seen = new Set();
  const uniq = [];
  for (const f of field) {
    let n = f.name, k = 2;
    while (seen.has(n)) n = f.name + '#' + k++;
    seen.add(n);
    uniq.push({ name: n, spec: f.spec });
  }

  console.log('\n  [3/3] 循环赛 · ' + uniq.length + ' 名选手 · 种子 [' + seeds.join(', ') + ']');
  const rep = await tourney(uniq, {
    seeds, ...opt,
    onProgress: p => {
      if (args.quiet) return;
      process.stdout.write(`\r        进行中 ${p.done}/${p.total}   `);
    }
  });
  if (!args.quiet) process.stdout.write('\r' + ' '.repeat(40) + '\r');

  /* ---- 结果 ---- */
  const mine = rep.standings.find(s => s.name === uniq[0].name);
  console.log('\n  ══ 你在 ' + rep.standings.length + ' 名选手中排第 ' + mine.rank + ' ══');
  console.log('     战绩 ' + mine.wins + '胜 ' + mine.draws + '平 ' + mine.losses + '负 · 积分 ' + mine.points +
              ' · 子力净胜 ' + (mine.material >= 0 ? '+' : '') + mine.material);
  if (rep.bt && rep.bt.players) {
    const bp = rep.bt.players.find(p => p.name === uniq[0].name);
    if (bp) {
      const ci = bp.ci[1] > bp.ci[0] ? `[${bp.ci[0].toFixed(2)}, ${bp.ci[1].toFixed(2)}]` : '';
      const above = rep.bt.players.filter(p => p.rank < bp.rank).length;
      console.log('     实力值 ' + (bp.theta >= 0 ? '+' : '') + bp.theta.toFixed(2) + ' ' + ci +
                  '（锚点 ' + rep.bt.anchor + ' = 0，强过 ' + (rep.bt.players.length - above - 1) + ' 人）');
    }
  }

  /* 逐对手战绩 */
  console.log('\n     逐对手：');
  const per = new Map();
  for (const g of rep.detail) {
    const isA = g.a === uniq[0].name;
    if (!isA && g.b !== uniq[0].name) continue;
    const foe = isA ? g.b : g.a;
    const sc = isA ? g.score.a : g.score.b;
    const r = per.get(foe) || { w: 0, d: 0, l: 0 };
    if (sc === 1) r.w++; else if (sc === 0.5) r.d++; else r.l++;
    per.set(foe, r);
  }
  for (const [foe, r] of [...per.entries()].sort((a, b) => (b[1].w - b[1].l) - (a[1].w - a[1].l))) {
    console.log('       ' + pad2(foe, 16) + pad2(r.w + '胜 ' + r.d + '平 ' + r.l + '负', 14));
  }

  if (args.out) console.log('\n  结果已存到 ' + save('challenge', { smoke, spar: sp, tourney: rep }) + '\n');
  else console.log('');
}

function pad2(s, n) {
  s = String(s);
  const w = [...s].reduce((a, c) => a + (c.charCodeAt(0) > 127 ? 2 : 1), 0);
  return s + ' '.repeat(Math.max(0, n - w));
}

/* -------------------------------- 入口 -------------------------------- */
const HELP = `
  即时象棋 RTS · AI 竞技场

    node arena/runner/cli.js bots
    node arena/runner/cli.js challenge --bot ./my.js              ← 一条命令出排名
    node arena/runner/cli.js check   --bot ./my.js
    node arena/runner/cli.js spar    --bot ./my.js [--games 6] [--opponents random,greedy]
    node arena/runner/cli.js tourney --bots a.js,b.js,c.js [--seeds 3] [--scoring 3-1-0]
    node arena/runner/cli.js tourney --frozen results/xxx-frozen   ← 正式赛从快照打
    node arena/runner/cli.js match   --red a.js --black builtin:greedy [--seed 7]
    node arena/runner/cli.js record  --red builtin:heuristic --black builtin:greedy [--seed 7]

  开赛流程：
    freeze → tourney --frozen → verify-frozen
    node arena/runner/cli.js freeze --label round1 --deadline 2026-10-26T20:00:00
    node arena/runner/cli.js tourney --frozen arena/results/xxxx-frozen --seeds 3
    node arena/runner/cli.js verify-frozen --dir arena/results/xxxx-frozen

  机器人标识：
    builtin:random | builtin:greedy | builtin:heuristic     进程内基准
    ./path/bot.js                                         单文件选手（沙箱）
    ./path/dir/                                           作品目录（meta.json + bot.js）

  通用参数：
    --budget 50          单回合毫秒预算
    --interval 600       机器人出手间隔(ms)
    --config k=v,k=v     覆盖规则参数（moveMs / cdRatio / maxMov / drawMs / maxMs / policy ...）
    --no-adjudicate      关闭"超时按子力判胜负"
    --seed 7             单场种子
    --base 1000          种子池起点
    --anchor greedy      Bradley-Terry 的锚点（该选手实力值固定为 0）
    --boot 200           BT 重抽样次数，0 = 不算区间
    --record [文件]      录制回放（match 用），不给文件名就存到 replay/samples/
    --frozen <目录>      从冻结快照读全部选手（tourney 用，正式赛必须这么打）
    --names a,b          为 --bots 路径按顺序指定主办方唯一身份
    --label <标签>       freeze 用：round1 / final，只写进 manifest
    --deadline <时间>    freeze 用：ISO 时间，晚于此时间的提交标 late
    --to <目录>          freeze 用：快照写到哪（默认 results/<时间戳>-frozen）
    --quiet              不打印进度
    --no-out             不落盘（默认会写一份到工作区的 results/，留作交卷证据）

  规则见 docs/RULES.md，API 见 docs/API.md，沙箱边界见 docs/SANDBOX.md，赛制见 docs/TOURNAMENT.md。
`;

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));

  try {
    switch (cmd) {
      case 'bots': return cmdBots();
      case 'check': return cmdCheck(args);
      case 'spar': return cmdSpar(args);
      case 'tourney': return await cmdTourney(args);
      case 'freeze': return cmdFreeze(args);
      case 'verify-frozen': return cmdVerifyFrozen(args);
      case 'match': return cmdMatch(args);
      case 'record': return cmdRecord(args);
      case 'challenge': return await cmdChallenge(args);
      case undefined:
      case '-h':
      case '--help':
      case 'help': return console.log(HELP);
      default:
        console.error('未知命令: ' + cmd);
        console.log(HELP);
        process.exitCode = 3;
    }
  } catch (e) {
    console.error('\n  出错了：' + (e && e.message || e) + '\n');
    if (process.env.DEBUG) console.error(e.stack);
    process.exitCode = 4;
  }
}

if (require.main === module) {
  Promise.resolve(main()).catch(e => {
    console.error('\n  出错了：' + (e && e.message || e) + '\n');
    if (process.env.DEBUG) console.error(e.stack);
    process.exitCode = 4;
  });
}

module.exports = { parseSpec, parseConfig, main };
