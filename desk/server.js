'use strict'
const fs = require('node:fs'),
  path = require('node:path')
const { spawn } = require('node:child_process')
const http = require('node:http')
process.chdir(path.resolve(__dirname, '..'))
const season = () => require('../arena/season')
const read = (p) => fs.readFileSync(p, 'utf8')
const exists = fs.existsSync
const dirs = (p) =>
  exists(p)
    ? fs
        .readdirSync(p, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
    : []
const sessions = require('../arena/tools/session-store').create(
  '参赛',
  require('../arena/runner/clock'),
)
const archive = () => '归档/赛季归档/' + season().label
const mid = require('../arena/tools/intermission')
const half = () => exists(archive() + '/上半场/参赛')
const valid = (n) =>
  typeof n === 'string' &&
  /^[\p{L}\p{N}][\p{L}\p{N}_.@-]{0,47}$/u.test(n) &&
  !n.endsWith('.') &&
  !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)
function check(ok, msg = '操作条件已变化，请刷新后重试') {
  if (!ok) throw Error(msg)
}
function roster() {
  const active = half()
  const eligible = active
    ? require('../arena/tools/halftime-start').eligible
    : () => false
  return dirs('参赛').map((name) => {
    const s = sessions.read('参赛/' + name)
    return {
      name,
      end: s?.end,
      sealed: !!s?.sealedAt,
      second: season().second(s),
      minutes: s?.minutes,
      receipt:
        active && (eligible(name) || season().second(s))
          ? mid.receipt(name)
          : null,
      ready: !!eligible(name),
      waiting:
        active && !!s?.sealedAt && !season().second(s) && !eligible(name),
      extra: active && !exists(archive() + '/上半场/参赛/' + name),
      late: s?.lateByMs > 2000 && !s.recoveredDeadline,
      valid: valid(name),
    }
  })
}
let cached,
  report,
  job = '',
  log = '',
  error = false
let extraCache
function extraStandings() {
  const dir = extraResult()
  if (!dir) return null
  if (extraCache?.dir !== dir) {
    const { standings, games, reused } = JSON.parse(read(dir + '/result.json'))
    extraCache = { dir, standings, games, reused }
  }
  return extraCache
}
function latest() {
  const id = dirs('arena/results')
    .filter((n) => n.endsWith('-tourney'))
    .sort()
    .pop()
  if (!id) return null
  if (cached !== id) {
    const { standings, games, seeds } = JSON.parse(
      read('arena/results/' + id + '/result.json'),
    )
    report = { id, standings, games, pairs: seeds.length * 2 }
    cached = id
  }
  return report
}
function append(data) {
  log = (log + data).slice(-30000)
}
function run(file, args = [], cwd = process.cwd()) {
  return new Promise((resolve, reject) => {
    const p = spawn(
      process.execPath,
      ['arena/tools/' + file + '.js', ...args],
      { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    for (const stream of [p.stdout, p.stderr])
      stream.setEncoding('utf8').on('data', append)
    p.on('error', reject)
    p.on('close', (code) =>
      code ? reject(Error('操作未完成，请查看记录')) : resolve(),
    )
  })
}
const contest = (...args) => run('contest', args)
let pendingAction = false
let sealing = false
const watcher = setInterval(async () => {
  if (sealing) return
  try {
    if (!dirs('参赛').length) return
    const due = dirs('参赛')
      .map((name) => {
        const s = sessions.read('参赛/' + name)
        return { name, valid: valid(name), end: s?.end, sealed: s?.sealedAt }
      })
      .filter((p) => p.valid && !p.sealed && p.end && p.end <= new Date())
    if (!due.length) return
    sealing = true
    await contest('seal', ...due.map((p) => p.name))
  } catch (e) {
    error = true
    append(e.message)
  } finally {
    sealing = false
  }
}, 350)
function open(p) {
  check(exists(p), '目录尚未生成')
  spawn('explorer.exe', [path.resolve(p)], {
    stdio: 'ignore',
    windowsHide: true,
  }).unref()
}
function copyTree(src, dst) {
  const st = fs.lstatSync(src)
  check(!st.isSymbolicLink(), '备份遇到链接，已停止')
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true })
    for (const n of fs.readdirSync(src))
      copyTree(path.join(src, n), path.join(dst, n))
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
  }
}
const extraRoot = () => archive() + '/上半场加测'
function extraResult() {
  const dir = extraRoot() + '/arena/results'
  const id = dirs(dir)
    .filter(
      (n) => n.endsWith('-tourney') && exists(dir + '/' + n + '/result.json'),
    )
    .sort()
    .pop()
  return id ? dir + '/' + id : null
}
async function supplement(players, strict) {
  const root = extraRoot(),
    first = archive() + '/上半场/参赛'
  const newcomers = players.filter((p) => p.waiting && p.valid && !p.late)
  check(half() && newcomers.length, '没有待补赛的有效上半场封存')
  // 独立裁判目录隔离中场副本、种子、账本、赛果和观战名单。
  const ws = root + '/参赛'
  const original = dirs(first)
  const games = season().firstGames
  check(games > 0 && games % 2 === 0, '中场局数无效')
  for (const n of original)
    check(
      JSON.parse(read(first + '/' + n + '/ruleset.json')).version ===
        rules().version,
      '中场与当前规则不一致',
    )
  if (!exists(ws)) {
    fs.mkdirSync(root, { recursive: true })
    const staging = fs.mkdtempSync(root + '/.起始名单-')
    copyTree(first, staging)
    fs.renameSync(staging, ws)
  }
  for (const f of [
    'tools',
    'engine',
    'runner',
    'pack/build.js',
    'pack/make-prompt.js',
    'pack/bases',
    'pack/season6-base.json',
    'bots/baseline',
    'bots/sparring',
    'ruleset.json',
    'season.js',
  ]) {
    copyTree('arena/' + f, root + '/arena/' + f)
  }
  fs.writeFileSync(
    root + '/arena/season.json',
    JSON.stringify({ number: season().number, plan: season().plan }),
  )
  const ledger = root + '/arena/results/ledger.json'
  if (!exists(ledger) && exists('arena/results/ledger.json'))
    copyTree('arena/results/ledger.json', ledger)
  for (const { name } of newcomers) {
    const s = sessions.read('参赛/' + name)
    check(s?.sealedAt && !season().second(s), '加测需要有效的上半场计时记录')
    copyTree('参赛/' + name, ws + '/' + name)
    copyTree(s.file, ws + '/.sessions/' + path.basename(s.file))
    copyTree(
      '参赛/.manifests/' + name + '.json',
      ws + '/.manifests/' + name + '.json',
    )
  }
  const previous = extraResult()
  await run(
    'contest',
    [
      'run',
      '--replays',
      '--games',
      String(games),
      ...(strict ? ['--strict'] : []),
    ],
    root,
  )
  const result = extraResult()
  check(result && result !== previous, '没有生成新赛果')
  const report = JSON.parse(read(result + '/result.json'))
  const file = root + '/入围.json'
  const before = exists(file) ? JSON.parse(read(file)) : []
  check(
    [...original, ...before].every((n) => report.players.includes(n)),
    '补赛缺少原有选手，请检查记录',
  )
  const accepted = report.players.filter((n) => !original.includes(n))
  fs.writeFileSync(file + '.tmp', JSON.stringify(accepted))
  fs.renameSync(file + '.tmp', file)
  append('上半场加测完成，赛果见比赛页。\n')
  job='distribute'
  await sendReports(
    true,
    roster()
      .filter((p) => p.ready && p.extra)
      .map((p) => p.name),
  )
  const failed = newcomers.filter((p) => !accepted.includes(p.name))
  check(
    !failed.length,
    '以下选手未通过裁判检查：' + failed.map((p) => p.name).join('、'),
  )
}

async function sendReports(extra, names) {
  if (!names.length) return
  append('正在核对并分发中场资料，共 ' + names.length + ' 人。请稍候。\n')
  await run('intermission', [extra ? 'extra' : 'first', ...names])
}
async function finishFirst() {
  job='distribute'
  await run('halftime-backup')
  await sendReports(
    false,
    roster()
      .filter((p) => p.ready)
      .map((p) => p.name),
  )
}
function snapshot(next, plan) {
  const base = archive()
  fs.mkdirSync(base, { recursive: true })
  const target = next
    ? base + '/完赛'
    : base + '/备份-' + new Date().toISOString().replace(/[:.]/g, '-')
  check(!exists(target), '同名归档已存在，未覆盖')
  if (next)
    check(
      !exists('归档/赛季归档/赛季' + (season().number + 1)),
      '下一季已有归档，请核对编号',
    )
  const tmp = fs.mkdtempSync(base + '/.保存中-')
  fs.writeFileSync(
    tmp + '/赛制.json',
    JSON.stringify({ number: season().number, plan: season().plan }, null, 2),
  )
  const moved = []
  try {
    for (const p of [
      'arena/ruleset.json',
      'arena/engine',
      'arena/runner',
      'arena/pack/message.md',
      'arena/pack/bases',
      'arena/docs',
      'arena/prompt.md',
    ]) {
      copyTree(p, tmp + '/' + p)
    }
    for (const p of [
      '参赛',
      'arena/results',
      'arena/bots/submissions',
      'arena/bots/submissions-web.js',
      '发卷包',
    ]) {
      if (!exists(p)) continue
      fs.mkdirSync(path.dirname(tmp + '/' + p), { recursive: true })
      if (next) {
        fs.renameSync(p, tmp + '/' + p)
        moved.push(p)
      } else copyTree(p, tmp + '/' + p)
    }
    fs.renameSync(tmp, target)
  } catch (e) {
    for (const p of moved.reverse()) fs.renameSync(tmp + '/' + p, p)
    throw e
  }
  append('保存到 ' + target + '\n')
  if (next) {
    const number = season().number + 1
    try {
      fs.writeFileSync(
        'arena/season.json.tmp',
        JSON.stringify({ number, plan }),
      )
      fs.renameSync('arena/season.json.tmp', 'arena/season.json')
    } catch (e) {
      for (const p of moved.reverse()) fs.renameSync(target + '/' + p, p)
      throw e
    }
    for (const p of ['参赛', 'arena/results', 'arena/bots/submissions'])
      fs.mkdirSync(p, { recursive: true })
    delete require.cache[require.resolve('../arena/tools/halftime-start')]
    cached = null
    require('../arena/pack/make-prompt').sync(true)
    try {
      require('../arena/tools/webbots').main({ live: false })
    } catch (e) {
      append('离线名单未更新，请运行 node arena/tools/webbots.js。' + e.message)
    }
    append('已进入赛季 ' + number)
  }
}
const rules = () => JSON.parse(read('arena/ruleset.json'))
function values() {
  const src = read('arena/engine/xiangqi.js')
  return {
    value: +src.match(/2\.6, ([\d.]+)\]/)[1],
    speed: +src.match(/bondESpdByStar: \[.*?, ([\d.]+)\]/)[1],
    version: rules().version,
  }
}
function tune({ value, speed }) {
  const old = values(),
    r = rules()
  check(
    [value, speed].every(
      (x) =>
        Number.isFinite(x) && Math.abs(x * 100 - Math.round(x * 100)) < 1e-7,
    ) &&
      value >= 3 &&
      value <= 10 &&
      speed >= 0.2 &&
      speed <= 0.58,
    '请检查范围，最多两位小数',
  )
  check(old.value !== value || old.speed !== speed, '参数没有变化')
  const files = {}
  for (const f of [
    'engine/xiangqi.js',
    'runner/api.js',
    'runner/sandbox.js',
    'runner/match.js',
    'docs/RULES.md',
    'docs/API.md',
  ]) {
    const src = read('arena/' + f)
    const key = '2.6, ' + old.value + ']'
    if (f.endsWith('.js'))
      check(src.includes(key), '规则源码有变化，请检查 ' + f)
    files[f] = src
      .replaceAll(key, '2.6, ' + value + ']')
      .replaceAll('0.58, ' + old.speed + ']', '0.58, ' + speed + ']')
      .replaceAll('0.58 → ' + old.speed, '0.58 → ' + speed)
      .replaceAll('3 星 ' + old.speed, '3 星 ' + speed)
      .replaceAll('3 星 ×' + old.value, '3 星 ×' + value)
  }
  r.version++
  r.note = '三星象子力 ×' + value + '，九宫行军耗时 ×' + speed
  r.history.push({ version: r.version, note: r.note })
  files['ruleset.json'] = JSON.stringify(r, null, 2) + '\n'
  const backup = path.resolve(
    '归档/规则备份/v' + old.version + '-' + Date.now(),
  )
  for (const f in files) copyTree('arena/' + f, backup + '/' + f)
  try {
    for (const f in files) fs.writeFileSync('arena/' + f, files[f])
    check(values().speed === speed && values().value === value)
  } catch (e) {
    for (const f in files) fs.copyFileSync(backup + '/' + f, 'arena/' + f)
    throw e
  }
  append('已更新为 v' + r.version + '，旧文件保存在 ' + backup)
}
async function action(b) {
  const players = roster(),
    n = b.name,
    p = players.find((x) => x.name === n && x.valid)
  const idle = !players.some((x) => x.end && !x.sealed) && !sealing
  check(b.season === season().number)
  const plan = season().plan
  switch (b.op) {
    case 'plan': {
      check(!players.length && !half(), '出卷后本季赛制已锁定')
      const config = {
        number: season().number,
        plan: season().validate(b.plan),
      }
      fs.writeFileSync('arena/season.json.tmp', JSON.stringify(config, null, 2))
      fs.renameSync('arena/season.json.tmp', 'arena/season.json')
      require('../arena/pack/make-prompt').sync(true)
      return append('本季赛制已保存')
    }
    case 'resend':
      check(p?.ready, '仅可给待开下半场的选手补发')
      return sendReports(p.extra, [n])
    case 'new': {
      const names = [...new Set(b.names.trim().split(/[\s,，、]+/))]

      check(
        names.length <= 50 && names.every(valid),
        '请用中英文或数字开头，可含 . _ @ -，每批最多 50 人',
      )
      check(
        names.every(
          (n) =>
            !exists('参赛/' + n) &&
            !exists(archive() + '/上半场/参赛/' + n) &&
            !exists(extraRoot() + '/参赛/' + n),
        ),
        '选手已存在，请换用新名字',
      )
      return contest('new', ...names)
    }
    case 'start':
      check(p && !p.end && !p.sealed && (!half() || p.extra))
      return contest('start', n, '--minutes', String(plan.minutes))
    case 'second':
      check(p?.ready && p.receipt, '请先补发中场资料')
      return contest(
        'start',
        n,
        '--minutes',
        String(plan.secondMinutes),
        '--second',
        '--force',
      )
    case 'seal':
      check(p?.end && !p.sealed && !sealing)
      return contest('seal', n, '--all')
    case 'list':
      return contest('list')
    case 'supplement':
      return supplement(players, b.strict)
    case 'run':
      check(
        players.filter((x) => x.sealed && (!half() || x.second)).length >= 2,
        '本轮至少需要两份封存作品',
      )
      const first = plan.split && !half()
      const prior = latest()?.id
      await contest(
        'run',
        '--games',
        String(half() ? plan.finalGames : plan.games),
        ...(first ? ['--replays'] : []),
        ...(b.strict ? ['--strict'] : []),
      )
      if (first) {
        const now = roster()
        const report = latest()
        check(report && report.id !== prior, '未找到本轮新赛果')
        if (
          now.every(
            (p) => p.sealed && report.standings.some((x) => x.name === p.name),
          )
        ) {
          await finishFirst()
        } else
          append(
            '本轮为部分名单，收齐全部有效作品再运行上半场，将自动备份并分发。\n',
          )
      }
      return
    case 'half':
      check(plan.split && idle && !half())
      return finishFirst()
    case 'save':
    case 'next':
      check(idle, '计时结束后才能备份或换季')
      if (b.op === 'next') check(b.confirm === season().label)
      return snapshot(
        b.op === 'next',
        b.op === 'next' ? season().validate(b.plan || season().defaults) : null,
      )
    case 'rules':
      check(!players.length && !half(), '请在新赛季添加选手前修改')
      return tune(b)
    default:
      throw Error('未知操作')
  }
}
const host = '127.0.0.1:17386',
  origin = 'http://' + host
const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  )
  const json = (x) => {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(x))
  }
  try {
    check(req.headers.host === host)
    if (req.method === 'GET') {
      const url = req.url.split('?')[0]
      if (url === '/favicon.ico') return res.writeHead(204).end()
      if (url === '/' || url === '/arena/index.html' || url === '/play') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        const page = read('arena/index.html')
        // 选手代码只能在独立的无源沙箱内运行。办赛 API 继续严格校验 Origin。
        if (url === '/play') {
          res.setHeader('Content-Security-Policy',
            "sandbox allow-scripts; default-src 'none'; script-src " + origin +
            " 'unsafe-eval'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'")
          const entries = require('../arena/tools/webbots').collect()
          const data = JSON.stringify(entries).replaceAll('<', '\\u003c')
          return res.end(page.replace(/<!-- shell -->[\s\S]*?<!-- end shell -->/, '')
            .replace('<script src="bots/submissions-web.js"></script>',
              () => '<script type="application/json" id="roster">' + data + '</script>'))
        }
        return res.end(page.replace('src="ui/shell.js"', 'src="/ui/shell.js"').replace(/<!-- game -->[\s\S]*?<!-- end game -->/,
          '<iframe title="对局与调试" id="play" sandbox="allow-scripts"></iframe>')
          .replace('<!-- desk -->', () => '<template shadowrootmode="open">' + read('desk/index.html') + '</template>')
          .replace('<!-- service -->', '<script defer src="/app.js"></script>'))
      }
      if (url === '/app.js' || [
        '/ui/shell.js', '/ui/audio.js', '/ui/render.js', '/ui/app.js', '/ui/lab.js',
        '/engine/xiangqi.js', '/runner/jitter.js', '/bots/baseline/hunter.js',
      ].includes(url)) {
        res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
        return res.end(read((url === '/app.js' ? 'desk' : 'arena') + url))
      }
    }
    check(
      req.url === '/api' &&
        req.method === 'POST' &&
        req.headers.origin === origin &&
        req.headers['content-type'] === 'application/json',
    )
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      raw += chunk
      check(raw.length < 8192)
    }
    const b = JSON.parse(raw)
    if (b.op === 'state')
      return json({
        season: season().number,
        half: half(),
        plan: season().plan,
        extraReport: extraStandings(),
        players: roster(),
        rules: values(),
        report: latest(),
        job,
        log,
        error,
      })
    if (
      ['folder', 'prompt', 'path', 'secondPrompt', 'reports'].includes(b.op)
    ) {
      check(valid(b.name) && dirs('参赛').includes(b.name))
      if (b.op === 'secondPrompt' || b.op === 'reports') {
        check(half() && mid.receipt(b.name), '未找到中场资料，请补发')
        if (b.op === 'reports') {
          open(mid.folder(b.name))
          return json({})
        }
        return json({ text: mid.prompt(b.name) })
      }
      if (b.op === 'path') return json({ folder: path.resolve('参赛', b.name) })
      if (b.op === 'prompt')
        return json({
          text: require('../arena/pack/make-prompt').render(b.name),
        })
      open('参赛/' + b.name)
      return json({})
    }
    if (['archives', 'results', 'extraResults'].includes(b.op)) {
      if (b.op === 'archives')
        fs.mkdirSync('归档/赛季归档', { recursive: true })
      open(
        {
          extraResults: extraResult(),
          archives: '归档/赛季归档',
          results: 'arena/results',
        }[b.op],
      )
      return json({})
    }
    if (
      ['run', 'supplement'].includes(job) &&
      ['new', 'start', 'seal'].includes(b.op)
    ) {
      check(!pendingAction, '上一项选手操作还在执行')
      pendingAction = true
      try {
        await action(b)
      } finally {
        pendingAction = false
      }
      return json({})
    }
    check(!job && !pendingAction, '请等待当前任务结束')
    job = b.op
    log = ''
    error = false
    action(b)
      .catch((e) => {
        error = true
        append('\n' + e.message)
      })
      .finally(() => {
        job = ''
      })
    json({})
  } catch (e) {
    res.statusCode = 400
    json({ message: e.message })
  }
})
function launch() {
  if (process.argv.includes('--open'))
    spawn('explorer.exe', [origin], {
      stdio: 'ignore',
      windowsHide: true,
    }).unref()
}
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    clearInterval(watcher)
    fetch(origin)
      .then((r) => r.text())
      .then((t) => {
        check(t.includes('<title>即时象棋 · 对局与办赛</title>'), '端口被其他程序占用')
        launch()
      })
      .catch((e) => {
        console.error(e.message)
        process.exitCode = 1
      })
    return
  }
  console.error(e.message)
  process.exitCode = 1
})
server.listen(17386, '127.0.0.1', () => {
  launch()
  console.log(origin + '  计时和比赛期间请保持窗口开启，禁止电脑休眠。')
})
