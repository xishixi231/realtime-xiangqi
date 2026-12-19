/* ============================================================================
   选手标识解析
   ----------------------------------------------------------------------------
   主 CLI 和选手包里的本地裁判都要用同一套解析规则，否则"我本地能跑、正式赛跑不了"
   这类问题会永远查不清。所以单独抽出来，两边 require 同一份。

   支持的写法：
     builtin:random | builtin:greedy | builtin:heuristic
     ./path/bot.js
     ./path/dir/                 目录里找 meta.json + bot.js（或唯一的 .js）
   ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readBot, normalizeSource } = require('./sandbox');

/**
 * 路径归一化。
 *
 * 为什么需要：Windows 上 Desktop 常常是 junction（C:\Users\x\Desktop → D:\Desktop），
 * 于是"同一个文件"会有两种写法。path.resolve 用的是 cwd 的写法，而 __dirname 是
 * Node 规范化过的写法，两边一比就永远不相等 —— 结果就是"把自己当成另一个选手"，
 * 循环赛里自己跟自己打了两局。必须用 realpath 收敛到同一个字符串。
 */
function real(p) {
  const abs = path.resolve(p);
  try { return fs.realpathSync.native ? fs.realpathSync.native(abs) : fs.realpathSync(abs); }
  catch (e) { return abs; }
}

/** 读同目录下的 meta.json，没有就返回 null */
function readMeta(dir) {
  const mf = path.join(dir, 'meta.json');
  if (!fs.existsSync(mf)) return null;
  try { return JSON.parse(fs.readFileSync(mf, 'utf8')); }
  catch (e) { throw new Error(mf + ' 不是合法 JSON：' + e.message); }
}

/** 把 "builtin:x" / "./x.js" / "./dir/" 解析成 match 认的 spec */
function parseSpec(str) {
  if (!str) throw new Error('缺少机器人标识');
  if (str.startsWith('builtin:')) return { kind: 'builtin', name: str.slice(8) };

  const abs = real(str);
  if (!fs.existsSync(abs)) throw new Error('找不到: ' + abs);

  let meta = null;
  let file = abs;

  if (fs.statSync(abs).isDirectory()) {
    /* 目录形式：meta.json 描述作品，bot.js 是入口 */
    meta = readMeta(abs);
    const m = meta || {};
    const preferred = m.file ? path.join(abs, m.file) : path.join(abs, 'bot.js');
    if (fs.existsSync(preferred)) file = preferred;
    else {
      const js = fs.readdirSync(abs).filter(f => f.endsWith('.js'));
      if (js.length !== 1) throw new Error(abs + ' 里找不到 bot.js，且目录里有 ' + js.length + ' 个 .js');
      file = path.join(abs, js[0]);
    }
  } else {
    /* 直接给了文件：例如 bots/submissions/张三/bot.js —— 顺手读同目录的 meta.json，
       否则名字只能从文件名推，会变成 "bot" 这种没法看的名字 */
    meta = readMeta(path.dirname(abs));
  }

  const b = readBot(file);
  const m = meta || {};

  /* 没 meta.json 时的名字回退顺序：目录名 → 文件名。
     作品目录里入口叫 bot.js，直接用它当名字会得到一堆叫 "bot" 的选手，
     榜单上根本分不清谁是谁。 */
  const base = path.basename(file).replace(/\.js$/i, '');
  const fallback = base === 'bot' ? path.basename(path.dirname(file)) : (b.name || base);

  return {
    kind: 'sandbox',
    name: m.name || fallback,
    author: m.author || null,
    note: m.note || null,
    source: normalizeSource(b.source),
    file: real(b.file || file),
    dir: fs.statSync(abs).isDirectory() ? abs : null
  };
}

const BASELINE = path.resolve(__dirname, '..', 'bots', 'baseline');
const BUILTIN_NAMES = ['random', 'greedy', 'heuristic'];

/**
 * 解析"对手"参数（各工具的 --vs / spar 的 --opponents 都用这套）。
 *
 * 为什么单独抽出来：以前只有 spar 认"光秃名字"，`--vs hunter` 在 leak/bench/
 * audit/why 里会直接崩（"没有这个内置机器人: hunter"）。选手想量自己跟天花板的
 * 差距，结果撞在参数解析上——这种不一致最让人莫名其妙。
 *
 *   random | greedy | heuristic  → 进程内基准
 *   hunter（或任何 baseline/ 下的文件名） → 直接找 bots/baseline/<名字>.js
 *   ./x.js、./dir/              → parseSpec
 */
function resolveFoe(s) {
  s = String(s == null ? '' : s).trim();
  if (!s) throw new Error('缺少对手');
  if (BUILTIN_NAMES.includes(s)) return { kind: 'builtin', name: s };
  if (!/[\\/]/.test(s) && !s.startsWith('builtin:')) {
    const guess = path.join(BASELINE, s + '.js');
    if (fs.existsSync(guess)) return parseSpec(guess);
    /* 也认参赛作品的光秃名字：--vs 小米 直接打 bots/submissions/小米/ */
    const work = path.join(__dirname, '..', 'bots', 'submissions', s);
    if (fs.existsSync(work)) return parseSpec(work);
  }
  return parseSpec(s);
}

/**
 * 扫一个目录，收集里面所有作品。
 * 子目录 = 一个作品；散落的 .js 也算一个作品。
 */
function readTree(dir, exclude) {
  if (!fs.existsSync(dir)) return [];
  const skip = exclude && exclude.file ? real(exclude.file) : null;
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name.startsWith('.') || ent.name === 'README.md') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      try { out.push(parseSpec(p)); } catch (e) { /* 目录不完整就跳过 */ }
    } else if (ent.name.endsWith('.js')) {
      try { out.push(parseSpec(p)); } catch (e) { /* 跳过 */ }
    }
  }
  return out.filter(s => !skip || s.file !== skip);
}

/** 文件摘要 + 时间戳，冻结与留痕用 */
function fingerprint(file) {
  const buf = fs.readFileSync(file);
  const st = fs.statSync(file);
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    size: buf.length,
    mtime: st.mtime.toISOString()
  };
}

module.exports = { parseSpec, resolveFoe, readTree, fingerprint, real, BASELINE };
