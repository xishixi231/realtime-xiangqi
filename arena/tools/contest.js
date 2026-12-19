#!/usr/bin/env node
/* ============================================================================
   办赛一条龙
   ----------------------------------------------------------------------------
   把"给 AI 发卷 → 收回来 → 校验 → 测 → 排名"压成两条命令：

     node arena/tools/contest.js new 张三    出卷：生成 参赛/张三 这个工作区
     node arena/tools/contest.js list        看有哪些卷、交没交
     node arena/tools/contest.js run         收卷 + 校验 + 对局 + 排名

   为什么长这样：`freeze → verify-frozen → 只读快照 → 超时留痕` 那一套是给
   **公网收陌生人提交**准备的（要能事后跟人辩"你交的就是这一版"）。
   本机串行地一个个跑，没人有动机抵赖，那套是纯负担，所以这里不用它。

   收卷按出卷时生成的 package-manifest.json 核对工作区；正式赛只读取封存的 bot.js + meta.json。
   清单缺失或被改、封存无效时，不进入正式赛；--strict 还会拒收清单内的非作品改动。

   目录约定（只这一条，不用记别的）：
     参赛/张三/                     ← 他的工作区，整个发给他
     参赛/李四/
     arena/bots/submissions/        ← 收卷落点，由本脚本写入
   ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const season = require('../season');
const ARENA = path.resolve(__dirname, '..');
const ROOT = path.resolve(ARENA, '..');
const CONTEST = path.join(ROOT, '参赛');
const localClock = require('../runner/clock');
const clock = require('./session-store').create(CONTEST, localClock);
const PACKAGE_MANIFEST = 'package-manifest.json';
const DEADLINE_TOLERANCE_MS = 2000;
const RESERVED_IDENTITIES = new Set(['random', 'greedy', 'heuristic', 'hunter']);
/* 出卷时写进 bot.js 的模板内容。用来判断"这份卷到底交了没有"：
   还是模板 = 没动过 = 不该上场。 */
const { templateBot } = require('../pack/build');

/* 交付日志里要用的最小标记 */
const OK = '✅', WARN = '⚠️ ', BAD = '❌';

function die(msg) {
  console.log('');
  console.log('  ' + BAD + ' ' + msg);
  console.log('');
  process.exitCode = 1;
}

function pad(s, n) {
  s = String(s == null ? '' : s);
  const w = [...s].reduce((a, c) => a + (c.charCodeAt(0) > 127 ? 2 : 1), 0);
  return s + ' '.repeat(Math.max(0, n - w));
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const k = a.slice(2);
    const n = argv[i + 1];
    if (n == null || n.startsWith('--')) out[k] = true;
    else { out[k] = n; i++; }
  }
  return out;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 递归列文件，返回相对路径（用 / 分隔，跨平台比较才能相等） */
function walk(dir, base, out) {
  base = base || dir; out = out || [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, base, out);
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/** 手写递归拷贝。
    不用 fs.cpSync({recursive:true})：在 Node 22.22.2 / Windows 上它对这个场景
    会直接把进程打崩（退出码 139 段错误），而且不给任何报错信息。 */
function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, ent.name);
    const b = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(a, b);
    else fs.writeFileSync(b, fs.readFileSync(a));
  }
}

/* ============================== 出卷 ============================== */
/* 一次可以出多份：new 张三 李四 王五
   一个人一份是硬性的（包里的 WORKSPACE.md、命令示例都写死了名字，
   而且共用一个目录会互相踩：一个改脏 engine/ 就说不清是谁干的）。
   但没必要为这个让人敲三遍命令。 */
function cmdNew(args) {
  const names = args._.filter(Boolean);
  if (!names.length) {
    return die('要给选手起名字，例如：  node arena/tools/contest.js new 张三 李四');
  }

  /* 顺手把「对话框那份」刷新一下：正文只在 pack/message.md 里，
     开赛提示词.md 是它的渲染结果。出卷时不刷，手上那份就会是旧规则。 */
  try { require('../pack/make-prompt').sync(true); } catch (e) { /* 渲染失败不影响出卷 */ }

  const made = [], skipped = [];
  fs.mkdirSync(CONTEST, { recursive: true });

  for (const name of names) {
    if (RESERVED_IDENTITIES.has(name.toLowerCase())) { skipped.push([name, '该身份名保留给基准机器人']); continue; }
    if (/[\\/|,\r\n]/.test(name) || name !== name.trim()) { skipped.push([name, '名字不能含斜杠、竖线、逗号、换行或首尾空白']); continue; }
    const out = path.join(CONTEST, name);
    /* 只要这个目录存在就跳过，不看它空不空。
       这条是硬保护：pack/build.js 拿到一个带 WORKSPACE.md 的目录会先清空再重建，
       所以一旦这里放行，"重新出一份"就等于**把选手写好的 bot.js 删掉**。
       宁可让人手动删目录，也不能让工具替人做这个决定。 */
    /* 存在就跳过，但**空目录除外**：
       目录被别的程序占着当工作目录时删不掉（EBUSY），清空之后仍然删不掉。
       留着它只会让这个名字永远出不了卷。空目录里没有任何东西可丢，直接复用。 */
    if (fs.existsSync(out) && fs.readdirSync(out).length > 0) {
      skipped.push([name, '已经有 参赛/' + name + ' 了（我不会覆盖别人写的东西；要重出请先手动删掉它）']);
      continue;
    }
    const r = spawnSync(process.execPath, [
      path.join(ARENA, 'pack', 'build.js'),
      '--name', name, '--author', name, '--out', out
    ], { stdio: names.length > 1 ? 'ignore' : 'inherit' });

    if (r.status !== 0) skipped.push([name, '打包失败']);
    else {
      const manifest = path.join(out, PACKAGE_MANIFEST);
      if (!fs.existsSync(manifest)) skipped.push([name, '打包缺少 package-manifest.json']);
      else {
        const baselineDir = path.join(CONTEST, '.manifests');
        fs.mkdirSync(baselineDir, { recursive: true });
        fs.copyFileSync(manifest, path.join(baselineDir, name + '.json'));
        made.push(name);
      }
    }
  }

  if (made.length) {
    console.log('');
    console.log('  ' + OK + '  出好了 ' + made.length + ' 份，每份整个文件夹发给他：');
    for (const n of made) console.log('        ' + path.join(CONTEST, n));
    console.log('');
     console.log('     每份里可编辑 `bots/submissions/<名字>/bot.js` 和同目录的 `meta.json`。');
  }
  if (skipped.length) {
    console.log('');
    for (const [n, why] of skipped) console.log('  ' + WARN + ' ' + n + '：' + why);
  }
  if (made.length) {
    console.log('');
    console.log('     全部收齐之后跑一次就行（会把 参赛/ 下所有人都收上来）：');
    console.log('        node arena/tools/contest.js run');
    console.log('');
  } else if (skipped.length) {
    /* 一份都没出成，必须叫出来。以前这里退出码还是 0，
       加上一屏 ⚠️ 混在打包日志里，很容易被当成"跑成功了"。 */
    console.log('');
    console.log('  ' + BAD + ' 一份都没出成（上面每条都写了原因）。');
    console.log('     想确认到底有哪些卷：node arena/tools/contest.js list');
    console.log('');
    process.exitCode = 1;
  }
}

/* ============================== 校验 ============================== */
/* 以出卷时的最终包清单为准；作品和自测/收卷产物允许变化，规则说明也纳入核验。 */
const SKIP_PREFIX = ['bots/submissions/', 'results/', '.snapshots/', '.sealed/'];
const SKIP_FILE = ['.session.json', PACKAGE_MANIFEST];

function isWorkspaceMutable(rel) {
  return SKIP_FILE.includes(rel) || SKIP_PREFIX.some(p => rel.startsWith(p)) || /^replay\/.+\.json$/.test(rel);
}

function verifyWorkspace(wsDir, workspaceName) {
  const changed = [], missing = [], added = [];
  const localManifest = path.join(wsDir, PACKAGE_MANIFEST);
  const hostManifest = path.join(CONTEST, '.manifests', (workspaceName || path.basename(wsDir)) + '.json');
  const source = hostManifest;
  let manifest = null;
  try {
    if (fs.existsSync(source)) manifest = JSON.parse(fs.readFileSync(source, 'utf8'));
  } catch (e) { /* malformed or truncated package manifest */ }

  if (fs.existsSync(hostManifest) && manifest && manifest.version === 1 && Array.isArray(manifest.files)) {
    const expected = new Map(manifest.files.map(f => [f.path, f.sha256]));
    if (fs.existsSync(hostManifest) && !fs.existsSync(localManifest)) missing.push(PACKAGE_MANIFEST);
    else if (fs.existsSync(hostManifest) && sha256(hostManifest) !== sha256(localManifest)) changed.push(PACKAGE_MANIFEST);
    for (const [rel, hash] of expected) {
      if (isWorkspaceMutable(rel)) continue;
      const file = path.join(wsDir, rel);
      if (!fs.existsSync(file)) missing.push(rel);
      else if (sha256(file) !== hash) changed.push(rel);
    }
    for (const rel of walk(wsDir)) {
      if (isWorkspaceMutable(rel) || rel === PACKAGE_MANIFEST) continue;
      if (!expected.has(rel)) added.push(rel);
    }
    return { changed, missing, added, baselineMissing: false };
  }

  /* Legacy workspaces have no issuance manifest. Retain the old comparison as a warning,
     but do not pretend the current source tree is the exact package they received. */
  for (const rel of walk(wsDir)) {
    if (isWorkspaceMutable(rel)) continue;
    const mine = path.join(ARENA, rel);
    if (!fs.existsSync(mine)) { added.push(rel); continue; }
    if (sha256(path.join(wsDir, rel)) !== sha256(mine)) changed.push(rel);
  }
  return { changed, missing, added, baselineMissing: true };
}

/* 找出这个工作区里的作品目录：bots/submissions/<任意>/ */
function findWorks(wsDir, ownName) {
  const dir = path.join(wsDir, 'bots', 'submissions');
  if (!fs.existsSync(dir)) return [];
  const works = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || ent.name === 'README.md') continue;
    const p = path.join(dir, ent.name);
    if (!ent.isDirectory()) continue;
    const bot = path.join(p, 'bot.js');
    if (!fs.existsSync(bot)) continue;
    let meta = {};
    const mf = path.join(p, 'meta.json');
    if (fs.existsSync(mf)) {
      try { meta = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch (e) { meta = {}; }
    }
    works.push({ dir: p, bot, meta, dirName: ent.name });
  }
  return works;
}

/* ============================== 查卷 ============================== */
/* 加这条是因为一个很实际的困惑：「我跑了 new，怎么没出来？」
   包在 D:\...\参赛\<名字> 里，一共 34 个文件，只是不出现在任何屏幕上。
   与其让人去资源管理器里翻，不如让工具直接把"有哪些卷、每份什么状态"列出来。
   判据只有两条：这份卷完整吗？选手动手了吗？ */
function cmdList() {
  console.log('');
  if (!fs.existsSync(CONTEST)) {
    console.log('  还没有 参赛/ 目录 —— 一份卷都没出过。');
    console.log('  出卷：  node arena/tools/contest.js new 张三 李四');
    console.log('');
    return;
  }

  const names = fs.readdirSync(CONTEST, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort((a, b) => a.localeCompare(b, 'zh'));

  if (!names.length) {
    console.log('  参赛/ 是空的 —— 一份卷都没出过。');
    console.log('  出卷：  node arena/tools/contest.js new 张三 李四');
    console.log('');
    return;
  }

  console.log('  参赛/ 下 ' + names.length + ' 份');
  console.log('  ' + '─'.repeat(66));

  let ready = 0;
  for (const name of names) {
    const ws = path.join(CONTEST, name);

    /* ---- 1. 这份目录到底是不是一份卷 ----
       最常见的"没出来"就是：人自己新建了个文件夹，以为出卷成功了。
       那种目录里没有 WORKSPACE.md，打包器也从没碰过它。 */
    const lack = [];
    if (!fs.existsSync(path.join(ws, 'WORKSPACE.md'))) lack.push('WORKSPACE.md');
    const sealed = readSealedWork(ws);
    const bot = path.join(ws, 'bots', 'submissions', name, 'bot.js');
    if (sealed.error && !fs.existsSync(bot)) lack.push('bots/submissions/' + name + '/bot.js');

    if (lack.length) {
      console.log('  ' + pad(name, 12) + WARN + '不是一份卷（缺 ' + lack.join('、') + '）');
      console.log('        ' + '如果是你自己建的文件夹，删掉它，再跑 new ' + name);
      continue;
    }

    /* ---- 2. 只按封存副本判断是否可参赛 ---- */
    if (sealed.error) {
      console.log('  ' + pad(name, 12) + WARN + ' 已有作品但尚未封存：' + sealed.error);
      continue;
    }
    const sealedBot = sealed.bot;
    const raw = fs.readFileSync(sealedBot, 'utf8');
    const untouched = raw === templateBot(name);
    const size = (Buffer.byteLength(raw) / 1024).toFixed(1) + ' KB';

    const v = verifyWorkspace(ws, name);
    const extra = [];
    if (v.changed.length) extra.push('另改 ' + v.changed.length + ' 个文件');
    if (v.missing.length) extra.push('另删 ' + v.missing.length + ' 个');
    if (v.added.length) extra.push('另多 ' + v.added.length + ' 个');

    if (untouched) {
      console.log('  ' + pad(name, 12) + '·  封存 bot.js 还是模板（' + size + '，一个字没改）');
      if (extra.length) console.log('        ' + extra.join('，'));
    } else {
      console.log('  ' + pad(name, 12) + OK + ' 已封存：bot.js ' + size + '（模板之外）' +
        (extra.length ? '   ' + extra.join('，') : ''));
      ready++;
    }
  }

  console.log('');
  if (ready < 2) {
    console.log('  能上台的 ' + ready + ' 个，开打要 2 个以上。');
    console.log('  把卷发给 AI（整个文件夹，或只给它 bots/submissions/<名字>/bot.js 一个文件），');
    console.log('  收回来放回同名目录，再跑：node arena/tools/contest.js run');
  } else {
    /* 漏跑 start 是这一季真实发生过的事故：8 份卷一份都没登记时限，
     于是谁超时都无从判断。所以这里不静默——没登记的份数直接印出来。 */
  const withSess = names.filter(n => clock.read(path.join(CONTEST, n)));
  if (withSess.length < names.length) {
    console.log('  ' + WARN + '时限：' + withSess.length + '/' + names.length +
      ' 份已登记，其余 ' + (names.length - withSess.length) + ' 份不受时限约束');
    console.log('        发卷那一刻跑：node arena/tools/contest.js start <名字> --at HH:MM');
    console.log('');
  }

  console.log('  可以开打了：node arena/tools/contest.js run');
  }
  console.log('');
}

/* ============================== 收卷 + 对局 ============================== */
/* ============================ 开赛 · 计时 · 封存 ============================ */

function listWorkspaces() {
  if (!fs.existsSync(CONTEST)) return [];
  return fs.readdirSync(CONTEST, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort((a, b) => a.localeCompare(b, 'zh'));
}

/** 找到这份工作区真正的作品文件（跳过没动过的模板） */
function findBot(wsDir, name) {
  const subs = path.join(wsDir, 'bots', 'submissions');
  if (!fs.existsSync(subs)) return null;
  const dirs = fs.readdirSync(subs, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name);
  const tpl = templateBot(name);
  const real = dirs.filter(d => {
    const f = path.join(subs, d, 'bot.js');
    return fs.existsSync(f) && fs.readFileSync(f, 'utf8') !== tpl;
  });
  const pick = real.length === 1 ? real[0] : (real.find(d => d === name) || real[0]);
  if (!pick) return null;
  return path.join(subs, pick, 'bot.js');
}

/** 封一份：把当前 bot.js + meta.json 钉成副本，之后一律按副本算 */
function deadlineOf(s) {
  return s && s.start instanceof Date && Number.isFinite(s.start.getTime()) &&
    s.minutes != null && Number.isFinite(+s.minutes) && +s.minutes > 0
    ? s.start.getTime() + s.minutes * 60000 : null;
}

function sealOne(name, s, why) {
  try { return sealWork(name, s, why); }
  catch (e) {
    console.log('  ' + pad(name, 12) + BAD + ' 封存失败：' + e.message);
    return false;
  }
}

function sealWork(name, s, why) {
  const wsDir = path.join(CONTEST, name);
  const bot = findBot(wsDir, name);
  if (!bot) return false;
  const metaSrc = path.join(path.dirname(bot), 'meta.json');
  if (!fs.existsSync(metaSrc)) return false;
  const botBytes = fs.readFileSync(bot);
  const metaBytes = fs.readFileSync(metaSrc);
  try {
    const metaCheck = JSON.parse(metaBytes.toString('utf8'));
    if (!metaCheck || typeof metaCheck !== 'object' || Array.isArray(metaCheck)) return false;
  } catch (e) { return false; }

  const dir = path.join(wsDir, '.sealed');
  fs.mkdirSync(dir, { recursive: true });
  const dst = path.join(dir, 'bot.js');
  const metaDst = path.join(dir, 'meta.json');
  fs.writeFileSync(dst, botBytes);
  fs.writeFileSync(metaDst, metaBytes);
  const sha = sha256(dst);
  const meta = { file: '.sealed/meta.json', sha256: sha256(metaDst) };
  const received = new Date();
  const deadline = deadlineOf(s);
  const rec = Object.assign({}, s, {
    endedAt: (s && s.endedAt) || new Date().toISOString(),
    sealedAt: received.toISOString(),
    receivedAt: received.toISOString(),
    deadlineAt: deadline == null ? null : new Date(deadline).toISOString(),
    lateByMs: deadline == null ? null : Math.max(0, received.getTime() - deadline),
    deadlineToleranceMs: DEADLINE_TOLERANCE_MS,
    sealSource: path.relative(wsDir, path.dirname(bot)).split(path.sep).join('/'),
    sealFile: '.sealed/bot.js',
    sha256: sha,
    metaSealed: meta,
    sealReason: why || 'manual'
  });
  clock.write(wsDir, rec);
  return { sha, size: fs.statSync(dst).size, meta: !!meta };
}

function readSealedWork(wsDir) {
  const session = clock.read(wsDir);
  if (!session || !session.sealedAt) return { error: '尚未封存' };
  if (session.sealFile !== '.sealed/bot.js' || !/^[0-9a-f]{64}$/i.test(session.sha256 || ''))
    return { error: '封存记录缺少 bot.js 指纹' };
  const bot = path.join(wsDir, '.sealed', 'bot.js');
  if (!fs.existsSync(bot) || sha256(bot) !== session.sha256)
    return { error: '封存 bot.js 缺失或 sha256 不符' };
  const metaInfo = session.metaSealed;
  const meta = path.join(wsDir, '.sealed', 'meta.json');
  if (!metaInfo || metaInfo.file !== '.sealed/meta.json' || !/^[0-9a-f]{64}$/i.test(metaInfo.sha256 || '') ||
      !fs.existsSync(meta) || sha256(meta) !== metaInfo.sha256)
    return { error: '封存 meta.json 缺失或 sha256 不符' };
  let metaValue;
  try {
    metaValue = JSON.parse(fs.readFileSync(meta, 'utf8'));
    if (!metaValue || typeof metaValue !== 'object' || Array.isArray(metaValue)) throw new Error('格式错误');
  } catch (e) { return { error: '封存 meta.json 无法解析' }; }
  const deadline = deadlineOf(session);
  const receivedAt = new Date(session.receivedAt || session.sealedAt).getTime();
  if (!Number.isFinite(receivedAt)) return { error: '封存接收时间无效' };
  const lateByMs = deadline == null ? null : Math.max(0, receivedAt - deadline);
  const recovered = deadline != null && season.second(session) &&
    session.recoveredDeadline?.bot === session.sha256 &&
    session.recoveredDeadline?.meta === metaInfo.sha256 &&
    ['botSavedAt', 'metaSavedAt'].every(key =>
      Number.isFinite(Date.parse(session.recoveredDeadline[key])) &&
      Date.parse(session.recoveredDeadline[key]) <= deadline);
  return { bot, meta, metaValue, session, lateByMs, recovered };
}

function cmdStart(args) {
  const mins = args.minutes && args.minutes !== true ? +args.minutes : 60;
  if (!Number.isFinite(mins) || mins <= 0) return die('--minutes 必须是大于 0 的分钟数');

  /* 起点可以补录。真实的开赛时刻是"卷交到 AI 手里那一刻"——出完卷还要发提示词、
     配工作区，那几分钟不该算进选手的时限。所以这里允许事后把起点写回去：
       --at 01:20   今天 01:20（比现在还晚就当昨天）
       --ago 118    118 分钟前
     两种都只影响这一批人，其他人各自的起点不受影响。 */
  let startAt = new Date();
  let backfill = '';
  if (args.ago && args.ago !== true) {
    const m = +args.ago;
    if (!Number.isFinite(m) || m < 0) return die('--ago 要给分钟数，例如 --ago 118');
    startAt = new Date(Date.now() - m * 60000);
    backfill = m + ' 分钟前';
  } else if (args.at && args.at !== true) {
    const g = String(args.at).match(/^(\d{1,2}):(\d{2})$/);
    if (!g || +g[1] > 23 || +g[2] > 59) return die('--at 要写成 HH:MM，例如 --at 01:20');
    const d = new Date();
    d.setHours(+g[1], +g[2], 0, 0);
    if (d.getTime() > Date.now()) d.setDate(d.getDate() - 1);
    startAt = d;
    backfill = '补录 ' + String(args.at);
  }
  let names = args._.filter(x => !String(x).startsWith('-'));
  if (args.all) names = listWorkspaces();
  if (!names.length) {
    return die('给谁开赛：node arena/tools/contest.js start 张三 李四 --minutes 60');
  }
  console.log('');
  for (const n of names) {
    const dir = path.join(CONTEST, n);
    if (!fs.existsSync(dir)) { console.log('  ' + pad(n, 12) + BAD + ' 没有这份卷'); continue; }
    const prev = clock.read(dir);
    if (!prev && localClock.read(dir) && !args.force) {
      die(n + ' 只有工作区本地时钟记录；加 --force 由主办方重新登记');
      continue;
    }
    if (prev && !args.force) {
      if (!prev.start) {
        console.log('  ' + pad(n, 12) + WARN + ' 已有未计时的封存记录，--force 才重开');
        continue;
      }
      const st = clock.status(prev);
      console.log('  ' + pad(n, 12) + WARN + ' 已有开赛记录（已用 ' + st.used.toFixed(1) + ' 分钟），--force 才重开');
      continue;
    }
    clock.write(dir, {
      name: n, startedAt: startAt.toISOString(), minutes: mins, phase: (args.second || (args.force && prev?.sealedAt && require('./halftime-start').eligible(n))) ? 'second' : 'first',
      sealedAt: null, sealFile: null
    });
    const st = clock.status(clock.read(dir));
    console.log('  ' + pad(n, 12) + OK + ' 开赛，时限 ' + mins + ' 分钟' +
      (backfill ? '（起点 ' + backfill + '）' : '') +
      '  已用 ' + st.used.toFixed(1) + ' 分');
  }
  console.log('');
  console.log('  选手查时间：在他自己的工作区里跑   node clock.js');
  console.log('  主办方看板：node arena/tools/contest.js clock');
  console.log('  到点封存：  node arena/tools/contest.js seal --watch   （挂着，到点自动封）');
  console.log('');
}

function cmdClock() {
  const names = listWorkspaces();
  /* 目录不存在 和 目录是空的 是两件事，提示别混：
     新赛季归档完 参赛/ 还在，只是空的，这时候说'没有目录'会让人以为被删了。 */
  if (!names.length) {
    if (!fs.existsSync(CONTEST)) return die('还没有参赛/ 目录。');
    console.log('');
    console.log('  参赛/ 是空的 —— 还没有人开赛。');
    console.log('  出卷：  node arena/tools/contest.js new 张三 李四');
    console.log('');
    return;
  }
  const now = new Date();
  const hhmm = d => String(d.getHours()).padStart(2, '0') + ':' +
    String(d.getMinutes()).padStart(2, '0');

  console.log('');
  console.log('  ' + pad('选手', 12) + pad('已用', 10) + '状态 / 说明');
  console.log('  ' + '─'.repeat(64));

  let guessed = 0;
  for (const n of names) {
    const dir = path.join(CONTEST, n);
    const s = clock.read(dir);
    if (!s) { console.log('  ' + pad(n, 12) + pad('—', 10) + '未开赛'); continue; }

    const rawLb = clock.lastWrite(dir);
    /* 文件早于开表 = 开工后没写过，不能拿来算时长（会出负数） */
    const lb = rawLb && s.start && rawLb.m.getTime() >= s.start.getTime() && rawLb.m <= now ? rawLb : null;
    const idleMinutes = lb ? (now - lb.m) / 60000 : null;
    const lastTxt = lb ? ('最近保存 ' + hhmm(lb.m) + (idleMinutes > 5
      ? '，已 ' + idleMinutes.toFixed(1) + ' 分未保存（不代表停笔）' : '')) : '开表后未见文件保存';

    if (s.sealedAt) {
      console.log('  ' + pad(n, 12) + pad('—', 10) + '🔒 已封存   ' + lastTxt);
      continue;
    }

    /* 起点只有两种可信：watch 亲眼看到第一次落笔，或选手自己跑了 start.js。
       'infer' 是"监听启动前他就写过了，只能拿最后一次保存倒推"——
       那个时间是他**写完**的时刻，不是开始的时刻。拿它算时长全是编的，
       所以这里不给数字，只说"不知道"。 */
    if (s.by === 'infer') {
      guessed++;
      console.log('  ' + pad(n, 12) + pad('起点未知', 10) + lastTxt + '   （未监视过，不推算）');
      continue;
    }

    /* 不根据保存间隔推断停笔；开发、自测与思考都按真实开表时长计时。 */
    const used = (now.getTime() - s.start.getTime()) / 60000;
    const left = s.minutes - used;
    const tag = left <= 0 ? '⚠ 超时 ' + (-left).toFixed(1) + ' 分'
      : '计时中  剩 ' + left.toFixed(1) + ' 分';
    console.log('  ' + pad(n, 12) + pad(used.toFixed(1) + '分', 10) + tag + '   · ' + lastTxt);
  }

  console.log('');
  if (guessed) {
    console.log('  ' + WARN + guessed + ' 位的起点是倒推的（监听启动前就写过），不作数，只报"最后落笔"。');
    console.log('        要准确计时，只能在发卷前就起 watch。');
    console.log('');
  }
}

/* ============================ 盯表 · 定时存档 ============================ */

/* 为什么要有这个：
   一季下来最能说明问题的文件不是最终那版，是**版本历史**——
   "两小时里他改了 17 次，第 41 分钟之后就没动过".
   seal 只在到点存一次，中间全丢。watch 补的就是这一段。

   两种存档：
     · 定时（默认每 10 分钟看一眼，内容变了才存，不重复存）
     · 到点（等于时限那一刻，调 sealOne 封成只读副本 + sha256）

   快照放 <工作区>/.snapshots/，文件名带时刻和内容哈希：
     02-57-53-d7d066cf.js
   同名同哈希不会重复写，所以这个目录本身就是一份"改动时间线"。 */
function cmdWatch(args) {
  const only = args._.filter(x => !String(x).startsWith('-'));
  const names = only.length ? only : listWorkspaces();
  if (!names.length) return die('还没有参赛/ 目录。');

  const every = args.every && args.every !== true ? +args.every : 10;   // 分钟
  if (!(every > 0)) return die('--every 要给分钟数，例如 --every 10');

  const mins = args.minutes && args.minutes !== true ? +args.minutes : 60;
  const grace = args.grace && args.grace !== true ? +args.grace : 15;   // 分钟：一直不写也开表的兜底
  const watchStart = new Date();
  let nextSnapshotAt = watchStart.getTime() + every * 60000;

  const last = new Map();
  const sealedNow = new Set();
  const firstSha = new Map();   // 每个人启动时的初始内容，用来判断"有没有动过笔"

  const botPath = n => path.join(CONTEST, n, 'bots', 'submissions', n, 'bot.js');
  const snapDir = n => path.join(CONTEST, n, '.snapshots');

  function snap(n, why) {
    const f = botPath(n);
    if (!fs.existsSync(f)) return null;
    const buf = fs.readFileSync(f);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const short = sha.slice(0, 8);
    if (last.get(n) === sha && why !== 'force') return null;
    last.set(n, sha);

    const d = snapDir(n);
    fs.mkdirSync(d, { recursive: true });
    const now = new Date();
    const p = x => String(x).padStart(2, '0');
    const name = p(now.getHours()) + '-' + p(now.getMinutes()) + '-' + p(now.getSeconds()) +
      '-' + short + '.js';
    const dst = path.join(d, name);
    if (!fs.existsSync(dst)) fs.copyFileSync(f, dst);
    fs.appendFileSync(path.join(d, 'index.jsonl'),
      JSON.stringify({ at: now.toISOString(), sha: short, size: buf.length, why }) + '\n');
    return { at: now, sha: short, size: buf.length };
  }

  const hhmm = d => String(d.getHours()).padStart(2, '0') + ':' +
    String(d.getMinutes()).padStart(2, '0');

  const tick = () => {
    const now = new Date();
    const snapshotDue = now.getTime() >= nextSnapshotAt;
    const out = [];
    for (const n of names) {
      let s = clock.read(path.join(CONTEST, n));

      /* ---- 没开表的人：默认不管 ----
         以前这里会"看到第一次动笔就开表"。那个口径是错的：
         读规则、想思路、跑自测那几十分钟同样是比赛时间，凭什么不算？
         真正的起点只能是"你把任务发给他"的那一刻，由人按一下开表。
         所以默认不再自动开表；确实想要旧行为，加 --auto-start。 */
      if (!s && args['auto-start']) {
        const f0 = botPath(n);
        if (!fs.existsSync(f0)) continue;
        const buf = fs.readFileSync(f0, 'utf8');
        const sha0 = crypto.createHash('sha256').update(buf).digest('hex');

        /* 判"动没动笔"要**看内容**，不能看时间。
           第一次实跑就栽在这儿：出卷时所有文件的时间都是同一个，
           于是 6 份连一个字都没改的模板全被判成"早就动过笔"，还各自开了表。 */
        const isTpl = buf === templateBot(n);

        if (!firstSha.has(n)) firstSha.set(n, sha0);

        /* 启动前就已经写过（内容不是模板）→ 只能按文件 mtime 推断 */
        if (!s && !isTpl) {
          const mt = fs.statSync(f0).mtime;
          clock.write(path.join(CONTEST, n), {
            name: n, startedAt: mt.toISOString(), minutes: mins,
            sealedAt: null, sealFile: null, by: 'infer'
          });
          s = clock.read(path.join(CONTEST, n));
          out.push(n + ' 已写过（按最后保存 ' + hhmm(mt) + ' 推断起点）');
        }

        /* 启动之后第一次落笔 → 精确开表 */
        if (!s && sha0 !== firstSha.get(n)) {
          clock.write(path.join(CONTEST, n), {
            name: n, startedAt: new Date().toISOString(), minutes: mins,
            sealedAt: null, sealFile: null, by: 'watch'
          });
          s = clock.read(path.join(CONTEST, n));
          out.push(n + ' 落笔 → 开表');
        }

        /* 兜底：拿到卷很久还一个字没动，也算它开场了（在长考/读文档） */
        if (!s && isTpl && (now - watchStart) > grace * 60000) {
          clock.write(path.join(CONTEST, n), {
            name: n, startedAt: watchStart.toISOString(), minutes: mins,
            sealedAt: null, sealFile: null, by: 'watch-grace'
          });
          s = clock.read(path.join(CONTEST, n));
          out.push(n + ' 等了 ' + grace + ' 分钟仍未动笔，按启动时刻开表');
        }
        if (!s) continue;
      }

      /* 1. 定时快照 */
      const r = snapshotDue ? snap(n, 'every') : null;
      if (r) out.push(n + ' 存了 ' + r.sha);

      /* 2. 到点封存 */
      if (!s || s.sealedAt) continue;
      const st = clock.status(s, now);
      if (st.left <= 0 && !s.sealedAt && !sealedNow.has(n)) {
        const sr = sealOne(n, s, 'deadline');
        if (sr) {
          sealedNow.add(n);
          out.push(n + ' 到点封存 ' + sr.sha.slice(0, 8));
        }
      }
    }
    const hhmmss = [now.getHours(), now.getMinutes(), now.getSeconds()]
      .map(x => String(x).padStart(2, '0')).join(':');
    if (out.length) {
      for (const line of out) console.log('  ' + hhmmss + '  ' + line);
    } else {
      process.stdout.write('\r  ' + hhmmss + '  盯表中（每 ' + every + ' 分钟存一次）   ');
    }
    if (snapshotDue) nextSnapshotAt = now.getTime() + every * 60000;
    let next = nextSnapshotAt;
    for (const n of names) {
      const s = clock.read(path.join(CONTEST, n));
      if (s && !s.sealedAt) next = Math.min(next, s.start.getTime() + s.minutes * 60000);
    }
    setTimeout(tick, Math.max(80, Math.min(next - Date.now(), 2000)));
  };

  console.log('');

  const idleNames = names.filter(n => !clock.read(path.join(CONTEST, n)));
  if (idleNames.length && !args['auto-start']) {
    console.log('  ' + WARN + idleNames.length + ' 位还没开表：' + idleNames.join('、'));
    console.log('        他们现在不计时。发完任务后跑：contest.js start <名字> --minutes 60');
  }

  console.log('  盯表：每 ' + every + ' 分钟给每份 bot.js 存一次快照，到点尝试封存。失败会重试并记录实际接收时刻。Ctrl+C 结束。');
  console.log('');
  /* 启动先存一份，这样"开表那一刻的原始模板"也有据可查 */
  for (const n of names) snap(n, 'init');
  tick();
}

function cmdSeal(args) {
  const only = args._.filter(x => !String(x).startsWith('-'));
  if (args['recover-halftime']) {
    for (const name of only) {
      if (!listWorkspaces().includes(name)) return die('找不到工作区：' + name);
      const workspace = path.join(CONTEST, name);
      const sealed = readSealedWork(workspace);
      const session = sealed.session;
      if (sealed.error || !season.second(session) || session.sealReason !== 'deadline' ||
          !(sealed.lateByMs > DEADLINE_TOLERANCE_MS))
        return die('没有可核对的下半场漏收记录：' + name);
      const live = findBot(workspace, name);
      if (!live) return die('找不到作品：' + name);
      const meta = path.join(path.dirname(live), 'meta.json');
      const botSavedAt = fs.statSync(live).mtime;
      const metaSavedAt = fs.statSync(meta).mtime;
      const deadline = deadlineOf(session);
      if (botSavedAt.getTime() > deadline || metaSavedAt.getTime() > deadline ||
          sha256(live) !== session.sha256 || sha256(meta) !== session.metaSealed.sha256)
        return die('文件时间或指纹不符合补收条件：' + name);
      clock.write(workspace, { ...session, recoveredDeadline: {
        bot: session.sha256, meta: session.metaSealed.sha256,
        botSavedAt: botSavedAt.toISOString(), metaSavedAt: metaSavedAt.toISOString()
      } });
      console.log('  已登记漏收补收：' + name);
    }
    return;
  }
  if (args['missed-halftime-clock']) {
    if (only.length !== 1) return die('漏开表补收一次只接受一位选手。');
    const name = only[0];
    if (!listWorkspaces().includes(name)) return die('找不到该选手的工作区。');
    const workspace = path.join(CONTEST, name);

    const original = require('./halftime-start').originalFor(name);
    const current = clock.read(workspace);
    if (!original?.sealedAt || current?.sealedAt !== original.sealedAt || current.sha256 !== original.sha256)
      return die('当前收卷记录不是已归档的上半场记录。');
    if (!sealOne(name, { name, startedAt: null, minutes: season.plan.secondMinutes, phase:'second' }, 'missed-halftime-clock'))
      return die('补收失败，请检查 bot.js 和 meta.json。');
    console.log('已补收下半场作品：' + name);
    return;
  }
  const names = only.length ? only : listWorkspaces();

  const runPass = (quiet) => {
    const now = new Date();
    let done = 0, waiting = 0, failed = 0;
    for (const n of names) {
      const s = clock.read(path.join(CONTEST, n));
      /* 没有登记时限的人也要能封。以前这里直接 continue，结果是
         发卷时忘了起 watch 的那批人永远封不了——收卷能力形同虚设。
         --all 时给他造一个空壳 session（没有起点，只有封存记录）。 */
      if (!s && !args.all) continue;
      if (s && s.sealedAt && !args.force) continue;
      const st = s && s.start ? clock.status(s, now) : null;
      const due = st ? st.left <= 0 : false;
      if (!due && !args.all && !args.force) { waiting++; continue; }
      let r = null;
      try {
        r = sealOne(n, s || { name: n, startedAt: null, minutes: null },
          due ? 'deadline' : (s ? 'manual' : 'manual-nosession'));
      } catch (e) {
        console.log('  ' + pad(n, 12) + BAD + ' 封存失败：' + e.message);
      }
      if (r) {
        done++;
        if (!quiet) {
          console.log('  ' + pad(n, 12) + '🔒 已封存  bot ' + r.sha.slice(0, 12) +
            (r.meta ? ' + meta' : '（无 meta.json）') +
            '  ' + (due ? '（到点）' : '（手动）'));
        }
      } else {
        failed++;
        console.log('  ' + pad(n, 12) + BAD + ' 未完成封存，请检查 bot.js、meta.json 和文件占用' + (args.watch ? '（将重试）' : ''));
      }
    }
    return { done, waiting, failed };
  };

  console.log('');
  if (args.watch) {
    /* 精确调度并记录实际接收时刻；系统休眠或调度延迟无法恢复截止前版本，
       因此 run 会按记录的迟到毫秒数和公开容差判定。 */
    console.log('  盯表：按各自截止时刻尝试封存，记录实际接收时刻（容差 ' + DEADLINE_TOLERANCE_MS + 'ms）。Ctrl+C 结束。');
    console.log('');

    let timer = null;
    const arm = () => {
      clearTimeout(timer);
      const now = Date.now();
      let next = Infinity;
      for (const n of names) {
        const s = clock.read(path.join(CONTEST, n));
        if (s && !s.sealedAt) next = Math.min(next, s.start.getTime() + s.minutes * 60000);
      }
      const delay = Number.isFinite(next)
        ? Math.max(50, Math.min(next - now, 2000))
        : 2000;
      timer = setTimeout(tick, delay);
    };

    const tick = () => {
      const r = runPass(false);
      if (r.done) console.log('  ' + new Date().toLocaleTimeString('zh-CN') + ' 封存了 ' + r.done + ' 份');
      const rest = names.filter(n => {
        const s = clock.read(path.join(CONTEST, n));
        return s && !s.sealedAt;
      });
      if (!rest.length) { console.log('  全部封存完毕。'); process.exit(0); }
      process.stdout.write('\r  ' + new Date().toLocaleTimeString('zh-CN') +
        '  还有 ' + rest.length + ' 份未封存   ');
      arm();
    };

    tick();
    return;
  }

  const r = runPass(false);
  if (r.failed) process.exitCode = 1;
  if (!r.done) {
    console.log('  没有到点的。要立刻全封：--all；要看谁还没到点：contest.js clock');
  }
  console.log('');
}

function cmdRun(args) {
  if (!fs.existsSync(CONTEST)) {
    return die('还没有参赛/ 目录。先用 new 出卷：  node arena/tools/contest.js new 张三');
  }

  let players = fs.readdirSync(CONTEST, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort((a, b) => a.localeCompare(b, 'zh'));

  if (!players.length) return die('参赛/ 里一个工作区都没有。');

  const games = args.games && args.games !== true ? +args.games : 24;
  if (!Number.isInteger(games) || games <= 0 || games % 2) return die('--games 必须是正偶数，确保红黑各半');
  if (args.base && (!Number.isInteger(+args.base) || +args.base <= 0 || +args.base > 0x7fffffff))
    return die('--base 必须是 1 到 2147483647 的整数');
  if (args.jobs && (!Number.isInteger(+args.jobs) || +args.jobs <= 0)) return die('--jobs 必须是正整数');
  const seeds = Math.max(1, Math.round(games / 2));   // tourney 每颗种子打 2 局（先后手互换）
  const strict = !!args.strict;
  const halftime = path.join(ROOT, '归档', '赛季归档', require('../season').label, '上半场', '参赛');
  let firstHalfBase;
  if (fs.existsSync(halftime)) {
    const { originalFor } = require('./halftime-start');
    const finalists = players.filter(name => originalFor(name)?.sealedAt);
    if (finalists.length) {
      const notStarted = [];
      const notReady = [];
      for (const name of finalists) {
        const workspace = path.join(CONTEST, name);
        const session = clock.read(workspace);
        if (!season.second(session) ||
            (!session.start && session.sealReason !== 'missed-halftime-clock')) notStarted.push(name);
        else {
          const sealed = readSealedWork(workspace);
          if (sealed.error || (!sealed.recovered && sealed.lateByMs > DEADLINE_TOLERANCE_MS)) notReady.push(name);
        }
      }
      if (notStarted.length || notReady.length) {
        if (notStarted.length) console.log('  下半场未开表：' + notStarted.join('、'));
        if (notReady.length) console.log('  下半场尚无有效封存：' + notReady.join('、'));
        console.log('  本轮先打已有效封存的下半场作品，后续收齐可补赛。');
      }
      const pending = new Set([...notStarted, ...notReady]);
      players = finalists.filter(name => !pending.has(name));
      if (players.length < 2)
        return die('下半场有效封存仅 ' + players.length + ' 份，至少需要 2 份才能开打。');
      firstHalfBase = JSON.parse(fs.readFileSync(path.join(halftime, '.formal-seed.json'), 'utf8')).base;
    }
  }
  const formalSeedFile = path.join(CONTEST, '.formal-seed.json');
  let formalBase = args.base && args.base !== true ? +args.base : null;
  const overlapsFirstHalf = base => {
    const offset = base - firstHalfBase;
    return Number.isInteger(firstHalfBase) && offset % 7 === 0 &&
      offset >= -(seeds - 1) * 7 && offset <= (season.firstGames-1) * 7;
  };
  if (formalBase > 0 && overlapsFirstHalf(formalBase)) return die('决赛种子与上半场重合，请换一个 --base。');
  if (formalBase > 0) {
    fs.writeFileSync(formalSeedFile, JSON.stringify({ base: formalBase, createdAt: new Date().toISOString(), explicit: true }, null, 2) + '\n');
  }
  if (!(formalBase > 0)) {
    try {
      const saved = JSON.parse(fs.readFileSync(formalSeedFile, 'utf8'));
      if (Number.isInteger(saved.base) && saved.base > 0 && !overlapsFirstHalf(saved.base)) formalBase = saved.base;
    } catch (e) { /* generate below */ }
  }
  if (!(formalBase > 0)) {
    do { formalBase = crypto.randomInt(1, 0x7fffffff); } while (overlapsFirstHalf(formalBase));
    fs.writeFileSync(formalSeedFile, JSON.stringify({ base: formalBase, createdAt: new Date().toISOString() }, null, 2) + '\n');
  }

  console.log('');
  console.log('  收卷 · ' + players.length + ' 个工作区');
  console.log('  ' + '─'.repeat(66));

  const accepted = [];
  const dirty = [];

  for (const name of players) {
    if (/[|,\r\n]/.test(name) || name !== name.trim()) {
      console.log('  ' + pad(name, 12) + BAD + ' 身份名包含不支持的分隔符或首尾空白，不进正式赛');
      continue;
    }
    if (RESERVED_IDENTITIES.has(name.toLowerCase())) {
      console.log('  ' + pad(name, 12) + BAD + ' 身份名保留给基准机器人，不进正式赛');
      continue;
    }
    const wsDir = path.join(CONTEST, name);
    const v = verifyWorkspace(wsDir, name);
    const sealed = readSealedWork(wsDir);

    /* ---- 1. 先看代码有没有被动过 ---- */
    const problems = [];
    if (v.changed.length) problems.push('改了 ' + v.changed.length + ' 个文件');
    if (v.missing.length) problems.push('删了 ' + v.missing.length + ' 个文件');
    if (v.added.length) problems.push('多出 ' + v.added.length + ' 个文件');
    if (v.baselineMissing) problems.push('缺少出卷时的包清单，无法按原包核验');

    /* ---- 2. 正式赛只从已校验封存副本收卷 ---- */
    if (sealed.error) {
      console.log('  ' + pad(name, 12) + BAD + ' ' + sealed.error + '，不进正式赛');
      continue;
    }
    if (v.baselineMissing) {
      console.log('  ' + pad(name, 12) + BAD + ' 缺少出卷时的 package-manifest.json，不进正式赛');
      continue;
    }
    if (v.missing.includes(PACKAGE_MANIFEST)) {
      console.log('  ' + pad(name, 12) + BAD + ' package-manifest.json 被删除，不进正式赛');
      continue;
    }
    if (v.changed.includes(PACKAGE_MANIFEST)) {
      console.log('  ' + pad(name, 12) + BAD + ' package-manifest.json 被修改，不进正式赛');
      continue;
    }

    if (!sealed.recovered && sealed.lateByMs != null && sealed.lateByMs > DEADLINE_TOLERANCE_MS) {
      console.log('  ' + pad(name, 12) + BAD + ' 封存晚于截止容差 ' + Math.round(sealed.lateByMs) + 'ms，不进正式赛');
      continue;
    }
    if (sealed.recovered) console.log('  ' + pad(name, 12) + '漏收补收（已核对保存时间和指纹）');
    else if (sealed.lateByMs > 0) console.log('  ' + pad(name, 12) + '封存晚 ' + Math.round(sealed.lateByMs) + 'ms（公开容差内）');

    const w = {
      dir: path.join(wsDir, '.sealed'),
      bot: sealed.bot,
      meta: sealed.metaValue,
      dirName: name,
      sealed
    };
    if (fs.readFileSync(w.bot, 'utf8') === templateBot(name)) {
      console.log('  ' + pad(name, 12) + WARN + ' 没交（bot.js 还是出卷时的模板），不进比赛');
      continue;
    }

    if (problems.length) {
      /* 默认照收：判分链路用的是主办方的引擎和基准，他改自己那份影响不了名次，
         能影响的只有他自己的本地自测数字。所以这是"提示"，不是"拦截"。
         --strict 才拒收（当你不想让这类程序进榜时用）。 */
      dirty.push({ name, v, w, problems });
      if (strict) {
        console.log('  ' + pad(name, 12) + BAD + ' ' + problems.join('，') + '  （--strict，不收）');
        continue;
      }
      accepted.push({ name, w, tampered: true });
      console.log('  ' + pad(name, 12) + WARN + problems.join('，') + '  （使用封存副本）');
      continue;
    }

    accepted.push({ name, w });
    console.log('  ' + pad(name, 12) + OK + ' 封存有效  作品 ' + (w.meta.note ? '「' + w.meta.note + '」' : w.dirName));
  }

  /* ---- 3. 动过代码的，把具体文件列出来 ---- */
  if (dirty.length) {
    console.log('');
    console.log('  他的工作区被改过这些文件：');
    for (const d of dirty) {
      if (d.v.changed.length) d.v.changed.slice(0, 6).forEach(f => console.log('    ' + pad(d.name, 10) + f));
      if (d.v.changed.length > 6) console.log('    ' + pad(d.name, 10) + '……还有 ' + (d.v.changed.length - 6) + ' 个');
      if (d.v.missing.length) d.v.missing.slice(0, 4).forEach(f => console.log('    ' + pad(d.name, 10) + f + '（缺失）'));
      if (d.v.added.length) d.v.added.slice(0, 4).forEach(f => console.log('    ' + pad(d.name, 10) + f + '（多出来的）'));
    }
    console.log('');
    if (strict) {
      console.log('  说明：--strict 下这些人不收录。要放他们进来就重跑一次，去掉 --strict。');
    } else {
      console.log('  说明：正式赛仍只读取封存 bot.js + meta.json，引擎和基准使用主办方版本。');
      console.log('  出卷清单用于确认交付包未被替换；这些工作区会继续使用封存副本。');
    }
  }

  if (accepted.length < 2) {
    console.log('');
    return die('能上场的不满 2 个（现在 ' + accepted.length + ' 个），打不了循环赛。');
  }

  /* ---- 4. 落盘 + 冒烟 ---- */
  console.log('');
  console.log('  ' + '─'.repeat(66));
  console.log('  落盘 + 冒烟（对 greedy 一局，看会不会崩、有没有违规）');
  console.log('');

  const specs = [];
  for (const a of accepted) {
    a.sealed = true;

    let spec = null, note = '';
    let smokeOk = false;
    try {
      spec = require('../runner/spec').parseSpec(a.w.bot);
      /* 名字以**主办方给的工作区名**为准，不认作品自己声明的。
         否则 meta.json 里写 "name":"hunter" 就能在榜上冒名顶替；
         另起目录（mybot/）的情况也靠这一行把名字纠回来。 */
      if (spec) spec.name = a.name;
      const { playMatch } = require('../runner/match');
      const r = playMatch({
        red: spec, black: { kind: 'builtin', name: 'greedy' },
        seed: 1, interval: 600
      });
      const ownViolations = (r.violations || []).filter(v => v.bot === a.name);
      note = ownViolations.length ? (WARN + ' ' + ownViolations.length + ' 次本方违规') : (OK + ' 冒烟通过');
      smokeOk = ownViolations.length === 0 && r.bots && r.bots.r && r.bots.r.errors === 0 && r.bots.r.rejected === 0;
    } catch (e) {
      note = BAD + ' 跑不起来：' + String((e && e.message) || e).slice(0, 60);
    }

    if (spec && smokeOk) specs.push({ name: a.name, file: spec.file, meta: a.w.meta, source: fs.readFileSync(spec.file, 'utf8') });
    console.log('  ' + pad(a.name, 12) + note +
      (a.sealed ? '   🔒 封存副本' : '') +
      (a.tampered ? '   （工作区被改过）' : ''));
  }

  if (specs.length < 2) {
    console.log('');
    return die('能真正跑起来的不到 2 个。');
  }

  /* 收完卷顺手刷新观战页的外挂机器人（arena/bots/submissions-web.js），
     省得每次都要单独跑 webbots.js —— 忘了跑就会在页面上看到上一批选手。 */
  try { require('./webbots').main({ officialEntries: specs }); } catch (e) { console.log('  ⚠ 刷新界面机器人失败：' + (e && e.message)); }

  /* ---- 5. 开打 ---- */
  console.log('');
  console.log('  ' + '─'.repeat(66));
  console.log('  开始对局：' + specs.length + ' 人两两循环，每对 ' + games + ' 局（红黑各半）');
  console.log('  已打过的局会自动复用（见 arena/results/ledger.json），所以通常远快于');
  console.log('  全量重打的 ' + Math.round(specs.length * (specs.length - 1) / 2 * games * 0.7) + ' 秒。');
  if (args.adopt && args.adopt !== true) console.log('  收编旧结果：' + args.adopt);
  console.log('');

  /* 正式比赛走公开的 exam 档（每格 0.5~12 秒、并发 1~6）；本届种子由主办方保存。 */
  const jobs = args.jobs && args.jobs !== true
    ? +args.jobs
    : Math.max(1, require('os').cpus().length - 1);
  console.log('  考试档：每格 0.5~12 秒 / 并发 1~6 / 冷却 0.30~1.35 · ' + jobs + ' 路并发');
  console.log('  正式种子起点已由主办方保存（本届起点：' + formalBase + '）');
  console.log('');

  const r = spawnSync(process.execPath, [
    path.join(ARENA, 'runner', 'cli.js'), 'tourney',
    '--bots', specs.map(s => s.file).join(','),
    '--names', specs.map(s => s.name).join(','),
    '--seeds', String(seeds),
    '--base', String(formalBase),
    '--exam',
    '--scoring', 'king3-material1-draw0-loss-1',
    '--jobs', String(jobs),
    '--out', ...(args.replays ? ['--replays'] : [])
  ].concat(args.adopt && args.adopt !== true ? ['--adopt', path.resolve(String(args.adopt))] : []), { stdio: 'inherit' });

  process.exitCode = r.status == null ? 1 : r.status;
}

/* ============================== 入口 ============================== */
const argv = process.argv.slice(2);
const cmd = argv[0];
const args = parseArgs(argv.slice(1));

if (cmd === 'new') cmdNew(args);
else if (cmd === 'run') cmdRun(args);
else if (cmd === 'start') cmdStart(args);
else if (cmd === 'clock') cmdClock();
else if (cmd === 'seal') cmdSeal(args);
else if (cmd === 'watch') cmdWatch(args);
else if (cmd === 'list' || cmd === 'ls') cmdList();
else {
  console.log('');
  console.log('  办赛三条命令：');
  console.log('');
  console.log('    node arena/tools/contest.js new 张三 李四   出卷（一次可以出多份）');
  console.log('    node arena/tools/contest.js list            看有哪些卷、交没交');
  console.log('    node arena/tools/contest.js run             收卷 + 校验 + 对局 + 排名');
  console.log('');
  console.log('    run 的可选参数：--games 24（每对局数）  --strict（工作区被改过就不收）');
  console.log('');
  console.log('  计时与收卷（比赛日最常用的是双击 收卷.bat，等价于下面几条）：');
  console.log('');
  console.log('    node arena/tools/contest.js start 张三 --minutes 60    发完任务就开这一份的表');
  console.log('    node arena/tools/contest.js clock                     看谁在用、还剩多久');
  console.log('    node arena/tools/contest.js seal --watch              挂着，到点自动封');
  console.log('    node arena/tools/contest.js seal --all                立刻全封（补刀用）');
  console.log('');
}
