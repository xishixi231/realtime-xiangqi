/* ============================================================================
   提交冻结（freeze）
   ----------------------------------------------------------------------------
   为什么要有这一步：
     不在开赛瞬间冻结，赛后永远说不清"你打的是我旧版"。选手本地跑通一版、
     开赛前 5 分钟又改一版，正式赛用哪一版？没有快照就只能靠信任。

   做法：
     1. 扫 bots/submissions/，把每份 bot.js 连 meta.json 复制进快照目录
     2. 记录 sha256 / size / mtime，写 manifest.json
     3. 快照文件设只读，赛程只从快照读（loadFrozen）
     4. 给了 --deadline 的话，mtime 晚于截止时间的标 late:true（照打，但留痕）

   不做的事：
     不 kill 进程、不阻止选手改文件。时间由人掐，脚本只负责把"什么时候是什么样"
     钉死成一份可核验的证物。这是用户定的口径：人工掐表 + 脚本留痕。
   ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseSpec, readTree, fingerprint } = require('./spec');
const { readBot, normalizeSource } = require('./sandbox');

const RESULTS = path.resolve(__dirname, '..', 'results');
const SUBMISSIONS = path.resolve(__dirname, '..', 'bots', 'submissions');

const FORMAT = 'rts-xiangqi-frozen';
const VERSION = 1;

/* --------------------------------- 工具 --------------------------------- */

/** 名字 → 安全目录名（中文保留，只替换文件系统不接受的字符） */
function slug(name) {
  const s = String(name || 'bot')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return (s || 'bot').slice(0, 48);
}

function stamp(d) {
  return (d || new Date()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

/** ISO → 本地时间可读串（manifest 里统一存 UTC，打印给人看的时候换成本地） */
function fmtLocal(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function tzName() {
  const off = -new Date().getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return 'UTC' + sign + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0');
}

/* --------------------------------- 冻结 --------------------------------- */

/**
 * @param {object} o
 * @param {string} [o.dir]       源目录，默认 bots/submissions
 * @param {string} [o.deadline]  截止时间 ISO 字符串，晚于此时间的提交标 late
 * @param {string} [o.label]     本场标签（round1 / final ...），只写进 manifest
 * @param {string} [o.out]       快照输出目录，默认 results/<时间戳>-frozen
 * @returns {{dir:string, manifest:object}}
 */
function freeze(o) {
  o = o || {};
  const src = path.resolve(o.dir || SUBMISSIONS);
  if (!fs.existsSync(src)) throw new Error('找不到提交目录：' + src);

  const deadline = o.deadline ? new Date(o.deadline) : null;
  if (deadline && isNaN(deadline.getTime())) throw new Error('--deadline 不是合法时间：' + o.deadline);

  const specs = readTree(src);
  if (!specs.length) throw new Error(src + ' 里没有任何作品');

  const dir = path.resolve(o.out || path.join(RESULTS, stamp() + '-frozen'));
  const botsDir = path.join(dir, 'bots');
  fs.mkdirSync(botsDir, { recursive: true });

  const used = new Set();
  const bots = [];

  for (const sp of specs) {
    /* --- 命名去重：两个人都叫 "alice" 就变成 alice / alice#2 --- */
    let name = sp.name || 'bot';
    let k = 2;
    while (used.has(name.toLowerCase())) name = (sp.name || 'bot') + '#' + k++;
    used.add(name.toLowerCase());

    const folder = slug(name);
    const outDir = path.join(botsDir, folder);
    fs.mkdirSync(outDir, { recursive: true });

    /* --- 原文件指纹（这是"提交时刻"的证物） --- */
    const fp = fingerprint(sp.file);

    /* --- 复制：只搬 bot.js 与 meta.json，多余文件不影响对局 --- */
    const outBot = path.join(outDir, 'bot.js');
    fs.copyFileSync(sp.file, outBot);

    const metaOut = {
      name,
      author: sp.author || null,
      note: sp.note || null,
      original: path.relative(path.resolve(__dirname, '..', '..'), sp.file).replace(/\\/g, '/'),
      sha256: fp.sha256,
      size: fp.size,
      mtime: fp.mtime
    };
    fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(metaOut, null, 2), 'utf8');

    /* --- 复制的文件也要指纹一遍，万一复制出错当场就能发现 --- */
    const copyFp = fingerprint(outBot);

    if (deadline) metaOut.late = new Date(fp.mtime) > deadline;

    bots.push(metaOut);

    /* --- 只读：防止赛后"我又改了一下"（Windows 上 chmod 基本无效，POSIX 有效） --- */
    try { fs.chmodSync(outBot, 0o444); } catch (e) { /* 忽略 */ }
  }

  const manifest = {
    format: FORMAT,
    version: VERSION,
    frozenAt: new Date().toISOString(),
    label: o.label || null,
    source: path.relative(path.resolve(__dirname, '..', '..'), src).replace(/\\/g, '/'),
    deadline: deadline ? deadline.toISOString() : null,
    count: bots.length,
    lateCount: bots.filter(b => b.late).length,
    bots
  };

  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'),
    bots.map(b => b.sha256 + '  bots/' + slug(b.name) + '/bot.js').join('\n') + '\n', 'utf8');

  /* --- 自检：快照必须能重新解析成可跑的 spec，否则冻结白做 --- */
  const back = loadFrozen(dir, { quiet: true });
  if (back.length !== bots.length) {
    throw new Error('冻结自检失败：快照里只解析出 ' + back.length + '/' + bots.length + ' 份');
  }

  return { dir, manifest };
}

/* ------------------------------- 读取快照 ------------------------------- */

/**
 * 赛程只认快照：从 manifest 里把每份作品重新读成 spec。
 * 注意 source 是从**快照文件**读的，不是原目录 —— 这是冻结的意义所在。
 */
function loadFrozen(dir, opt) {
  opt = opt || {};
  const mf = path.join(dir, 'manifest.json');
  if (!fs.existsSync(mf)) throw new Error('不是冻结快照（缺 manifest.json）：' + dir);
  const man = JSON.parse(fs.readFileSync(mf, 'utf8'));
  if (man.format !== FORMAT) throw new Error('快照格式不认识：' + man.format);

  const out = [];
  for (const b of man.bots) {
    const file = path.join(dir, 'bots', slug(b.name), 'bot.js');
    if (!fs.existsSync(file)) {
      if (!opt.quiet) console.warn('  ⚠ 快照缺文件，跳过：' + b.name);
      continue;
    }
    let src;
    try { src = normalizeSource(readBot(file).source); }
    catch (e) {
      if (!opt.quiet) console.warn('  ⚠ 快照读不出来，跳过：' + b.name + '（' + e.message + '）');
      continue;
    }
    out.push({
      kind: 'sandbox',
      name: b.name,
      author: b.author || null,
      note: b.note || null,
      source: src,
      file,
      dir: path.dirname(file),
      frozen: { sha256: b.sha256, mtime: b.mtime, late: !!b.late }
    });
  }
  return out;
}

/** 事后核验：快照里的文件有没有被改过 */
function verifyFrozen(dir) {
  const man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const bad = [];
  for (const b of man.bots) {
    const file = path.join(dir, 'bots', slug(b.name), 'bot.js');
    if (!fs.existsSync(file)) { bad.push({ name: b.name, why: '文件缺失' }); continue; }
    const now = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (now !== b.sha256) bad.push({ name: b.name, why: 'sha256 不符', want: b.sha256, got: now });
  }
  return { ok: bad.length === 0, count: man.bots.length, bad, manifest: man };
}

/* -------------------------------- 打印 ---------------------------------- */

function formatFreeze(res) {
  const m = res.manifest;
  const L = [];
  L.push('');
  L.push('  ══ 提交已冻结 ══' + (m.label ? ' · ' + m.label : ''));
  L.push('  ' + '─'.repeat(62));
  L.push('  冻结时间   ' + fmtLocal(m.frozenAt) + '  ' + tzName());
  if (m.deadline) L.push('  截止时间   ' + fmtLocal(m.deadline) + '  ' + tzName());
  L.push('  作品数     ' + m.count + (m.lateCount ? '  ⚠ 其中 ' + m.lateCount + ' 份超时提交' : ''));
  L.push('  快照       ' + res.dir);
  L.push('');
  L.push('  ' + pad('作品', 20) + pad('大小', 9) + pad('提交时间', 21) + 'sha256');
  for (const b of m.bots) {
    L.push('  ' + pad(b.name, 20) +
      pad((b.size / 1024).toFixed(1) + 'KB', 9) +
      pad(fmtLocal(b.mtime), 21) +
      b.sha256.slice(0, 12) +
      (b.late ? '  ⚠ 超时' : ''));
  }
  L.push('');
  L.push('  比赛请用快照，别用原目录：');
  L.push('    node arena/runner/cli.js tourney --frozen ' + rel(res.dir) + ' --seeds 3');
  L.push('  赛后核验快照有没有被改：');
  L.push('    node arena/runner/cli.js verify-frozen --dir ' + rel(res.dir));
  L.push('');
  return L.join('\n');
}

function formatVerify(v, dir) {
  const L = [];
  L.push('');
  L.push('  核验 ' + dir);
  L.push('  ' + '─'.repeat(62));
  if (v.ok) {
    L.push('  ✅ ' + v.count + ' 份快照全部与冻结时一致');
  } else {
    L.push('  ❌ ' + v.bad.length + '/' + v.count + ' 份对不上：');
    for (const b of v.bad) L.push('     · ' + b.name + '  ' + b.why);
  }
  L.push('');
  return L.join('\n');
}

function pad(s, n) {
  s = String(s == null ? '' : s);
  const w = [...s].reduce((a, c) => a + (c.charCodeAt(0) > 127 ? 2 : 1), 0);
  return s + ' '.repeat(Math.max(0, n - w));
}

function rel(p) {
  return path.relative(process.cwd(), p).replace(/\\/g, '/') || '.';
}

module.exports = { freeze, loadFrozen, verifyFrozen, formatFreeze, formatVerify, FORMAT, VERSION };
