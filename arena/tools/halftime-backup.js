'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const clock = require('./session-store').create(
  path.resolve(__dirname, '../../参赛'), require('../runner/clock')
);
const root = path.resolve(__dirname, '../..');
const contest = path.join(root, '参赛');
const results = path.join(root, 'arena/results');
const season = path.join(root, '归档/赛季归档/', require('../season').label);
const destination = path.join(season, '上半场');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function copyDirectory(source, target) {
  fs.mkdirSync(target);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copyDirectory(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
    else throw new Error('无法备份此文件类型：' + from);
  }
}

function backup() {
  if (fs.existsSync(destination)) {
    console.log('上半场备份已存在：' + destination);
    return;
  }

  const workspaces = fs.readdirSync(contest, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name);
  const sealed = new Map();
  for (const name of workspaces) {
    const workspace = path.join(contest, name);
    const session = clock.read(workspace);
    if (!session) continue;
    const sealedAt = Date.parse(session.sealedAt);
    if (!Number.isFinite(sealedAt) || require('../season').second(session)) {
      throw new Error(name + ' 尚未完成上半场封存，或已开下半场。');
    }
    for (const [file, hash] of [['bot.js', session.sha256], ['meta.json', session.metaSealed?.sha256]]) {
      const source = path.join(workspace, '.sealed', file);
      if (!fs.existsSync(source) || sha256(source) !== hash) {
        throw new Error(name + ' 的封存文件校验失败：' + file);
      }
    }
    sealed.set(name, sealedAt);
  }
  if (sealed.size < 2) throw new Error('请先收卷并打完上半场循环赛。');

  const { base } = readJson(path.join(contest, '.formal-seed.json'));
  const latestSeal = Math.max(...sealed.values());
  const candidates = fs.readdirSync(results)
    .filter(name => /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-tourney$/.test(name))
    .sort().reverse();
  const picked = candidates.find(name => {
    const file = path.join(results, name, 'result.json');
    if (!fs.existsSync(file) || fs.statSync(file).mtimeMs < latestSeal) return false;
    const report = readJson(file);
    return report.scoring === 'king3-material1-draw0-loss-1' &&
      report.seeds?.length * 2 === require('../season').firstGames &&
      report.seeds.every((seed, index) => seed === base + 7 * index) &&
      report.players?.length === sealed.size &&
      new Set(report.players).size === sealed.size &&
      report.players.every(player => sealed.has(player)) &&
      report.detail?.length === sealed.size * (sealed.size - 1) * report.seeds.length;
  });
  if (!picked) throw new Error('找不到与当前封存名单及种子匹配的上半场赛果。请检查开赛结果及赛季局数设置。');

  fs.mkdirSync(season, { recursive: true });
  const staging = fs.mkdtempSync(path.join(season, '.上半场-'));
  try {
    copyDirectory(contest, path.join(staging, '参赛'));
    copyDirectory(path.join(results, picked), path.join(staging, picked));
    fs.renameSync(staging, destination);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  console.log('已备份 ' + sealed.size + ' 位选手和赛果 ' + picked);
  console.log(destination);
}

try {
  backup();
} catch (error) {
  console.error('中场备份失败：' + error.message);
  process.exitCode = 1;
}
