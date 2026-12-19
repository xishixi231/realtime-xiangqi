/* ============================================================================
   时钟 —— 选手唯一能主动查的"还剩多少时间"
   ----------------------------------------------------------------------------
   为什么要有这个东西：
     主办方发一条"还剩 20 分钟"的消息，AI 正在改代码，看完就丢进上下文角落。
     它不是不看，是**没有理由主动看**：那句话不改变它下一步做什么。

     但一条可执行的命令不一样。跑一次很便宜，输出直接决定"继续改"还是"定版"。
     参考的办赛项目用的是一个 clock.py：选手随时能跑，输出已用分钟。
     这里做同一件事。

   它不做的事：**不阻止任何人超时**。真正的边界在 seals --due / --watch：
   到点把 bot.js 钉成只读副本，之后一律按副本算。时钟只负责让人知道自己站在哪。
   ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');

const SESSION = '.session.json';

/* ------------------------------- 会话文件 ------------------------------- */

/** 从 dir 往上找 .session.json（选手可能在子目录里执行） */
function find(dir) {
  let d = path.resolve(dir || process.cwd());
  for (let i = 0; i < 4; i++) {
    const f = path.join(d, SESSION);
    if (fs.existsSync(f)) return f;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}

function read(dir) {
  const f = find(dir);
  if (!f) return null;
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const start = j.startedAt == null ? null : new Date(j.startedAt);
    if ((!start && !j.sealedAt) || (start && isNaN(start.getTime()))) return null;
    return Object.assign({}, j, { file: f, start, end: start ? new Date(start.getTime() + j.minutes * 60000) : null });
  } catch (e) {
    return null;
  }
}

function write(dir, obj) {
  const f = path.join(path.resolve(dir), SESSION);
  fs.writeFileSync(f, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  return f;
}

/* -------------------------------- 呈现 --------------------------------- */

function fmtClock(d) {
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function bar(frac, width) {
  const w = width || 28;
  const f = Math.max(0, Math.min(1, frac));
  const n = Math.round(f * w);
  return '█'.repeat(n) + '░'.repeat(w - n);
}

/** @returns {{used:number,left:number,frac:number,state:'ok'|'tight'|'last'|'over'}} */
function status(s, now) {
  const t = (now || new Date()).getTime();
  const used = (t - s.start.getTime()) / 60000;
  const left = s.minutes - used;
  const frac = left / s.minutes;
  const state = left <= 0 ? 'over' : frac <= 0.10 ? 'last' : frac <= 0.30 ? 'tight' : 'ok';
  return { used, left, frac, state };
}

/** 找这份工作区里最新的 **任一交付文件**（bot.js 或 meta.json）。
    选手最后十几分钟往往在填 meta，只看 bot.js 会把他的用时少算一大截——
    "已停笔 剩 23 分"其实人还在写。 */
function lastWrite(dir) {
  let best = null;
  const walk = d => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (e.name !== 'bot.js' && e.name !== 'meta.json') continue;
      const m = fs.statSync(p).mtime;
      if (!best || m > best.m) best = { file: p, m, name: e.name };
    }
  };
  walk(path.join(dir, 'bots', 'submissions'));
  return best;
}

/** 找这份工作区里最新的 bot.js —— 它的修改时间就是最后一次交卷 */
function lastBotFile(dir) {
  let best = null;
  const walk = d => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (e.name !== 'bot.js') continue;
      const m = fs.statSync(p).mtime;
      if (!best || m > best.m) best = { file: p, m };
    }
  };
  walk(path.join(dir, 'bots', 'submissions'));
  return best;
}

function render(s, now) {
  if (!s.start) return '  ' + (s.name || '本场') + ' · 未登记时限 · 已封存于 ' + fmtClock(new Date(s.sealedAt));
  const st = status(s, now);
  const L = [];
  const line = (txt) => L.push('  ' + txt);

  const guessed = s.by === 'infer';
  line(`${s.name || '本场'} · 时限 ${s.minutes} 分钟 · ` + (guessed ? '起点未知（未监视）' : `开始 ${fmtClock(s.start)}`));
  line('');
  line(`  ${bar(st.frac)}  剩 ${st.left > 0 ? st.left.toFixed(1) : '0'} 分钟`);
  /* 起点是倒推出来的（监听启动前就写过）→ 不报时长，只报落笔时刻。
     拿最后一次保存当起点算出来的数字是编的，宁可说不知道。 */
  line(guessed ? '  已用 ——（起点未知，本场没有从开头监视）'
               : `  已用 ${st.used.toFixed(1)} 分钟`);

  /* 交卷时刻：看文件本身，不看看板。提前交的人时钟不该继续走。 */
  const lb = lastWrite(path.dirname(s.file));
  if (lb) {
    const done = (lb.m.getTime() - s.start.getTime()) / 60000;
    line('');
    line(guessed
      ? `  最后改动 ${lb.name}  ${fmtClock(lb.m)}`
      : `  最后改动 ${lb.name}  ${fmtClock(lb.m)}（开工后 ${done.toFixed(1)} 分钟）`);
  }

  if (st.state === 'over') {
    line('');
    line(`  ⚠ 已超时 ${(-st.left).toFixed(1)} 分钟。主办方随时会封存，`);
    line(`    封存之后你本地再改也不算数（只认副本）。`);
  } else if (st.state === 'last') {
    line('');
    line(`  ⚠ 只剩 ${st.left.toFixed(0)} 分钟。现在该做的事只有一件：跑一次 check，定版。`);
  } else if (st.state === 'tight') {
    line('');
    line(`  · 剩 ${st.left.toFixed(0)} 分钟。别再开新方向，把手上这个改完、测完。`);
  }
  if (s.sealedAt) {
    line('');
    line(`  已封存于 ${fmtClock(new Date(s.sealedAt))}（${s.sealFile || '副本'}）。之后改的不算。`);
  }
  return L.join('\n');
}

function main(argv) {
  const dir = argv && argv[0] && !argv[0].startsWith('-') ? argv[0] : process.cwd();
  const s = read(dir);
  if (!s) {
    console.log('');
    console.log('  没有找到开赛记录（.session.json）。');
    console.log('  这份工作区没有登记过时限 —— 要么主办方还没开赛，');
    console.log('  要么这是个自由练习的副本。');
    console.log('');
    return 0;
  }
  console.log('');
  console.log(render(s));
  console.log('');
  return 0;
}

module.exports = { SESSION, find, read, write, status, render, main, lastBotFile, lastWrite };

if (require.main === module) main(process.argv.slice(2));
