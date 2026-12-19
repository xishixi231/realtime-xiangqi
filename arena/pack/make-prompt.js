'use strict';
/* ============================================================================
   把 pack/message.md 渲染成「直接粘进对话框」的那份
   ----------------------------------------------------------------------------
   为什么要单独生成：主办方的流程是"发文件夹 + 同时在对话框贴一段话"，
   那段话必须是**打开就能全选复制**的，不能让他去工作区里翻 START.md。
   但正文只能有一份，否则改规则就会漂——所以这里只做渲染，不存内容。

   出卷时会自动调它（contest.js new），保证手上那份永远是最新的。
   也可以手动：node arena/pack/make-prompt.js
   ========================================================================== */
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const SRC = path.join(HERE, 'message.md');
const OUT = path.join(HERE, '..', '..', '开赛提示词.md');
const PLACEHOLDER = '<你的名字>';

function render(name) {
  const body = fs.readFileSync(SRC, 'utf8');
  return require('../season').describe(body).replace(/\{\{NAME\}\}/g, name || PLACEHOLDER);
}

function sync(quiet) {
  const want = render();
  let cur = null;
  try { cur = fs.readFileSync(OUT, 'utf8'); } catch (e) { /* 不存在就建 */ }
  if (cur === want) {
    if (!quiet) console.log('  开赛提示词.md 已是最新');
    return { changed: false };
  }
  fs.writeFileSync(OUT, want, 'utf8');
  if (!quiet) console.log('  开赛提示词.md 已按 message.md 重写（' + want.split('\n').length + ' 行）');
  return { changed: true };
}

module.exports = { render, sync, SRC, OUT };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--name');
  let name = i >= 0 ? argv[i + 1] : null;

  /* --ask：双击入口用。列出 参赛/ 里还没交的人，让你选一个，
     然后把填好名字的提示词直接送进剪贴板。 */
  if (argv.includes('--ask')) {
    const fsx = require('fs');
    const root = path.join(HERE, '..', '..', '参赛');
    const list = fsx.existsSync(root)
      ? fsx.readdirSync(root, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith('.'))
        .map(e => e.name).sort()
      : [];
    if (!list.length) {
      console.log('\n  参赛/ 里还没有人，先出卷。\n');
      process.exit(1);
    }
    console.log('\n  把提示词复制给谁？（填好名字，直接粘进对话框）\n');
    list.forEach((n, k) => console.log('    ' + (k + 1) + '  ' + n));
    console.log('');
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    rl.question('  编号或名字 > ', ans => {
      rl.close();
      const t = ans.trim();
      const idx = Number(t);
      const picked = Number.isInteger(idx) && idx >= 1 && idx <= list.length ? list[idx - 1] : t;
      if (!picked || (!list.includes(picked) && t !== '')) {
        if (!list.includes(picked)) { console.log('  没有这个人。'); process.exit(1); }
      }
      const text2 = render(picked);
      const { spawnSync: sp } = require('child_process');
      sp('clip', [], { input: Buffer.from(text2, 'utf16le') });
      console.log('\n  已复制「' + picked + '」的提示词到剪贴板（' + text2.split('\n').length + ' 行）');
      console.log('  现在可以：发文件夹 → Ctrl+V 粘贴 → 回来开表。\n');
    });
    return;
  }

  if (!name) {
    /* 不带参数 = 刷新通用版 */
    sync(false);
    return;
  }

  /* 带名字 = 渲染成这个选手的版本，并（可选）送进剪贴板 */
  const text = render(name);
  const clip = argv.includes('--clip') || argv.includes('--copy');

  if (!clip) {
    process.stdout.write(text);
    return;
  }

  const { spawnSync } = require('child_process');
  /* clip.exe 按控制台的代码页读 stdin，直接喂 UTF-8 会被当成 GBK 变成乱码。
     喂 UTF-16LE（无 BOM）它才认，实测回读一字不差。 */
  const r = spawnSync('clip', [], { input: Buffer.from(text, 'utf16le') });
  if (r.status === 0) {
    console.log('  已复制「' + name + '」的开赛提示词到剪贴板（' +
      text.split('\n').length + ' 行），直接 Ctrl+V 粘进对话框。');
    console.log('  里面 ' + (text.match(new RegExp(name, 'g')) || []).length +
      ' 处路径已经填好，不用再改。');
  } else {
    console.error('  写剪贴板失败，把下面的内容手动复制：');
    process.stdout.write(text);
  }
}
