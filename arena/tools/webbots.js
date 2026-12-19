#!/usr/bin/env node
/* ============================================================================
   把参赛作品打包成浏览器能加载的一个文件
   ----------------------------------------------------------------------------
   node arena/tools/webbots.js

   背景：
     · 选手的 bot.js 写的是 `module.exports = fn`，那是 Node 的加载方式，
       浏览器里直接 <script> 会因为 module 未定义而挂掉。
     · 页面是 file:// 打开的，fetch 本地文件被 CORS 挡死，所以不能运行时去读源码。

   做法：把每份源码原样塞进一个 JS 字符串表，生成
   `arena/bots/submissions-web.js`，由一个 <script> 标签加载。
   加载时用 `new Function('module','exports',src)` 跑一遍，取出 module.exports，
   再挂到 globalThis.XQ_BOTS 上——和 bots/baseline/hunter.js 走的是同一条路。

   为什么不用沙箱：这只是给你自己看棋用。选手代码在这里是**直接跑在主线程**的，
   死循环会卡住页面。要严谨评测请用 runner/cli.js（那边有 vm 超时）。
   ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');

const ARENA = path.resolve(__dirname, '..');
const SUBS = path.join(ARENA, 'bots', 'submissions');
/* 正在参赛的人还在 参赛/<名字>/ 里，没封存就不会出现在 submissions。
   只扫 submissions 的后果：新赛季开赛时下拉框里全是上一季的人，新选手一个都看不到。 */
const CONTEST = path.join(ARENA, '..', '参赛');
const SPAR = path.join(ARENA, 'bots', 'sparring');
const OUT = path.join(ARENA, 'bots', 'submissions-web.js');

function main(opt) {
  opt = opt || {};
  const official = opt.officialEntries ? new Set() : opt.officialNames ? new Set(opt.officialNames.map(n => n.toLowerCase())) : null;
  const listDirs = p => (fs.existsSync(p)
    ? fs.readdirSync(p, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith('.'))
        .map(e => e.name).sort((a, b) => a.localeCompare(b, 'zh'))
    : []);

  /* 两个来源：参赛/ 里正在写的（本季），submissions 里封过的（含历届）。
     同名以 参赛/ 为准——那是选手最新的代码。 */
  const entries = [];
  const seen = new Set();
  const live = [];

  for (const name of listDirs(CONTEST)) {
    if (official) continue;
    const file = path.join(CONTEST, name, 'bots', 'submissions', name, 'bot.js');
    if (!fs.existsSync(file)) continue;
    entries.push({ name, src: fs.readFileSync(file, 'utf8'), live: true });
    seen.add(name.toLowerCase());
    live.push(name);
  }

  for (const { name, source } of opt.officialEntries || []) {
    entries.push({ name, src: source, live: true });
    seen.add(name.toLowerCase());
  }

  const archived = [];
  for (const name of listDirs(SUBS)) {
    if (official && !official.has(name.toLowerCase())) continue;
    const file = path.join(SUBS, name, 'bot.js');
    if (!fs.existsSync(file)) continue;
    /* 同名（不分大小写）= 就是 参赛/ 里那个人已经封存的那份，跳过。
       历史作品靠改名保留（hy4@2026-10），不能靠这里加后缀——
       加后缀会把"新写的那份"标成"上季的"，之前就是这么错的。 */
    if (seen.has(name.toLowerCase())) continue;
    entries.push({ name, src: fs.readFileSync(file, 'utf8'), live: !!official });
    archived.push(name);
  }

  /* 陪练（上赛季冠军之类）也放进来，观战页里能直接选来看 */
  if (fs.existsSync(SPAR)) {
    for (const f of fs.readdirSync(SPAR)) {
      if (!f.endsWith('.js')) continue;
      const nm = f.replace(/\.js$/, '');
      entries.push({ name: nm + '（陪练）', src: fs.readFileSync(path.join(SPAR, f), 'utf8') });
    }
  }

  const body = entries.map(e =>
    '    ' + JSON.stringify(e.name) + ': ' + JSON.stringify(e.src)
  ).join(',\n');

  const js = `/* 自动生成，别手改：node arena/tools/webbots.js
   把 bots/submissions/ 下的作品搬进浏览器。生成了 ${entries.length} 份。 */
(function () {
  'use strict';
  var root = (typeof globalThis !== 'undefined') ? globalThis : window;
  var SRC = {
${body}
  };
  var bots = root.XQ_BOTS = root.XQ_BOTS || {};
  var labels = root.XQ_BOT_LABELS = root.XQ_BOT_LABELS || {};
  for (var name in SRC) {
    try {
      var m = { exports: {} };
      /* 选手的 module.exports 是工厂函数：({side}) => ({interval, onTurn}) */
      new Function('module', 'exports', SRC[name])(m, m.exports);
      var factory = m.exports;
      if (typeof factory !== 'function') throw new Error('module.exports 不是函数');
      /* 回合异常统一由引擎记录，避免把异常记作空指令。 */
      bots[name] = factory;
      labels[name] = name + '（参赛）';
    } catch (e) {
      console.error('[submissions-web] 载入失败：' + name + ' — ' + (e && e.message));
    }
  }
})();
`;

  fs.writeFileSync(OUT, js, 'utf8');
  console.log('');
  console.log('  已写入 arena/bots/submissions-web.js（' + entries.length + ' 份）');
  console.log('');
  console.log(official ? '  正式参赛 ' + (opt.officialEntries?.length ?? archived.length) + ' 份（已通过封存校验和冒烟检查）' : '  在赛 ' + live.length + ' 份（参赛/ 里，还没封存也算）');
  for (const e of entries) {
    if (e.live) console.log('    · ' + e.name.padEnd(16) + (e.src.length / 1024).toFixed(1) + ' KB');
  }
  console.log('');
  console.log('  历史 ' + (official ? 0 : archived.length) + ' 份（bots/submissions/ 里封过的）');
  for (const e of entries) {
    if (!e.live) console.log('    · ' + e.name.padEnd(16) + (e.src.length / 1024).toFixed(1) + ' KB');
  }
  console.log('');
  console.log('  刷新 arena/index.html，红黑下拉框里就能选到它们。');
  console.log('');
}

if (require.main === module) main();
module.exports = { main };
