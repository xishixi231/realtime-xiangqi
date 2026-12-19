'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const contest = path.join(root, '参赛');
const backup = path.join(root, '归档/赛季归档/', require('../season').label, '上半场/参赛');
const sessions = require('./session-store').create(contest, require('../runner/clock'));
const archived = require('./session-store').create(backup, require('../runner/clock'));

const extra = path.join(path.dirname(path.dirname(backup)), '上半场加测');
const added = require('./session-store').create(path.join(extra,'参赛'), require('../runner/clock'));
function originalFor(name) {
  const first = archived.read(path.join(backup,name));
  if (first) return first;
  const approved = path.join(extra,'入围.json');
  if (!fs.existsSync(approved) || !JSON.parse(fs.readFileSync(approved)).includes(name)) return null;
  return added.read(path.join(extra,'参赛',name));
}
function eligible(name) {
  const current = sessions.read(path.join(contest, name));
  const original = originalFor(name);
  return current?.sealedAt && original?.sealedAt &&
    current.sealedAt === original.sealedAt && current.sha256 === original.sha256 &&
    current.startedAt === original.startedAt && !require('../season').second(current);
}

module.exports = { eligible, originalFor };
async function main() {
  if (!fs.existsSync(backup)) throw new Error('请先运行中场备份.bat。');
  const names = fs.readdirSync(contest, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .filter(eligible)
    .sort((a, b) => a.localeCompare(b, 'zh'));
  if (!names.length) {
    console.log('没有待开表的选手。');
    return;
  }
  names.forEach((name, i) => console.log('  ' + (i + 1) + '. ' + name));
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  let answer;
  try {
    answer = (await input.question('输入选手编号（多个用空格隔开，回车取消） > ')).trim();
  } finally {
    input.close();
  }
  if (!answer) return;
  const numbers = [...new Set(answer.split(/\s+/))];
  if (numbers.some(n => !/^\d+$/.test(n) || !names[Number(n) - 1])) {
    throw new Error('编号无效，请重新打开选择。');
  }
  const selected = numbers.map(n => names[Number(n) - 1]);
  if (selected.some(name => !eligible(name))) {
    throw new Error('选手状态已变化，请重新打开选择。');
  }
  const result = spawnSync(process.execPath, [
    path.join(__dirname, 'contest.js'), 'start', ...new Set(selected), '--minutes', String(require('../season').plan.secondMinutes), '--second', '--force'
  ], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
