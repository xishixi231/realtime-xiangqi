'use strict'
// 只向本人工作区写入公开排名、本人对局和经过核对的回放。
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto')
const season = require('../season')
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))
const base = () => path.resolve(__dirname, '../../归档/赛季归档', season.label)
const folder = (name) =>
  path.resolve(
    __dirname,
    '../../参赛',
    name,
    'results',
    'S' + season.number + '中场',
  )
const list = (d) => (fs.existsSync(d) ? fs.readdirSync(d) : [])
function result(extra) {
  const root = path.join(base(), extra ? '上半场加测/arena/results' : '上半场')
  const id = list(root)
    .filter(
      (n) =>
        n.endsWith('-tourney') &&
        fs.existsSync(path.join(root, n, 'result.json')),
    )
    .sort()
    .pop()
  return id && path.join(root, id)
}
function receipt(name) {
  const d = folder(name)
  try {
    const files = list(d)
    if (!files.includes('中场报告.md') || !files.includes('正式赛果.json'))
      return null
    const marker = path.join(d, '分发记录.json')
    if (!fs.existsSync(marker)) {
      const count = files.filter((n) => n.endsWith('负局复盘.json')).length
      return count ? { count, legacy: true } : null
    }
    const info = read(marker)
    const count = list(path.join(d, info.replays)).filter((n) =>
      n.endsWith('.json'),
    ).length
    return count && count === info.count
      ? { count, id: info.id, total: info.total }
      : null
  } catch {
    return null
  }
}
function prompt(name) {
  const p = season.plan
  return (
    name +
    '，上半场结束。现在进入下半场，限时 ' +
    p.secondMinutes +
    ' 分钟。请先运行 node clock.js 确认下半场已开表，再阅读 results/S' +
    season.number +
    '中场/中场报告.md、正式赛果.json 和本人回放。以 .sealed/bot.js 为起点，若工作副本不同，先将封存版本复制回 bots/submissions/' +
    name +
    '/bot.js，切勿修改 .sealed。只修改自己的 bot.js 和同目录 meta.json。分析失分原因，按原规则自测和优化，截止前保存。决赛使用新种子，每对 ' +
    p.finalGames +
    ' 局，以决赛总积分排名。'
  )
}
function write(file, body) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp'
  fs.writeFileSync(tmp, body, { flag: 'wx' })
  fs.renameSync(tmp, file)
}
function deliver(extra, names) {
  const dir = result(extra)
  if (!dir) throw Error('未找到已备份的上半场赛果')
  const id = path.basename(dir),
    r = read(path.join(dir, 'result.json'))
  const repo = extra
    ? path.join(base(), '上半场加测')
    : path.resolve(__dirname, '../..')
  const workspace = extra
    ? path.join(repo, '参赛')
    : path.join(base(), '上半场/参赛')
  const { verify } = require('../replay/player')
  const checked = new Map()
  function getGame(g) {
    const red = g.aSide === 'r' ? g.a : g.b,
      black = g.aSide === 'r' ? g.b : g.a
    const key = require('../runner/ledger').key(red, black, g.seed, 'exam')
    const hash = crypto.createHash('sha256').update(key).digest('hex')
    if (checked.has(hash)) return checked.get(hash)
    const src = path.join(repo, 'arena/results/.replays', hash + '.json')
    const match = (v) =>
      v.red.name === red &&
      v.black.name === black &&
      v.seed === g.seed &&
      v.result.winner === g.winner &&
      v.result.reason === g.reason &&
      v.result.t === g.t &&
      v.result.material.r === g.material.r &&
      v.result.material.b === g.material.b &&
      verify(v).ok
    let v
    if (fs.existsSync(src)) {
      try {
        const saved = read(src)
        if (match(saved)) v = saved
      } catch {}
    }
    if (!v) {
      const spec = (n) => ({
        ...require('../runner/spec').parseSpec(
          path.join(workspace, n, '.sealed/bot.js'),
        ),
        name: n,
      })
      const replay = require('../runner/match').playMatch({
        red: spec(red),
        black: spec(black),
        seed: g.seed,
        jitterProfile: 'exam',
        record: true,
      }).replay
      if (!match(replay)) throw Error('复录与正式赛果不符')
      v = replay
      fs.mkdirSync(path.dirname(src), { recursive: true })
      write(src, JSON.stringify(v))
    }
    checked.set(hash, src)
    return src
  }
  let failed = false
  for (const name of names) {
    try {
      if (
        !r.players.includes(name) ||
        !r.players.every(
          (n) => path.basename(n) === n && !['.', '..'].includes(n),
        )
      )
        throw Error('名单不匹配')
      const d = folder(name),
        games = r.detail.filter((g) => g.a === name || g.b === name)
      if (
        !games.length ||
        games.length !== (r.players.length - 1) * r.seeds.length * 2
      )
        throw Error('交手明细不完整')
      const rows = [
        '# ' + season.label + ' · ' + name + ' 的上半场报告',
        '',
        id + ' · 共 ' + r.games + ' 局。下半场单独计分。',
        '',
        '|排名|选手|胜|和|负|积分|',
        '|---|---|---|---|---|---|',
        ...r.standings.map((x) =>
          ['', x.rank, x.name, x.wins, x.draws, x.losses, x.points, ''].join(
            '|',
          ),
        ),
        '',
        '## 个人交手',
        '',
        '|对手|胜|和|负|得分|',
        '|---|---|---|---|---|',
      ]
      const score = (g) => g.score[g.a === name ? 'a' : 'b']
      for (const opponent of r.players.filter((n) => n !== name)) {
        const group = games.filter((g) => g.a === opponent || g.b === opponent)
        const w = group.filter((g) => score(g) === 1),
          l = group.filter((g) => score(g) === 0)
        rows.push(
          [
            '',
            opponent,
            w.length,
            group.length - w.length - l.length,
            l.length,
            w.reduce((s, g) => s + (g.reason === 'king' ? 3 : 1), 0) - l.length,
            '',
          ].join('|'),
        )
      }
      for (const item of [path.dirname(d), d]) {
        if (!fs.existsSync(item)) fs.mkdirSync(item)
        if (fs.lstatSync(item).isSymbolicLink())
          throw Error('分发目录不能为链接')
      }
      const tmp = fs.mkdtempSync(path.join(d, '.准备-'))
      const replays = '回放-' + id + '-' + crypto.randomUUID().slice(0, 8)
      const detail = []
      for (const [i, g] of games.entries()) {
        const file =
          String(i + 1).padStart(4, '0') +
          '-' +
          (score(g) === 1 ? '胜' : score(g) === 0 ? '负' : '和') +
          '.json'
        fs.copyFileSync(getGame(g), path.join(tmp, file))
        detail.push({ ...g, replay: replays + '/' + file })
      }
      fs.renameSync(tmp, path.join(d, replays))
      rows.push(
        '',
        '正式赛果.json 含本人 ' +
          games.length +
          ' 局明细。replay 字段对应 ' +
          replays +
          ' 内的文件，可拖到 replay/viewer.html 复盘。',
      )
      write(
        path.join(d, '正式赛果.json'),
        JSON.stringify({ id, standings: r.standings, detail }),
      )
      write(path.join(d, '中场报告.md'), rows.join('\n'))
      write(
        path.join(d, '分发记录.json'),
        JSON.stringify({
          id,
          count: detail.length,
          total: games.length,
          replays,
        }),
      )
      console.log(
        name + ' 已分发：榜单、交手明细、' + detail.length + ' 份回放',
      )
    } catch (e) {
      failed = true
      console.error(name + ' 分发失败：' + e.message)
    }
  }
  if (failed) process.exitCode = 1
}
module.exports = { receipt, prompt, folder, result }
if (require.main === module)
  deliver(process.argv[2] === 'extra', process.argv.slice(3))
