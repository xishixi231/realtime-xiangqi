'use strict'
const desk = document.getElementById('deskPanel').shadowRoot
const $ = (id) => desk.getElementById(id)
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';')
const labels = ['选手管理', '比赛与排名', '赛制与规则', '赛季归档', '操作记录']
let state,
  tab = 0,
  last = '',
  timer,
  connected = false
const btn = (op, title, cls = '', disabled = false, name = '') =>
  `<button data-op="${op}" data-name="${esc(name)}" class="${cls}" ${disabled ? 'disabled' : ''}>${title}</button>`
const heading = (title, desc, actions = '') =>
  `<div class="row spread"><div><h1>${title}</h1><p>${desc}</p></div><div class="row">${actions}</div></div>`
const panel = (title, body) =>
  `<section class="pad stack"><h2>${title}</h2>${body}</section>`
function toast(t) {
  clearTimeout(timer)
  $('toast').hidden = false
  $('toast').textContent = t
  timer = setTimeout(() => ($('toast').hidden = true), 3600)
}
async function api(op, data = {}) {
  const res = await fetch('/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op, season: state?.season, ...data }),
  })
  const body = await res.json()
  if (!res.ok) throw Error(body.message)
  return body
}
function planSummary(p) {
  const first = p.minutes + ' 分钟 · 每对 ' + p.games + ' 局'
  return p.split
    ? '上半场 ' +
        first +
        '　/　下半场 ' +
        p.secondMinutes +
        ' 分钟 · 每对 ' +
        p.finalGames +
        ' 局'
    : '单阶段 ' + first
}
function planForm(p) {
  const field = (key, label, max, step) =>
    `<label>${label}<input type="number" id="${key}" min="${step}" max="${max}" step="${step}" value="${p[key]}" required></label>`
  return `<div class="schedule">
    <div class="modes"><label><input type="radio" name="format" id="single" ${!p.split ? 'checked' : ''}> 单阶段</label><label><input type="radio" name="format" id="split" ${p.split ? 'checked' : ''}> 上下半场</label></div>
    <strong id="stageName"></strong><div class="fields">${field('minutes', '答题分钟', 1440, 1)}${field('games', '每对局数', 1000, 2)}</div>
    <div id="stageTwo"><strong>下半场</strong><div class="fields">${field('secondMinutes', '答题分钟', 1440, 1)}${field('finalGames', '每对局数', 1000, 2)}</div></div>
    <p id="estimate"></p><small>每对局数填偶数，双方各执一半红棋。发卷后本季设置锁定。</small></div>`
}
function readPlan() {
  const p = { split: $('split').checked }
  for (const key of ['minutes', 'games', 'secondMinutes', 'finalGames']) {
    const input = $(key)
    if (!p.split && ['secondMinutes', 'finalGames'].includes(key)) {
      p[key] = state.plan[key]
      continue
    }
    if (!input.reportValidity()) throw Error('请检查时长和局数')
    p[key] = Number(input.value)
  }
  return p
}
function bindPlan() {
  const update = () => {
    const split = $('split').checked
    $('stageName').textContent = split ? '上半场' : '正式比赛'
    $('stageTwo').hidden = !split
    const time =
      Number($('minutes').value) +
      (split ? Number($('secondMinutes').value) : 0)
    const games =
      Number($('games').value) + (split ? Number($('finalGames').value) : 0)
    $('estimate').textContent =
      '每人共 ' +
      time +
      ' 分钟，每对共 ' +
      games +
      ' 局。' +
      (split ? '中场自动分发，按下半场积分排名。' : '一次交卷，按总积分排名。')
  }
  $('modal').querySelector('.schedule').oninput = update
  update()
}

function render() {
  const {
    players: a,
    season: s,
    half: h,
    report: r,
    rules: v,
    job,
    log,
  } = state
  const plan = state.plan
  const stage = plan.split ? (h ? '下半场' : '上半场') : '单阶段'
  const ready = a.filter((p) => p.ready)
  const missing = ready.filter((p) => !p.receipt).length
  const live = a.filter((p) => p.end && !p.sealed).length,
    count = a.filter((p) => p.sealed).length
  const busy = !!job && !['run', 'supplement'].includes(job)
  const waiting = a.filter((p) => p.waiting && !p.late).length
  const unstarted = a.some((p) => !p.sealed && !p.end)
  const pending = a.filter(
    (p) => p.ready || p.waiting || (!p.end && !p.sealed),
  ).length
  const complete = a.length && count === a.length && !pending
  const played =
    complete &&
    r &&
    r.pairs === (h ? plan.finalGames : plan.games) &&
    r.standings.length === a.length &&
    r.standings.every((x) => a.some((p) => p.name === x.name))
  const next = !a.length
    ? ['先确认赛制，再添加选手', planSummary(plan), 'plan', '设置赛制']
    : waiting
      ? [
          waiting + ' 位新选手待补上半场',
          '沿用原上半场的对手和种子，补赛完成后可逐人开启下半场。',
          'tab1',
          '去补赛 →',
        ]
      : pending
        ? [
            h && !unstarted ? '给选手开启下半场' : '把题目发给选手',
            h && !unstarted
              ? state.legacy
                ? '请确认资料已放入选手工作区，再复制提示词并开表。'
                : missing
                  ? '有 ' + missing + ' 人缺少中场资料，请先补发。'
                  : '资料已写入各自工作区。复制下半场提示词，发送后立即为对应选手开表。'
              : '打开文件夹交给对应的 AI，复制并发送提示词，然后点击「开始计时」。',
            null,
          ]
        : live
          ? [
              '正在等待交卷',
              '到点自动封存。请保持服务窗口开启，电脑不要休眠。',
              null,
            ]
          : played && (h || !plan.split)
            ? [
                stage + '赛果已生成',
                '可在比赛页核对排名，确认完赛后再归档并开启下一季。',
                'tab1',
                '查看排名 →',
              ]
            : played
              ? [
                  '上半场赛果已生成',
                  '正在准备中场资料。若备份失败，可从比赛页重试。',
                  'tab1',
                  '进入中场 →',
                ]
              : [
                  '核对交卷并开始比赛',
                  '检查作品，确认名单后运行循环赛。',
                  'tab1',
                  '进入比赛 →',
                ]
  $('nav').innerHTML = labels
    .map((t, i) => btn('tab' + i, t, i === tab ? 'on' : ''))
    .join('')
  const row = (p) => {
    const act = (op, t, c = '') => btn(op, t, c, busy || !p.valid, p.name)
    const badge = p.late
      ? '超时待核对'
      : p.waiting
        ? '待补上半场'
        : p.ready
          ? !state.legacy && !p.receipt
            ? '待分发'
            : '待开下半场'
          : p.sealed
            ? '已封存'
            : p.end
              ? '计时中'
              : '待发卷'
    return `<tr data-player="${esc(p.name)}"><td><span class="avatar">${esc(p.name[0].toUpperCase())}</span><b>${esc(p.name)}</b> ${p.extra ? '<span class="tag gold">加测</span>' : ''}</td><td><span class="tag ${p.late || p.ready ? 'gold' : !p.sealed && !p.end ? 'grey' : ''}">${badge}</span></td><td>${p.end && !p.sealed ? '<span class="num" data-end="' + p.end + '"></span>' : p.ready ? (state.legacy ? '请核对中场资料' : p.receipt ? '已分发 · ' + p.receipt.count + ' 份回放' : '待补发') : (p.second ? '下半场' : plan.split ? '上半场' : '正式比赛') + ' · ' + (p.minutes || plan.minutes) + ' 分钟'}</td><td>${p.ready ? '' : act('folder', '打开文件夹', 'flat') + (!p.end ? act('path', '复制路径', 'flat') : '')}${!p.second && !p.ready ? act('prompt', '复制提示词') : ''}${p.waiting ? btn('tab1', '去补赛') : p.ready ? (state.legacy ? act('folder', '打开文件夹', 'flat') + act('secondPrompt', '复制下半场提示词') + act('second', '开启下半场', 'primary') : (p.receipt ? act('reports', '看资料', 'flat') + act('secondPrompt', '复制下半场提示词') + act('second', '开启下半场', 'primary') : '') + btn('resend', '补发', 'flat', !!job, p.name)) : p.sealed ? '' : p.end ? act('seal', '提前收卷', 'warn') : act('start', '开始计时', 'primary')}</td></tr>`
  }
  if (tab === 0)
    $('view').innerHTML =
      heading(
        '赛季 ' + s + ' · ' + stage,
        a.length +
          ' 位选手　/　' +
          live +
          ' 人计时中　/　' +
          count +
          ' 份已封存' +
          (h ? '　·　可随时加测新选手' : ''),
        btn('list', '检查交卷') +
          btn('add', h ? '＋ 加测选手' : '＋ 添加选手', 'primary', busy),
      ) +
      `<section class="hero"><small>下一步　·　${stage}</small><h2>${next[0]}</h2><p>${next[1]}</p>${next[2] ? btn(next[2], next[3]) : ''}</section>
    <section><div class="row spread pad"><h2>选手名单 <small>　${a.length} 人</small></h2><input id="search" placeholder="搜索选手" aria-label="搜索选手"></div>${
      a.length
        ? `<div class="scroll"><table class="people"><thead><tr><th>选手</th><th>交卷状态</th><th>阶段 / 剩余时间</th><th>操作</th></tr></thead><tbody>${a
            .slice()
            .sort((x, y) => Number(y.extra) - Number(x.extra))
            .map(row)
            .join('')}</tbody></table></div>`
        : '<p class="pad">还没有选手，添加后可在这里发题和计时。</p>'
    }</section>`
  if (tab === 1)
    $('view').innerHTML =
      heading(
        '比赛与排名',
        '赛季 ' + s + ' · ' + stage + ' · 吃将胜 +3，子力胜 +1，和棋 0，负 −1',
        btn('watch', '回到棋盘') + btn('results', '赛果目录'),
      ) +
      (h && (waiting || state.extraReport)
        ? panel(
            '上半场加测',
            '<p>待补赛 ' +
              waiting +
              ' 人。复用原上半场对局，单独保存加测赛果。补完后回到选手管理开启下半场。</p><div class="row">' +
              btn('supplement', '补跑上半场', 'primary', !!job || !waiting) +
              (state.extraReport ? btn('extraResults', '打开加测赛果') : '') +
              '</div>' +
              (state.extraReport
                ? `<details><summary>查看加测排名 · 共 ${state.extraReport.games} 局</summary><table><tbody>${state.extraReport.standings.map((x) => '<tr><td>第 ' + esc(x.rank) + ' 名</td><td>' + esc(x.name) + '</td><td>' + esc(x.points) + ' 分</td></tr>').join('')}</tbody></table></details>`
                : ''),
          )
        : '') +
      panel(
        '循环赛 · 每对 ' + (h ? plan.finalGames : plan.games) + ' 局',
        `<p>已封存 ${count} / ${a.length} 份。裁判会排除未修改的模板、无效封存和未通过测试的作品。相同对局复用已有成绩。</p>
    <label><input type="checkbox" id="strict"> 严格检查，拒收改动了工作区固定文件的作品</label>
    <div class="row">${btn('list', '检查交卷')}${btn('run', plan.split ? '运行' + stage + '比赛' : '运行正式比赛', 'primary', !!job || a.filter((p) => p.sealed && (!h || p.second)).length < 2)}${h || !plan.split || !r ? '' : btn('half', '重试中场备份与分发', '', !r || !complete || !!job)}</div><p>${live ? '计时中的选手暂不参赛，交卷后可补赛。' : h ? '下半场采用另一组种子，可先赛后补。' : plan.split ? '全员有效参赛后自动备份，向每人分发榜单、个人明细和回放。' : '本季一次交卷，赛后直接生成最终排名。'}</p>`,
      ) +
      (r
        ? `<section><div class="pad"><h2>最近一次循环赛</h2><p>${esc(r.id)} · 每对 ${r.pairs} 局 · 共 ${r.games} 局</p></div><div class="scroll"><table><thead><tr><th>名次</th><th>选手</th><th>胜 / 和 / 负</th><th>违规</th><th>总积分</th></tr></thead><tbody>${r.standings.map((x) => `<tr><td class="num">${esc(x.rank)}</td><td><b>${esc(x.name)}</b></td><td>${esc(x.wins)} / ${esc(x.draws)} / ${esc(x.losses)}</td><td>${esc(x.violations)}</td><td class="num">${esc(x.points)}</td></tr>`).join('')}</tbody></table></div></section>`
        : '')
  if (tab === 2)
    $('view').innerHTML =
      heading(
        '赛制与规则',
        '当前规则 v' + v.version + ' · 改动自动备份并更新规则版本',
      ) +
      panel(
        '赛季 ' + s + ' · ' + (plan.split ? '上下半场' : '单阶段'),
        '<p>' +
          planSummary(plan) +
          '</p><p>' +
          (plan.split
            ? '上半场比赛结束后自动分发中场资料。下半场单独开表，以决赛总积分排名。'
            : '不设中场，正式比赛结束后按总积分排名。') +
          '</p>' +
          btn(
            'plan',
            a.length || h ? '已出卷，换季时可调整' : '调整赛制和时间',
            'primary',
            !!a.length || h || !!job,
          ),
      ) +
      panel(
        '三星象',
        `<p>仅在新赛季添加选手之前开放修改，确保选手拿到相同的规则。</p><label>子力系数　<input type="number" id="value" min="3" max="10" step=".01" value="${v.value}">　3 至 10，越高则结算时价值越大</label><label>行军耗时　<input type="number" id="speed" min=".2" max=".58" step=".01" value="${v.speed}">　0.20 至 0.58，越低则九宫羁绊下行军越快</label><div class="row">${btn('rules', a.length || h ? '本季规则已锁定' : '保存规则', 'primary', !!a.length || h || !!job)}${btn('defaults', '填入初始值', '', !!a.length || h)}</div>`,
      ) +
      panel(
        '赛程与计分',
        '<p>红黑各半。吃将胜 +3，子力胜 +1，和棋 0，负 −1。</p>',
      )
  if (tab === 3)
    $('view').innerHTML =
      heading('赛季归档', '当前为赛季 ' + s, btn('archives', '打开历史归档')) +
      panel(
        '保留一份备份',
        '<p>复制当前工作区、裁判、规则、作品和赛果，不中断本赛季。计时期间请等待收卷。</p>' +
          btn('save', '创建备份', 'primary', !!live || !!job),
      ) +
      panel(
        '开启赛季 ' + (s + 1),
        '<p>将参赛目录、发卷包、作品库及全部当前赛果移入「赛季' +
          s +
          ' / 完赛」，保留中场备份。新一季沿用当前规则和 hg 基模，从空名单开始。未完成的比赛也会归档。</p>' +
          btn('next', '归档并换季', 'warn', !!live || !!job),
      )
  if (tab === 4)
    $('view').innerHTML =
      heading(
        '操作记录',
        job
          ? '任务运行中，请保持服务窗口开启。'
          : '显示本次服务中最近一次任务的输出。',
      ) +
      '<pre id="log">' +
      esc(log || '暂时没有记录') +
      '</pre>'
  if ($('search'))
    $('search').oninput = () =>
      desk
        .querySelectorAll('[data-player]')
        .forEach(
          (el) =>
            (el.hidden = !el.dataset.player
              .toLowerCase()
              .includes($('search').value.toLowerCase())),
        )
}
async function refresh() {
  try {
    const s = await api('state')
    connected = true
    document.getElementById('service').textContent = '赛季 ' + s.season + (s.job ? ' · 任务进行中' : ' · 在线')
    $('status').textContent = '● 本地服务在线'
    $('notice').textContent = s.job
      ? s.job==='distribute'||s.job==='resend'?'正在准备并核对中场资料，点击查看进度 →':'任务进行中，点击查看进度 →'
      : s.error
        ? '操作未完成，点击查看原因 →'
        : ''
    if (!s.plan) {
      // 升级时旧服务可能还在看表。保留旧版计时和复制入口，不向它提交新版赛制。
      s.legacy = true
      s.plan = {
        split: true,
        minutes: 60,
        secondMinutes: 30,
        games: s.season === 6 ? 24 : 12,
        finalGames: 24,
      }
      $('notice').textContent =
        '正在使用旧版计时服务。计时期间请保持服务窗口开启。全部收卷后重启办赛台，可使用自动分发和赛制设置。'
    }
    const key = JSON.stringify({ ...s, log: null })
    if (state?.job && !s.job)
      toast(s.error ? '操作未完成' : '任务已结束，请核对记录')
    state = s
    if (key !== last) {
      last = key
      render()
    }
    if ($('log') && s.log && $('log').textContent !== s.log) {
      $('log').textContent = s.log
      $('log').scrollTop = $('log').scrollHeight
    }
    desk.querySelectorAll('[data-end]').forEach((el) => {
      const t = Math.ceil((new Date(el.dataset.end) - Date.now()) / 1000)
      el.textContent =
        t <= 0
          ? '正在封存…'
          : Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0')
    })
  } catch (e) {
    connected = false
    document.getElementById('service').textContent = '服务已断开'
    $('status').textContent = '服务已断开'
    $('notice').textContent =
      '无法读取状态，请重新打开办赛台。计时收卷需要服务在线。'
  }
}
function ask(title, body, yes, fn) {
  const d = $('modal')
  d.innerHTML =
    '<div class="stack"><h2>' +
    esc(title) +
    '</h2>' +
    body +
    '<p id="err" class="warn"></p><div class="row">' +
    btn('cancel', '取消', 'push') +
    btn('ok', yes, 'primary') +
    '</div></div>'
  d.showModal()
  d.querySelector('[data-op=ok]').onclick = async (e) => {
    e.target.disabled = true
    try {
      await fn()
      d.close()
    } catch (err) {
      $('err').textContent = err.message
    } finally {
      e.target.disabled = false
    }
  }
}
desk.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-op]')
  if (!el) return
  const { op, name } = el.dataset
  const currentSeason = state?.season
  if (op === 'watch') return location.hash = 'game'
  if (op === 'cancel') return $('modal').close()
  if (!connected || op === 'ok') return
  if (
    state.legacy &&
    ['plan', 'next', 'half', 'run', 'supplement', 'add', 'rules'].includes(op)
  )
    return toast('请在所有计时结束后重启办赛台，再使用新版功能')
  if (op.startsWith('tab')) {
    tab = +op.slice(3)
    render()
    return
  }
  async function execute(data = {}) {
    await api(op === 'add' ? 'new' : op, {
      name,
      season: currentSeason,
      ...data,
    })
    tab = ['run', 'supplement', 'resend', 'list'].includes(op)
      ? 4
      : ['next', 'half', 'add'].includes(op)
        ? 0
        : tab
    last = ''
    await refresh()
    if (state.error) {
      tab = 4
      render()
    } else if (!state.job) toast('操作已执行')
  }
  try {
    if (
      [
        'reports',
        'extraResults',
        'archives',
        'results',
        'folder',
      ].includes(op)
    )
      return await api(op, { name })
    if (op === 'path') {
      const { folder } = await api('path', { name })
      await navigator.clipboard.writeText(folder)
      toast('已复制工作区路径')
      return
    }
    if (op === 'prompt' || op === 'secondPrompt') {
      const { text } =
        state.legacy && op === 'secondPrompt'
          ? {
              text:
                name +
                '，进入下半场，限时 30 分钟。先运行 node clock.js 确认已开表，再阅读 results/S' +
                state.season +
                '中场/中场报告.md、正式赛果.json 和回放。请从 .sealed/bot.js 的封存版本出发，若当前版本不同，先复制封存版本到 bots/submissions/' +
                name +
                '/bot.js。不得改动封存文件。只修改自己的 bot.js 和同目录 meta.json，按原规则优化和自测，截止前保存。决赛每对 24 局，按下半场总积分排名。',
            }
          : await api(op, { name })
      try {
        await navigator.clipboard.writeText(text)
        toast('已复制 ' + name + ' 的提示词，请粘贴到对应对话框')
      } catch {
        ask(
          '手动复制提示词',
          '<textarea rows="12">' + esc(text) + '</textarea>',
          '完成',
          () => {},
        )
        $('modal').querySelector('textarea').select()
      }
      return
    }
    if (op === 'defaults') {
      $('value').value = 6.5
      $('speed').value = 0.42
      return
    }
    if (op === 'list' || op === 'save') return await execute()
    if (op === 'add')
      return ask(
        state.half ? '加测选手' : '添加选手',
        (state.half
          ? '<p>新人先做 ' +
            state.plan.minutes +
            ' 分钟上半场，再补赛并开启 ' +
            state.plan.secondMinutes +
            ' 分钟下半场。原有选手不用重新交卷。</p>'
          : '<p>' + planSummary(state.plan) + '。出卷后本季赛制锁定。</p>') +
          '<p>多个名字用空格、逗号或换行分隔。已有目录不会被覆盖。</p><textarea id="names" rows="4" placeholder="例如　小林，小陈"></textarea>',
        '生成参赛文件夹',
        () => {
          if (!$('names').value.trim()) throw Error('请输入选手名字')
          return execute({ names: $('names').value })
        },
      )
    if (op === 'plan') {
      ask('设置本赛季', planForm(state.plan), '保存赛制', () =>
        execute({ plan: readPlan() }),
      )
      return bindPlan()
    }
    if (op === 'next') {
      ask(
        '开启赛季 ' + (state.season + 1),
        planForm(state.plan) +
          '<p>本季所有选手和赛果将移出当前目录。确认已结束比赛后，请输入「赛季' +
          state.season +
          '」。</p><input id="confirm">',
        '确认换季',
        () => {
          if ($('confirm').value !== '赛季' + state.season)
            throw Error('赛季名称不匹配')
          return execute({ confirm: $('confirm').value, plan: readPlan() })
        },
      )
      return bindPlan()
    }
    const notes = {
      resend:
        '重新生成全部个人回放和明细。旧赛季缺少录像时将逐局复录，可能需要较长时间。不会启动计时。',
      start:
        '确认已把文件夹和提示词发给 ' +
        name +
        '？立即开始 ' +
        state.plan.minutes +
        ' 分钟计时。',
      second:
        '确认已把下半场提示词发给 ' +
        name +
        '？立即开始 ' +
        state.plan.secondMinutes +
        ' 分钟计时。',
      seal: '立即封存 ' + name + ' 当前作品？之后的修改不会计入本轮。',
      supplement: '为已封存的新人补跑上半场，保留原中场备份和决赛排名。',
      run:
        '将用当前有效封存作品进行循环赛。比赛期间请保持服务开启。' +
        (state.plan.split && !state.half
          ? '全员有效参赛后将自动备份并分发回放，不会开启下半场计时。'
          : ''),
      half: '保存上半场作品和赛果，之后逐人开启下半场。',
      rules: '保存后规则版本加一，旧规则对局不再计入新排名。',
    }
    if (notes[op])
      ask(el.textContent, '<p>' + esc(notes[op]) + '</p>', '确认', () =>
        execute(
          ['run', 'supplement'].includes(op)
            ? { strict: $('strict').checked }
            : op === 'rules'
              ? { value: +$('value').value, speed: +$('speed').value }
              : {},
        ),
      )
  } catch (e) {
    toast(e.message)
  }
})
refresh()
setInterval(refresh, 1500)
