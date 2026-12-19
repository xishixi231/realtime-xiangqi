/* ============================================================================
   对局账本 —— 打过的局不再重打
   ----------------------------------------------------------------------------
   问题：循环赛是 C(N,2) × 每对局数。加一个人，前面所有的局都重算一遍。
   六个人 360 局要 13 分钟，加第七个人又 13 分钟，其实只多了 144 局新的。

   但不能无脑复用：**规则一变，旧局就是另一套物理规则**，混着算等于两套标准。
   所以每条对局都挂在「规则指纹」下面（ruleset.json 的 version + 引擎版本）。
   指纹变了 → 整本账作废，从头打。指纹没变 → 只补缺的那些局。

   账本是纯数据，随比赛结果一起留在 arena/results/ledger.json。
   ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');

const ARENA = path.resolve(__dirname, '..');
const RULESET_FILE = path.join(ARENA, 'ruleset.json');
const LEDGER_FILE = path.join(ARENA, 'results', 'ledger.json');

function ruleset() {
  try {
    const j = JSON.parse(fs.readFileSync(RULESET_FILE, 'utf8'));
    return { version: j.version | 0, engine: String(j.engine || ''), note: j.note || '' };
  } catch (e) {
    return { version: 0, engine: '', note: '(ruleset.json 缺失)' };
  }
}

/** 规则指纹：只由"会改变对局结果的东西"决定 */
function fingerprint() {
  const r = ruleset();
  return `ruleset${r.version}/${r.engine}`;
}

/** 对局的唯一键：谁执红、谁执黑、哪颗种子。顺序固定，不排序——红黑不可互换。 */
function key(redName, blackName, seed, profile) {
  /* 档位进键：同一颗种子在 train / exam 下是两套完全不同的参数，
     不分开的话，先用训练档跑过的局会被考试档当成'打过'直接复用。 */
  const p = profile && profile !== 'train' ? '|' + profile : '';
  return `${redName}|${blackName}|${seed}${p}`;
}

function empty() {
  return { fp: fingerprint(), ruleset: ruleset(), games: {}, updated: null };
}

function load(file) {
  const f = file || LEDGER_FILE;
  if (!fs.existsSync(f)) return empty();
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j.games = j.games || {};
    return j;
  } catch (e) {
    return empty();
  }
}

function save(ledger, file) {
  const f = file || LEDGER_FILE;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  ledger.fp = fingerprint();
  ledger.ruleset = ruleset();
  ledger.updated = new Date().toISOString();
  fs.writeFileSync(f, JSON.stringify(ledger, null, 1), 'utf8');
  return f;
}

/**
 * 把一本账整理成"当前指纹可用"的缓存表。
 * 指纹不符 → 返回空表 + stale 标记（调用方负责提示"规则变了，重打"）。
 */
function cache(ledger) {
  const fp = fingerprint();
  const map = new Map();
  if (ledger && ledger.fp === fp) {
    for (const k in ledger.games) map.set(k, ledger.games[k]);
  }
  return { map, stale: !!(ledger && ledger.fp && ledger.fp !== fp), fp };
}

/**
 * 把一份旧的 result.json 收编进账本（人工断言：那批局是在**当前规则**下打的）。
 * 用在改了 ruleset.json 但代码其实没动、或者想抢救一批旧结果的时候。
 */
function adopt(ledger, resultDir, ident) {
  const idOf = n => (ident && ident.get(n)) || '-';
  const file = path.join(resultDir, 'result.json');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  let n = 0;
  for (const g of (j.detail || [])) {
    const red = g.aSide === 'r' ? g.a : g.b;
    const black = g.aSide === 'r' ? g.b : g.a;
    const score = g.aSide === 'r'
      ? { r: g.score.a, b: g.score.b }
      : { r: g.score.b, b: g.score.a };
    const material = g.material || { r: 0, b: 0 };
    ledger.games[key(red, black, g.seed)] = {
      winner: g.winner, score, t: g.t, reason: g.reason,
      material, violations: [], rules: g.rules,
      rh: idOf(red), bh: idOf(black), adopted: true
    };
    n++;
  }
  return n;
}

module.exports = { ruleset, fingerprint, key, empty, load, save, cache, adopt, LEDGER_FILE };
