const fs = require('fs'),
  path = require('path'),
  assert = require('assert')
const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chess-'))
console.log(tmp)
require('child_process').execFileSync('python', [
  '-m',
  'zipfile',
  '-e',
  '办赛台-开源候选.zip',
  tmp,
])
process.chdir(tmp)
fs.writeFileSync(
  'desk/server.js',
  fs.readFileSync('desk/server.js', 'utf8').replaceAll('17386', '17489'),
)
const child = require('child_process').spawn(
  process.execPath,
  ['desk/server.js'],
  { stdio: 'inherit' },
)
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
const origin = 'http://127.0.0.1:17489'
async function api(op, data = {}) {
  const res = await fetch(origin + '/api', {
    method: 'POST',
    headers: { origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ season: 2, op, ...data }),
  })
  const b = await res.json()
  assert(res.ok, b.message)
  return b
}
async function go(op, data) {
  await api(op, data)
  let s
  do {
    await delay(175)
    s = await api('state')
  } while (s.job)
  console.log(
    op,
    s.season,
    s.players.length,
    s.report?.games,
    s.error ? s.log : s.log.slice(-110),
  )
  assert(!s.error)
  return s
}
async function test() {
  await delay(650)
  assert(child.exitCode === null)
  assert((await api('state')).season === 1)
  await go('next', { season: 1, confirm: '赛季1' })
  const plan = {
    split: true,
    minutes: 30,
    secondMinutes: 30,
    games: 2,
    finalGames: 4,
  }
  await go('plan', { plan })
  await go('rules', { value: 7, speed: 0.4 })
  await go('new', { names: '甲 乙' })
  for (const name of ['甲', '乙']) {
    assert((await api('prompt', { name })).text.includes(name))
    fs.copyFileSync(
      'arena/bots/example.js',
      '参赛/' + name + '/bots/submissions/' + name + '/bot.js',
    )
  }
  for (const op of ['start', 'second']) {
    for (const name of ['甲', '乙']) {
      await go(op, { name })
      await go('seal', { name })
    }
    const s = await go('run')
    assert.equal(s.report.games, op === 'start' ? 2 : 4)
    if (op === 'start') {
      assert(s.half && s.players.every((p) => p.ready && p.receipt.count === 2))
      assert(
        (await api('secondPrompt', { name: '甲' })).text.includes('30 分钟'),
      )
      const dir = '参赛/乙/results/S2中场/'
      const issued=JSON.parse(fs.readFileSync(dir+'正式赛果.json'))
      assert.equal(issued.detail.length,2)
      for(const g of issued.detail){
        const replay=JSON.parse(fs.readFileSync(dir+g.replay))
        assert(replay.seed===g.seed && replay.result.winner===g.winner)
        assert(require(path.resolve('arena/replay/player.js')).verify(replay).ok)
      }
      fs.renameSync(dir+'中场报告.md',dir+'已移走.md')
      assert(!(await api('state')).players.find(p=>p.name==='乙').receipt)
      await go('resend', { name: '乙' })
    }
  }
  await go('new', { names: '新甲 新乙' })
  for (const [index, name] of ['新甲', '新乙'].entries()) {
    fs.copyFileSync(
      'arena/bots/example.js',
      '参赛/' + name + '/bots/submissions/' + name + '/bot.js',
    )
    await go('start', { name })
    await go('seal', { name })
    const extra = await go('supplement')
    assert(extra.players.find((p) => p.name === name).ready)
    assert.equal(extra.report.games, index ? 12 : 4)
    await go('second', { name })
    await go('seal', { name })
    const final = await go('run')
    assert.equal(final.report.games, index ? 24 : 12)
  }
  await go('save')
  await go('next', {
    confirm: '赛季2',
    plan: { ...plan, split: false, minutes: 17 },
  })
  await go('new', { season: 3, names: '测试甲 测试乙' })
  for (const name of ['测试甲', '测试乙']) {
    const text = (await api('prompt', { name })).text
    assert(text.includes('17 分钟') && !text.includes('下半场'))
    fs.copyFileSync(
      'arena/bots/example.js',
      '参赛/' + name + '/bots/submissions/' + name + '/bot.js',
    )
    const t = await go('start', { season: 3, name })
    assert.equal(t.players.find((p) => p.name === name).minutes, 17)
    await go('seal', { season: 3, name })
  }
  const single = await go('run', { season: 3 })
  assert(!single.half && single.report.games === 2)
  await go('next', { season: 3, confirm: '赛季3' })
  require('child_process').execFileSync(process.execPath, [
    'arena/tools/contest.js',
    'new',
    '丙',
  ])
  fs.copyFileSync('arena/bots/example.js', '参赛/丙/bots/submissions/丙/bot.js')
  require('child_process').execFileSync(process.execPath, [
    'arena/tools/contest.js',
    'start',
    '丙',
    '--minutes',
    '0.04',
  ])
  await delay(4000)
  const p = (await api('state')).players[0]
  assert(p.sealed && !p.late)
  console.log('自动封存通过')
}
child.on('exit', (c, s) => console.log('exit', c, s))
test()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(async () => {
    await delay(500)
    child.kill()
  })
