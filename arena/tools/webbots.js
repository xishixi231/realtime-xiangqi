#!/usr/bin/env node
/* 办赛服务按需生成。直接运行则写出可供 file:// 使用的本机副本。
   选手源码只在选择时实例化，绝不能将此文件放入发卷包或公开发布包。 */
'use strict';
const fs = require('fs');
const path = require('path');
const arena = path.resolve(__dirname, '..');
const root = path.dirname(arena);
const archive = path.join(root, '归档', '赛季归档');
const output = path.join(arena, 'bots', 'submissions-web.js');

function dirs(dir) {
  return !fs.existsSync(dir) ? [] : fs.readdirSync(dir, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .map(d => d.name).sort((a, b) => a.localeCompare(b, 'zh', { numeric: true }));
}

function collect(opt = {}) {
  const entries = [];
  const current = fs.existsSync(path.join(arena, 'season.js')) ? require('../season').number : 1;
  const group = n => '赛季' + n;
  const add = (stage, name, src, id = stage + '/' + name) => {
    if (['__proto__','constructor','random','greedy','heuristic','hunter'].includes(id)) id = stage + '/' + name;
    entries.push({ stage, name, id, src });
  };
  function scan(dir, stage, sealed, active = false) {
    for (const name of dirs(dir)) {
      const file = path.join(dir, name, sealed ? '.sealed' : '', 'bot.js');
      if (fs.existsSync(file)) add(stage, name, fs.readFileSync(file, 'utf8'), active ? name : undefined);
      else if (active && opt.live) {
        const live = path.join(dir, name, 'bots', 'submissions', name, 'bot.js');
        if (fs.existsSync(live)) add('在写稿', name, fs.readFileSync(live, 'utf8'));
      }
    }
  }
  const active = group(current) + ' · 当前封存';
  if (opt.officialEntries) {
    for (const { name, source } of opt.officialEntries) add(active, name, source, name);
  } else if (opt.officialNames) {
    for (const name of opt.officialNames)
      add(active, name, fs.readFileSync(path.join(arena, 'bots', 'submissions', name, 'bot.js'), 'utf8'), name);
  } else scan(path.join(root, '参赛'), active, true, true);

  for (const season of dirs(archive).filter(n => /^赛季\d+$/.test(n)).reverse()) {
    const base = path.join(archive, season);
    const frozen = path.join(base, 'frozen');
    scan(fs.existsSync(path.join(frozen, 'bots')) ? path.join(frozen, 'bots') : frozen, season, false);
    for (const stage of ['完赛', '上半场', '上半场加测'])
      scan(path.join(base, stage, '参赛'), season + ' · ' + stage, true);
  }
  // 公开历史仅供调试。与主办方的本地赛季、发卷目录和正式名单隔离。
  const history = path.join(root, 'history');
  for (const season of dirs(history).filter(n => /^S[0-9]+$/.test(n)).reverse()) {
    scan(path.join(history, season, 'bots'), '公开赛季 ' + season, false);
  }
  const spar = path.join(arena, 'bots', 'sparring');
  if (fs.existsSync(spar)) for (const file of fs.readdirSync(spar)) {
    if (!file.endsWith('.js')) continue;
    const name = path.basename(file, '.js');
    add('陪练', name, fs.readFileSync(path.join(spar, file), 'utf8'), name + '（陪练）');
  }
  return entries;
}

function bundle(entries) {
  const index = entries.map(({ id, stage, name }) => ({ id, stage, name }));
  const body = entries.map(({ id, src }) => JSON.stringify(id) + ': ' + JSON.stringify(src));
  return '/* 本机观战副本，由 arena/tools/webbots.js 生成 */\n' +
    'globalThis.XQ_ROSTER = ' + JSON.stringify(index) + ';\n' +
    'globalThis.XQ_SOURCES = {\n' + body.join(',\n') + '\n};\n';
}
function main(opt = {}) {
  const entries = collect(opt);
  fs.writeFileSync(output, bundle(entries));
  console.log('已更新本机观战名单，共 ' + entries.length + ' 份作品（含陪练）');
}
if (require.main === module) main({ live: process.argv.includes('--live') });
module.exports = { main, collect, bundle };
