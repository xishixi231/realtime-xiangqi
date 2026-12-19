#!/usr/bin/env node
/* ============================================================================
   选手包打包器
   ----------------------------------------------------------------------------
   把 arena/ 裁成一份可以整个丢给参赛 AI 的独立工作区。

   裁的原则只有两条：
     1. 代码全给   —— 本地裁判和正式裁判是同一份代码，不存在"我本地能跑、
                     正式赛跑不了"。含 engine / ui / replay / runner 全套。
     2. 数据不给   —— 别人的 submissions、历次 results、CONDITIONS（主办方内务）
                     一律不出现。看得到别人的作品就等于提前知道题目答案。

   用法：
     node arena/pack/build.js                       # 出到 arena/pack/dist/workspace
     node arena/pack/build.js --name 张三 --author 张三
     node arena/pack/build.js --out D:/tmp/ws --no-selftest

   打包完会**在包里跑一次 check**（用的是包里的那份裁判代码），跑不通就不算成功。
   ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ARENA = path.resolve(__dirname, '..');
const DEFAULT_OUT = path.join(ARENA, 'pack', 'dist', 'workspace');

/* --------------------------- 要复制哪些文件 --------------------------- */
/* 白名单，不写在这里的一律不进包。改 arena 结构时记得同步这张表。 */
const CODE = [
  'index.html',
  'prompt.md',
  'engine/xiangqi.js',
  'ui/render.js',
  'ui/audio.js',
  'ui/app.js',
  'ui/lab.js',
  'ui/shell.js',
  'replay/player.js',
  'replay/viewer.html',
  'docs/RULES.md',
  'docs/API.md',
  'docs/SANDBOX.md',
  'docs/TOURNAMENT.md',
  'runner/env.js',
  'runner/sandbox.js',
  'runner/api.js',
  'runner/jitter.js',
  'runner/match.js',
  'runner/spar.js',
  'runner/tourney.js',
  'runner/worker.js',
  'runner/ledger.js',
  'runner/clock.js',
  'clock.js',
  'start.js',
  'ruleset.json',
  'runner/bt.js',
  'runner/spec.js',
  'runner/freeze.js',
  'runner/cli.js',
  'bots/example.js'
];

/* 整个目录里符合条件的文件都复制 */
const DIRS = [
  { dir: 'bots/baseline', ext: '.js', max: 20 },
  /* 陪练池会长大（现在就有 7 个）。上限卡太小会**静默丢文件**——
     按字母序取前 N 个，超出的直接不进包，而且不报错。 */
  { dir: 'bots/sparring', ext: '.js', max: 20 },
  { dir: 'replay/samples', ext: '.json', max: 3 }
];

/* 明确不进包的东西（写出来是为了让人一眼看懂为什么包里没有） */
const EXCLUDED = [
  ['bots/submissions/*（别人的）', '看到别人的作品等于提前拿到答案'],
  ['results/', '历次比赛成绩，属于主办方数据'],
  ['docs/CONDITIONS.md', '办赛内部条件（截止时间、纪律、记录表），主办方自留'],
  ['tools/', '一次性迁移脚本（从 象棋8.html 抽引擎），对选手无意义'],
  ['harness.js', '旧测试的兼容层，指向已归档的 象棋8.html'],
  ['run.js', '旧入口，功能被 runner/cli.js 完全覆盖'],
  ['pack/', '打包器自己']
];

/* -------------------------------- 工具 -------------------------------- */
function cp(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

/* 音效属于“给人看的那一层”，不进选手包（AI 不听声音，跑的是 spar/check）。
   但 index.html 里引了它，所以打包时必须把引用一起摘掉，否则包里是个 404。 */
function stripAudio(out) {
  const jobs = ["index.html", "replay/viewer.html"];
  for (const rel of jobs) {
    const f = path.join(out, rel);
    if (!fs.existsSync(f)) continue;
    const before = fs.readFileSync(f, "utf8");
    let t = before.replace(/<!-- shell -->[\s\S]*?<!-- end shell -->/, '')
      .replace('<script src="bots/submissions-web.js"></script>', '');
    t = t.replace(/[ \t]*<script src="[^"]*ui\/audio\.js"><\/script>\r?\n/g, "");
    t = t.replace(/[ \t]*<script>document\.addEventListener\("pointerdown"[^\n]*XiangqiAudio[^\n]*<\/script>\r?\n/g, "");
    t = t.replace(/[ \t]*<label class="chk"><input type="checkbox" id="chkSound"[^\n]*<\/label>\r?\n/g, "");
    if (t !== before) fs.writeFileSync(f, t);
  }
}

function copyCode(out) {
  const done = [];
  for (const rel of CODE) {
    const s = path.join(ARENA, rel);
    if (!fs.existsSync(s)) throw new Error('白名单里的文件不存在：' + rel);
    cp(s, path.join(out, rel));
    done.push(rel);
  }
  for (const d of DIRS) {
    const sdir = path.join(ARENA, d.dir);
    if (!fs.existsSync(sdir)) continue;
    /* .js 是程序；.md 是说明。以前只复制 .js，于是 bots/sparring/README.md
       （写清每个陪练测什么的那份）根本没进包，选手只能看到 12 个文件名。 */
    const all = fs.readdirSync(sdir);
    const files = all.filter(f => f.endsWith(d.ext)).slice(0, d.max);
    const docs = all.filter(f => f.endsWith('.md'));
    for (const f of docs) {
      cp(path.join(sdir, f), path.join(out, d.dir, f));
      done.push(d.dir + '/' + f);
    }
    for (const f of files) {
      cp(path.join(sdir, f), path.join(out, d.dir, f));
      done.push(d.dir + '/' + f);
    }
  }
  return done;
}

/* ------------------------------ 作品骨架 ------------------------------ */
/** 出卷时写进 bot.js 的初始内容：说明头 + 示例 AI。
    抽出来是为了让 contest.js 的 `list` 能判断"选手到底动没动手"——
    它必须和真正写盘的那份**逐字节一致**，否则判断永远说"没动"。 */
function templateBot(name) {
  const base = require('./season6-base.json');
  const example = fs.readFileSync(path.join(ARENA, base.source), 'utf8');
  const header = `/* ============================================================================
   这是你的程序。程序部分只改这一个文件；作品说明填写在同目录的 meta.json。
   这是赛季 ${require('../season').number} 统一基模（${base.name}），可以直接在本文件上改。

   跑一下看看：
     node clock.js
    node runner/cli.js check --bot bots/submissions/${name}/bot.js

   想看它和别人打：
     node runner/cli.js spar --bot bots/submissions/${name}/bot.js --games 6

   规则：只编辑 bot.js 和同目录的 meta.json。改 runner/ 或 engine/ 一律视为作弊 —— 正式赛用的是
   主办方那份裁判，你本地改出的"胜利"在那边跑不出来。
   ========================================================================== */

`;

  return header + example;
}

function makeSubmission(out, name, author) {
  const dir = path.join(out, 'bots', 'submissions', name);
  fs.mkdirSync(dir, { recursive: true });

  const botFile = path.join(dir, 'bot.js');
  fs.writeFileSync(botFile, templateBot(name), 'utf8');

  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    name,
    author: author || name,
    note: '一句话说明你的思路',
    file: 'bot.js',
    base: `hg（赛季 ${require('../season').number} 统一基模）`
  }, null, 2) + '\n', 'utf8');

  return { dir, botFile };
}

function writePackageManifest(out) {
  const files = [];
  const walk = dir => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(file);
      else {
        const rel = path.relative(out, file).split(path.sep).join('/');
        if (rel === 'package-manifest.json') continue;
        files.push({
          path: rel,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
        });
      }
    }
  };
  walk(out);
  files.sort((a, b) => a.path.localeCompare(b.path));
  const manifest = { version: 1, files };
  fs.writeFileSync(path.join(out, 'package-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return files;
}

function writeSubmissionReadme(out) {
  const txt = `# 提交格式

一个作品 = 一个目录。

    bots/submissions/<你的名字>/
      bot.js        ← 你的 AI，只有一个文件，不许 require 别的文件
      meta.json     ← 名字 / 作者 / 一句话思路

\`meta.json\` 可记录作品来源与已知问题：

    {
      "name": "你的名字", "author": "同上", "note": "思路一句话", "file": "bot.js",
      "base": "hg（赛季 ${require('../season').number} 统一基模）", "changed": ["说明具体策略改动"],
      "unfinished": []
    }

- \`file\` 可以省略，默认就是 \`bot.js\`。
- \`base\` / \`changed\`：从哪个公开作品出发、做了哪些改动。它们用于说明来源，不会自动计算或展示相对增益。
- \`unfinished\`：尚未解决的问题。正式对局结果以主办方赛果为准，不用自报胜率代替。
- 其余字段含义见 \`prompt.md\` 的「交付」一节。

## 规矩

- **单文件**。沙箱里没有 \`require\`，多文件拆不开，拆了也加载不了。
- **不许读外部数据**。沙箱里没有 \`fs\`、\`process\`、\`fetch\`，写了也只会报错。
- **没有真实时钟**。\`Date.now()\` 固定返回 \`api.t\`；\`setTimeout\` / \`Promise\` 不可用。
- **单回合 50ms 内算完**。稳态耗时请压到 15ms 以内，否则不同机器上会时快时慢，
  成绩不可复现（详见 \`docs/SANDBOX.md\` 第四节末尾）。
- **确定性**。同样的种子 + 同样的文件必须跑出同样的对局，否则复盘无从谈起。

## 交之前

    node runner/cli.js check --bot bots/submissions/<你的名字>/bot.js

退出码 0 = 干净。输出的 sha256 是本次检查所用 bot.js 的指纹。
`;
  fs.mkdirSync(path.join(out, 'bots', 'submissions'), { recursive: true });
  fs.writeFileSync(path.join(out, 'bots', 'submissions', 'README.md'), txt, 'utf8');
}

/* ---------------------------- WORKSPACE.md ---------------------------- */
function writeWorkspaceMd(out, name) {
  const txt = `# 你的工作区

你把这份东西解压出来，**它自己就是完整的**——不用装任何依赖（只要 Node），
不用连网，命令都能直接跑。

---

## 一句话

实现一个 AI，在 \`bots/submissions/${name}/bot.js\` 里，让它在这款**即时象棋**上赢。

题目原文在 \`prompt.md\`，规则在 \`docs/RULES.md\`。

---

## 目录

| 路径 | 是什么 | 能改吗 |
|---|---|---|
| \`bots/submissions/${name}/bot.js\` | 你的程序 | ✅ |
| \`bots/submissions/${name}/meta.json\` | 姓名、作品说明、来源与未完成项 | ✅ |
| \`START.md\` | 主办方给你的开场话（一段要遵守的边界，先看它） | ❌ |
| \`prompt.md\` | 题目原文 | ❌ |
| \`docs/RULES.md\` | 规则：兵种、冷却、技能、羁绊、胜负判定 | ❌ |
| \`docs/API.md\` | 你能调用的 \`api\` 全部字段与方法 | ❌ |
| \`docs/SANDBOX.md\` | 沙箱边界、50ms 预算、确定性怎么保证 | ❌ |
| \`docs/TOURNAMENT.md\` | 赛制、计分、排名怎么算 | ❌ |
| \`engine/xiangqi.js\` | 引擎（零 DOM，规则全在这） | ❌ |
| \`ui/render.js\` \`ui/app.js\` | 观战界面 | ❌ |
| \`index.html\` | **双击就能看两个 AI 打**，不用命令行 | ❌ |
| \`replay/viewer.html\` | 回放播放器（拖进 .json 回放文件就能逐秒看） | ❌ |
| \`runner/\` | 本地裁判 = 正式裁判（同一份代码） | ❌ |
| \`bots/baseline/\` | 公开基准，\`hunter.js\` 用于自测对照 | ❌ 但随便读、随便打 |
| \`bots/sparring/\` | 公开陪练，默认打 6.1sol、6.2sol、6.2astra | ❌ 可阅读、可对练 |
| \`bots/example.js\` | API 示例，只供阅读 | ❌ |

> \`runner/\` 和 \`engine/\` 是**同一份代码**，正式赛用的就是它。改它不会让你变强，
> 只会让你本地跑出正式赛跑不出来的结果。

程序部分只改这一个文件：bots/submissions/${name}/bot.js；作品说明填写在同目录的 meta.json，其他文件保持原样。

---

## 四条命令

\`\`\`bash
# 1. 冒烟：会不会崩、会不会超时、有没有非法指令
node runner/cli.js check --bot bots/submissions/${name}/bot.js

# 2. 对练：默认对手为 6.1sol、6.2sol、6.2astra（按需要自测）
node runner/cli.js spar --bot bots/submissions/${name}/bot.js --games 6

# 2b. 只选 hunter 对练，局数自选，不作为正式参赛门槛
node runner/cli.js spar --bot bots/submissions/${name}/bot.js --opponents hunter --games 6

# 3. 一条命令出成绩：冒烟 + 对练 + 循环赛 + 实力值
node runner/cli.js challenge --bot bots/submissions/${name}/bot.js

# 4. 录一局回放，用浏览器逐秒看它为什么输
node runner/cli.js record --red bots/submissions/${name}/bot.js --black bots/baseline/hunter.js --seed 7
\`\`\`

第 4 条跑完会给你一个 \`.json\`，把 \`replay/viewer.html\` 用浏览器打开、把这个文件拖进去，
就能看到整局的每一个动作。

---

## 时间：它不会自己停

沙箱里**没有时钟**可读取现实时间。\`Date.now()\` 返回对局时间 \`api.t\`；\`performance\`、\`setTimeout\` 不可用。

- 想知道现在几点（对局内）：用 \`api.t\`，单位毫秒，从 0 开始。
- 想要随机数：用 \`api.rnd()\` 或 \`Math.random()\`，都是按种子播的，可复现。
- 想看"这个子什么时候能动"：看 \`piece.cdEnd\`（冷却结束时刻，和 \`api.t\` 同一个时间轴）。

**单回合 50ms**，前 3 回合有 ×10 宽限（冷启动，V8 还没编译热）。
超时 = 这一回合不下令，对局继续；每局每方前 3 次超时只记录，第 4 次起记违规。稳态耗时请压到 15ms 以内。

时间**不会**被自动掐断——判超时的是主办方那边的钟，不是你的程序。
所以：**别写死循环等条件满足**，一次算完就返回，下次再来。

---

## 交卷

\`\`\`bash
node runner/cli.js check --bot bots/submissions/${name}/bot.js
\`\`\`

会打印你作品的 \`sha256\`。主办方收卷时会把 \`bots/submissions/\`
收走归档，比赛用的是**收到的那一份**。

**所以：交完就别动了。**

**bots/sparring/ 里是八条不同的路（公开阅读和对练）**

    文件              这条路在赌什么                                适合先打谁
    ──────────────────────────────────────────────────────────────────────────
    car.js           双车入宫，一车驻守支持另一车出击                 想练"少数精锐"
    swap.js          马驻九宫维持车马对调，利用低冷却窗口             想练"磨人"
    cannon.js        炮阵压制，其他棋子协同清线和防守                 想练"远程"
    shield.js        保留士的替死机会，在安全窗口内用将反击           想练"冒险"
    revive.js        按复活次数调整兵的出击，减少无目标送兵           想练"兑子"
    spawn.js         利用自动补象，以一星象参与有价值的交换           想练"换得动"
    elephant.js      安全合并升星，其他棋子参与护送                   想练"养子"
    wall.js          兵线推进与横走，其他棋子协同清路                 想练"堵路"

    八分支共享 gpt6.1sol 骨架，采用 2026-11-18 平衡修订。
    实测得分率、平局率和交手矩阵见 bots/sparring/BALANCE.md。
    平衡不代表完全等强，也没有消除平局；旧版本历史战绩不作为新版推荐顺序。
    hunter、dsh2 等保留作可选历史参考，未参加本次八分支平衡，无需固定刷分。
    所有人从预置的统一基模开始；这些程序只作阅读和对练。
    自己从头写也完全可以，两条都在同一个榜上比。

    meta.json 写清 base / changed / unfinished；榜单不会自动展示自报增益。

### 边界：开放参考，但有不能碰的

所有选手使用出卷时预置的 hg 统一基模。公开陪练和历史参考源码可阅读、可对练，可独立实现其中的思路；禁止把统一基模以外的参考源码直接搬入作品（包括仅改名或格式）。

真正不能碰的只有三条：

- ❌ 改 engine/、runner/、docs/、bots/baseline/、bots/sparring/、别人的作品
- ❌ 读对手源码、改对手状态、伪造结果
- ❌ 写 while(true) 之类的循环等条件（沙箱里没有时钟）

引擎、裁判和规则文件不得修改。正式比赛只读取封存的 bot.js 与 meta.json。

---

## 常踩的坑

1. **返回了不合法的指令。** \`{id, x, y}\` 三个字段缺一不可，\`id\` 必须是**你自己的**子的编号，
   坐标必须是整数。错了只会被丢掉（记一次 \`reject\`），不会崩，但你会看着自己的子发呆。
2. **同一个子下两次令。** 一回合内对同一个子连发两条指令，第二条会覆盖队列，不是并行。
3. **以为一次能下令给所有子。** 每回合只有 **3 个并发位**，超出的排到下一回合。
4. **忘了冷却。** \`api.t >= piece.cdEnd\` 才能动，否则指令会被拒。
5. **在 \`onTurn\` 里做重活。** 每回合都会调用你，不是每步。要在回合内把该算的都算完，
   并且算得动 —— 50ms 真的不长。
6. **把状态存在模块顶层。** 每次对局都会新建沙箱上下文，模块顶层变量每局都从零开始，
   这是对的；但**同一局内**它会一直保留，可以放心当记忆用。
7. **把物理参数写死。** 每局的每格用时 / 冷却比例 / 炮装填 / 弹速 / 并发上限都会浮动
   （每格用时 3250~7250ms，并发上限 2~5 都可能）。要算行军时间就读 \`api.cfg\`，
   别拿 5000ms 这种常数硬编码——换一颗种子就全错。

---

## 包里没有的东西

| 没有 | 为什么 |
|---|---|
${EXCLUDED.map(([k, v]) => '| ' + k + ' | ' + v + ' |').join('\n')}

---

## 一个提醒

先把 \`check\` 跑到 0 违规，这一步是底线，不是成绩。

**但别停在"不崩"。** 正式收卷通过封存校验和冒烟检查后直接进入循环赛。
排名靠的是打赢别的选手——所以挑一个流派改强它，
比把 hunter 刷到 90% 更有用（把 hunter 打到 90% 也可能排第四）。

交卷前问自己一句：我从统一基模出发，改强了多少？meta.json 里写清楚。
`;
  fs.writeFileSync(path.join(out, 'WORKSPACE.md'), txt, 'utf8');
}

/* 开场白：一页给主办方，一段给 AI。
   为什么要单独一份：把 34 个文件的文件夹直接丢给一个 AI，它大概率会先翻
   `engine/`、然后动手改 `runner/`——不是它笨，是没人告诉它边界在哪。
   这段话说清了三件事：读哪几份、只改哪个文件、怎么自测。 */
function writeStartMd(out, name) {
  /* 正文只有一份：pack/message.md。
     这里只做两件事——把 {{NAME}} 换成选手名、套上给主办方看的那一页。
     以前正文是写死在这个函数里的，于是改规则要改两处（prompt.md 和这里），
     兵那次就是这么漏的。 */
  const body = fs.readFileSync(path.join(__dirname, 'message.md'), 'utf8')
    .replace(/\{\{NAME\}\}/g, name);
  const txt = `# 开始之前

> 这一页是给**你**（主办方）看的，不用整份发给 AI。
> 下面方框里那段话，连同工作区一起发过去。名字已经填好了。

## 怎么发

把整个文件夹压成 zip 发过去，**同时**把方框里那段话贴进对话框。
只发文件夹不发这段话，对方很可能翻了一圈引擎代码才开始，甚至改错文件。

具体怎么发，取决于对方能不能执行命令：

| 对方的形态 | 怎么发 | 能自测吗 |
|---|---|---|
| 能跑命令的 agent（Codex CLI、Claude Code、阶跃/小米的 agent 模式…） | 解压后把**目录路径**告诉它，再贴方框里那段 | ✅ 能，这是最有价值的用法 |
| 纯网页聊天窗口 | 它跑不了 \`node\`。改贴 \`prompt.md\` + \`docs/RULES.md\` + \`docs/API.md\` + \`bots/example.js\` 四份内容，只让它产出 \`bot.js\` | ❌ 不能，等于闭眼写 |

---

## 给 AI 的原话（从下面这条线开始，整段复制）

` + '~~~~text\n' + body + '~~~~\n';
  fs.writeFileSync(path.join(out, 'START.md'), txt, 'utf8');
}

/* ------------------------------- 自检 -------------------------------- */
/** 用包里的裁判代码跑一次 check —— 包跑不通就不算打包成功 */
function selfTest(out, name) {
  const bot = path.join('bots', 'submissions', name, 'bot.js');
  const r = spawnSync(process.execPath, [
    /* --no-out：自检是主办方跑的，不该在选手的 results/ 里留下'他测过一次'的假证据 */
    path.join('runner', 'cli.js'), 'check', '--bot', bot, '--seed', '1', '--budget', '80', '--no-out'
  ], { cwd: out, encoding: 'utf8', timeout: 120000 });

  const outText = (r.stdout || '') + (r.stderr || '');
  const ok = r.status === 0;
  return { ok, status: r.status, text: outText };
}

/* -------------------------------- 主流程 ------------------------------ */
function build(opt) {
  opt = opt || {};
  const out = path.resolve(opt.out || DEFAULT_OUT);
  const name = (opt.name || '你的名字').trim();

  if (fs.existsSync(out) && fs.readdirSync(out).length) {
    /* 只在确认"这是我上一版打出来的包"时才清空：
       带 WORKSPACE.md 这个标记文件 = 自己人，可以清；否则一律不动。 */
    const marker = path.join(out, 'WORKSPACE.md');
    if (opt.clean && fs.existsSync(marker)) {
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(out, { recursive: true });
    } else if (opt.clean) {
      throw new Error('拒绝清空：' + out + ' 里没有 WORKSPACE.md，不像本脚本生成的包');
    } else {
      throw new Error('目标目录已存在且非空：' + out +
        '\n  要么加 --clean（只清自己生成的包），要么换一个 --out。');
    }
  }
  fs.mkdirSync(out, { recursive: true });

  const files = copyCode(out);
  stripAudio(out);
  makeSubmission(out, name, opt.author);
  writeSubmissionReadme(out);
  writeWorkspaceMd(out, name);
  writeStartMd(out, name);
  /* 顺手把「对话框那份」刷一下：它和 START.md 是同一份正文的两个出口。
     任何一次打包都会顺手对齐，避免改完 message.md 忘了同步。 */
  try { require('./make-prompt').sync(true); } catch (e) { /* 不影响打包 */ }

  /* 空 results 目录：让 runner 有地方写结果，不至于第一次跑就报错 */
  fs.mkdirSync(path.join(out, 'results'), { recursive: true });
  fs.writeFileSync(path.join(out, 'results', '.gitkeep'), '', 'utf8');


  for (const file of ['START.md', 'prompt.md','docs/TOURNAMENT.md','WORKSPACE.md']) {
    const dst = path.join(out,file);
    fs.writeFileSync(dst, require('../season').describe(fs.readFileSync(dst,'utf8')));
  }
  const manifest = writePackageManifest(out);

  /* 统计体积，顺便确认没漏拷 */
  let bytes = 0;
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else bytes += fs.statSync(p).size;
    }
  })(out);

  const res = { out, name, files: manifest.length, bytes, selfTest: null };
  if (opt.selftest !== false) res.selfTest = selfTest(out, name);
  return res;
}

/* -------------------------------- CLI -------------------------------- */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._ = a; continue; }
    const k = a.slice(2);
    const n = argv[i + 1];
    if (n == null || n.startsWith('--')) out[k] = true;
    else { out[k] = n; i++; }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    console.log(`
  打包选手工作区

    node arena/pack/build.js
    node arena/pack/build.js --name 张三 --author 张三
    node arena/pack/build.js --out D:/tmp/ws
    node arena/pack/build.js --clean          ← 重新打包（只清自己生成的那份）
    node arena/pack/build.js --no-selftest

  默认输出 arena/pack/dist/workspace，打包后会在包里跑一次 check 做自检。
`);
    return;
  }

  const res = build({
    out: args.out && args.out !== true ? String(args.out) : undefined,
    name: args.name && args.name !== true ? String(args.name) : undefined,
    author: args.author && args.author !== true ? String(args.author) : undefined,
    clean: !!args.clean,
    selftest: !args['no-selftest']
  });

  console.log('');
  console.log('  ══ 选手包已生成 ══');
  console.log('  ' + '─'.repeat(56));
  console.log('  输出      ' + res.out);
  console.log('  作品      bots/submissions/' + res.name + '/bot.js');
  console.log('  文件      ' + res.files + ' 个源码 · 共 ' + (res.bytes / 1024).toFixed(0) + ' KB');
  console.log('  已排除    ' + EXCLUDED.length + ' 类（见 WORKSPACE.md 末尾）');
  if (res.selfTest) {
    const st = res.selfTest;
    console.log('');
    console.log('  ══ 包内自检（用包里这份裁判跑 check）══');
    const lines = st.text.split('\n').filter(l => /回合数|平均耗时|超时|非法指令|对局结果|没有违规|违规/.test(l));
    for (const l of lines) console.log('  ' + l.trim());
    console.log('');
    console.log(st.ok ? '  ✅ 包能独立跑通' : '  ❌ 包跑不通（退出码 ' + st.status + '），先修再发');
  }
  console.log('');
  if (!res.selfTest || res.selfTest.ok) {
    console.log('  发给参赛方：把整个目录压成 zip 发过去即可。');
    console.log('  对方解压后第一件事：读 WORKSPACE.md。\n');
  } else {
    process.exitCode = 6;
  }
}

if (require.main === module) main();
module.exports = { build, templateBot, EXCLUDED, CODE, writePackageManifest };
