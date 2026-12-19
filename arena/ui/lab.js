/* 本机对局控制器，不写办赛记录。 */
globalThis.createMatchLab = function (X, sides, labels, changeBot, syncUI, renderTypes) {
  'use strict';
  const { G, CONFIG: cfg, BOTS, NAME, SIM_STEP } = X;
  const $ = id => document.getElementById(id);
  const rules = globalThis.XiangqiRules;
  const defaults = { ...cfg };
  const groups = new Map([['人类与基准', ['', ...Object.keys(BOTS)]]]);
  const byId = new Map();
  const embedded = $('roster');
  const roster = embedded?.textContent ? JSON.parse(embedded.textContent) : globalThis.XQ_ROSTER || [];
  let seed = 1, overrideGap = false;

  // 每次接管都创建独立的模块及随机流，同一份程序可同时执红、执黑。
  for (const { id, stage, name, src } of roster) {
    if (!groups.has(stage)) groups.set(stage, []);
    groups.get(stage).push(id);
    byId.set(id, { stage, name });
    const source = src ?? globalThis.XQ_SOURCES[id];
    X.registerBot(id, ({ side, interval }) => {
      const localSeed = rules.fnv1a(seed + ':' + side + '|' + name);
      const random = rules.mulberry32(localSeed);
      const math = Object.create(Math);
      math.random = random;
      const m = { exports: {} };
      const body = /module\.exports\s*=|exports\.\w+\s*=/.test(source)
        ? source : 'module.exports = (' + source + ');';
      new Function('module', 'exports', 'Math', body)(m, m.exports, math);
      const bot = m.exports({ side, interval, seed: localSeed });
      const act = bot?.onTurn || bot?.act || bot?.choose;
      if (typeof act !== 'function') throw Error(name + ' 缺少 onTurn');
      return {
        interval: overrideGap ? interval : Math.max(100, +bot.interval || interval),
        onTurn(api) { return act.call(bot, { ...api, rnd: random }); }
      };
    });
  }

  function fill(suffix, stage) {
    const sel = $('bot' + suffix);
    sel.replaceChildren();
    for (const id of groups.get(stage)) {
      sel.add(new Option(byId.get(id)?.name || labels[id] || id || '人类', id));
    }
  }
  for (const suffix of ['R', 'B']) {
    const group = $('group' + suffix);
    for (const [stage, ids] of groups) group.add(new Option(stage + ' (' + ids.length + ')', stage));
    fill(suffix, group.value);
    group.onchange = () => {
      fill(suffix, group.value);
      changeBot(suffix.toLowerCase(), $('bot' + suffix).value);
    };
  }
  $('swap').onclick = () => {
    const { r, b } = sides;
    changeBot('r', b);
    changeBot('b', r);
  };
  function sync() {
    const detail = [];
    for (const side of ['r', 'b']) {
      const id = sides[side] || '', suffix = side.toUpperCase();
      const group = $('group' + suffix);
      const stage = byId.get(id)?.stage || '人类与基准';
      if (group.value !== stage) {
        group.value = stage;
        fill(suffix, stage);
      }
      $('bot' + suffix).value = id;
      const bot = G.bots[side];
      detail.push(X.sideName(side) + '方 ' + (bot ? (bot.interval || cfg.aiGap) + ' ms' : '手动'));
    }
    $('lineup').textContent = detail.join('　/　') + ' · 选择后立即接管';
    $('vEle').textContent = cfg.eMax || '关闭';
    $('vShot').textContent = cfg.shotSpeed.toFixed(2);
    if (!overrideGap) $('vAI').textContent = '跟随选手';
    for (const id of ['step', 'second', 'btnPause', 'btnClean']) $(id).disabled = editing || !!G.over;
  }

  const sliders = { Move: 'moveMs', CD: 'cdRatio', Max: 'maxMov', Rel: 'reloadMs',
    Shot: 'shotSpeed', Ele: 'eMax', AI: 'aiGap' };
  const switches = { chkIntercept: 'intercept', clash: 'clashStop', free: 'bondRFree', autoDraw: 'autoDraw' };
  function syncDraw() {
    $('drawMs').disabled = $('maxMs').disabled = !cfg.autoDraw;
    $('drawOff').hidden = cfg.autoDraw;
  }
  function syncInputs() {
    for (const [id, key] of Object.entries(sliders)) $('rng' + id).value = cfg[key];
    for (const [id, key] of Object.entries(switches)) $(id).checked = cfg[key];
    syncDraw();
    $('selPolicy').value = cfg.policy;
  }
  for (const id of ['Shot', 'Ele']) $('rng' + id).oninput = e => {
    cfg[sliders[id]] = +e.target.value;
    syncUI();
  };
  for (const [id, key] of Object.entries(switches)) $(id).onchange = e => {
    cfg[key] = e.target.checked;
    if (key === 'autoDraw') syncDraw();
  };
  const timing = { drawMs: 1000, maxMs: 1000, eSpawnMs: 1000, mergeWindow: 1 };
  const originalTypes = {};
  for (const [type, { nm, spd, cd }] of Object.entries(X.TYPE)) {
    originalTypes[type] = { spd, cd };
    $('unit').add(new Option(nm, type));
  }
  function updateUnit() {
    for (const key of ['spd', 'cd']) $(key).value = X.TYPE[$('unit').value][key];
  }
  $('unit').onchange = updateUnit;
  function advancedInputs() {
    for (const [key, factor] of Object.entries(timing)) $(key).value = cfg[key] / factor;
    updateUnit();
  }
  for (const key of [...Object.keys(timing), 'spd', 'cd']) {
    const input = $(key);
    input.onkeydown = e => { if (e.key === 'Enter') input.blur(); };
    input.onchange = () => {
      if (!input.reportValidity()) return advancedInputs();
      if (timing[key]) cfg[key] = +input.value * timing[key];
      else {
        X.TYPE[$('unit').value][key] = +input.value;
        renderTypes();
      }
    };
  }
  advancedInputs();
  let jittered = false;
  let customGame = false;
  const assist = $('activePlay');
  assist.checked = false;
  assist.onchange = () => X.logMsg(assist.checked ? '已开启积极出招辅助' : '已切回选手原策略');

  function waitingFor(p) {
    if (p.moving) return '行军中';
    if (p.busyShot) return '炮弹在途';
    if (G.t < p.cdEnd) return '冷却剩余 ' + Math.ceil(p.cdEnd - G.t) + ' ms';
    const cost = p.type === 'S' ? 0.5 : 1;
    if (!X.freeMover(p) && X.movingWeight(p.side) + cost > cfg.maxMov) return '并发名额不足';
    if (p.queue.length) return p.waitSince >= 0 ? '路径被己方堵住' : '指令排队中';
    return '';
  }
  function availableTargets(p) {
    return X.genTargets(p, p).filter(t => p.ammo || (t.kind !== 'shoot' && t.kind !== 'fire'));
  }

  // 只在浏览器调试局中调整本轮的指令，保留其他棋子的原招。
  function supplement(side, orders) {
    const king = G.pieces.find(p => p.alive && p.side !== side && p.type === 'K');
    if (!king) return orders;
    const mine = G.pieces.filter(p => p.alive && p.side === side);
    const last = G.botTurns[side];
    const idle = last && G.t - last.since >= 4000 &&
      (last.kind === 'empty' || last.kind === 'rejected') &&
      !mine.some(p => p.moving || p.busyShot || p.queue.length) &&
      !G.shots.some(s => s.side === side);
    const atKing = t => t.x === king.x && t.y === king.y;
    if (!king.moving && (mine.some(p => p.moving && atKing(p.moving.to)) ||
        G.shots.some(s => s.side === side && atKing(s.to)))) return orders;
    let attack, fallback;
    for (const p of mine) {
      if (waitingFor(p)) continue;
      const dist = X.md(p.x, p.y, king.x, king.y);
      if (!idle && (king.moving || (dist > 1 && p.type !== 'C' && p.type !== 'H' && p.type !== 'E'))) continue;
      for (const t of availableTargets(p)) {
        const shot = t.kind === 'shoot' || t.kind === 'fire';
        const length = X.md(p.x, p.y, t.x, t.y);
        if (!king.moving && atKing(t)) {
          const eta = X.legDur(p) * (shot ? length / cfg.shotSpeed :
            p.type === 'H' ? 2 : p.type === 'E' ? p.star + 1 : length);
          if (!attack || eta < attack.eta) attack = { p, t, eta };
        } else if (idle) {
          const victim = X.pieceAt(t.x, t.y);
          // 久停时先吃子，再靠近敌将。尽量不把己方将帅送出掩护。
          const score = (victim ? X.pieceValue(victim) : 0) +
            10 * (dist - X.md(t.x, t.y, king.x, king.y)) - length - (p.type === 'K' ? 1000 : 0);
          if (!fallback || score > fallback.score) fallback = { p, t, score };
        }
      }
    }
    if (!attack && !fallback) return orders;
    if (!attack && orders.some(o => {
      const source = o && G.byId.get(o.id);
      return source?.alive && source.side === side &&
        availableTargets(source).some(t => t.x === o.x && t.y === o.y);
    })) return orders;
    const { p, t } = attack || fallback;
    if (orders.some(o => o && o.id === p.id && atKing(o))) return orders;
    const label = attack ? '攻将' : '久停补招';
    X.logMsg(`[积极出招·${label}] ${X.sideName(side)}${X.pieceName(p)} #${p.id} → (${t.x},${t.y})`, 'g');
    return [{ id: p.id, x: t.x, y: t.y }, ...orders.filter(o => o && o.id !== p.id)];
  }
  function prepareBot(side) {
    const bot = G.bots[side];
    if (!bot) return;
    if (overrideGap) bot.interval = cfg.aiGap;
    if (!customGame) return;
    G.bots[side] = {
      interval: bot.interval,
      onTurn(api) {
        const orders = bot.onTurn(api) || [];
        return customGame && assist.checked && Array.isArray(orders) ? supplement(side, orders) : orders;
      }
    };
  }
  function attach(side) {
    try {
      X.setSideBot(side, sides[side]);
      prepareBot(side);
    } catch (e) {
      X.setSideBot(side, null);
      sides[side] = null;
      G.running = false;
      X.warn(X.sideName(side) + '方无法载入 ' + e.message);
    }
  }
  $('resetRules').onclick = () => {
    for (const k of [...Object.values(sliders), ...Object.values(switches), ...Object.keys(timing), 'policy']) cfg[k] = defaults[k];
    for (const [type, base] of Object.entries(originalTypes)) Object.assign(X.TYPE[type], base);
    renderTypes();
    advancedInputs();
    overrideGap = jittered = false;
    assist.checked = false;
    if ($('mode').value === 'jitter') $('mode').value = 'normal';
    $('profile').options[0].disabled = false;
    $('profile').value = '';
    $('profile').hidden = $('mode').value === 'normal';
    for (const side of ['r', 'b']) attach(side);
    syncInputs();
    syncUI();
    $('activeRules').textContent = '已恢复默认规则 · 种子 ' + seed;
    preview();
  };
  function step(n) {
    if (editing || G.over) return;
    G.running = false;
    for (let i = 0; i < n && !G.over; i++) X.simulate(SIM_STEP);
    syncUI();
  }
  $('step').onclick = () => step(1);
  $('second').onclick = () => step(1000 / SIM_STEP);
  function probe() {
    const g = G.hover;
    const p = g && X.pickAt(g.x, g.y);
    let state = '';
    if (p) {
      state = waitingFor(p);
      if (!state) {
        const targets = availableTargets(p);
        const chance = targets.some(t => X.pieceAt(t.x, t.y)?.type === 'K');
        state = '可走 ' + targets.length + ' 步' + (chance ? ' · 可攻将' : '');
        if (chance && X.bonds(X.other(p.side)).A) state += '（对方有士替死）';
        if (G.bots[p.side] && !editing && !G.over && targets.length) {
          const kind = G.botTurns[p.side]?.kind;
          if (kind === 'empty') state += ' · AI 上轮未出招';
          if (kind === 'rejected') state += ' · AI 上轮指令未受理';
        }
      }
    }
    const text = g ? '(' + g.x + ', ' + g.y + ')　' + (p ?
      X.sideName(p.side) + X.pieceName(p) + ' #' + p.id +
      (p.type === 'E' ? ' ' + p.star + '星' : '') +
      (p.type === 'C' ? p.ammo ? ' 已装填' : ' 空膛' : '') +
      ' · ' + state + (p.queue.length ? ' · 队列 ' + p.queue.length : '') : '空位') :
      '悬停棋子可查看可走步数、冷却和等待原因。';
    if ($('probe').textContent !== text) $('probe').textContent = text;
  }

  // 阵型只保留开局数据，预览和实战使用相同的棋子初始化路径。
  let editing = false, draft = X.standardSetup();
  const history = [];
  function setEditing(on) {
    editing = on;
    $('assistRow').hidden = !on && !customGame;
    $('editor').hidden = !on;
    $('edit').hidden = on;
    $('boardCard').classList.toggle('editing', on);
  }
  function showDraft() {
    setEditing(true);
    X.newGame(draft);
    G.running = false;
    $('activeRules').textContent = '编辑开局阵型 · 点击「按设置开局」开始';
    $('undo').disabled = !history.length;
    $('counts').textContent = ['r', 'b'].map(side => {
      const mine = draft.filter(p => p.side === side);
      return X.sideName(side) + ' ' + mine.length + ' 子　' +
        Object.keys(NAME[side]).map(t => NAME[side][t] + mine.filter(p => p.type === t).length).join(' ');
    }).join('\n');
    syncUI();
    preview();
  }
  function commit(pieces) {
    try { X.validateSetup(pieces); }
    catch (e) {
      $('pending').textContent = e.message;
      X.warn(e.message);
      return;
    }
    history.push(draft);
    if (history.length > 100) history.shift();
    draft = pieces;
    showDraft();
  }
  function paint({ x, y }, remove = false) {
    const side = $('brushSide').value;
    const [type, stars] = $('brush').value.split(':');
    const pieces = draft.filter(p => p.x !== x || p.y !== y);
    if (remove || type === '-') {
      if (pieces.length !== draft.length) commit(pieces);
      return;
    }
    const next = type === 'K' ? pieces.filter(p => p.side !== side || p.type !== 'K') : pieces;
    commit([...next, { side, type, x, y, star: +stars || 1 }]);
  }
  function brushList() {
    const sel = $('brush'), last = sel.value, names = NAME[$('brushSide').value];
    sel.replaceChildren();
    for (const key of ['R','H','C','S','A','E','E:2','E:3','K','-']) {
      sel.add(new Option(key === '-' ? '橡皮擦' : names[key[0]] + (key[2] ? ' · ' + key[2] + '星' : ''), key));
    }
    sel.value = last || 'R';
  }
  brushList();
  $('brushSide').onchange = brushList;
  $('erase').onclick = () => { $('brush').value = '-'; };
  $('edit').onclick = showDraft;
  $('undo').onclick = () => { if (history.length) { draft = history.pop(); showDraft(); } };
  $('standard').onclick = () => commit(X.standardSetup());
  $('clear').onclick = () => commit(draft.filter(p => p.type === 'K'));
  $('mirror').onclick = () => commit(draft.map(p => ({ ...p, y: 9 - p.y, side: X.other(p.side) })));
  function preset(teams, type) {
    const pieces = X.standardSetup();
    for (const side of teams) for (const x of [0, 8])
      pieces.push({ side, type, x, y: side === 'r' ? 8 : 1, star: 1 });
    commit(pieces);
  }
  $('redCars').onclick = () => preset(['r'], 'R');
  $('blackCars').onclick = () => preset(['b'], 'R');
  $('horses').onclick = () => preset(['r', 'b'], 'H');
  $('export').onclick = () => {
    $('code').value = JSON.stringify(draft);
    $('code').select();
  };
  $('import').onclick = () => {
    try { commit(JSON.parse($('code').value)); }
    catch { $('pending').textContent = '无法读取阵型，请粘贴完整的 JSON 数组。'; }
  };

  function profile() { return $('mode').value === 'normal' ? '' : $('profile').value; }
  function preview() {
    if (!$('seed').value || !$('seed').checkValidity()) {
      $('pending').textContent = '种子需为 0 至 4294967295 的整数。';
      return false;
    }
    if (profile()) {
      const v = rules.ruleJitter(+$('seed').value, profile());
      $('pending').textContent = '下局　' + v.moveMs + ' ms/格 · 冷却 ×' + v.cdRatio +
        ' · 并发 ' + v.maxMov + ' · 装填 ' + v.reloadMs + ' ms · 弹速 ' + v.shotSpeed;
    } else $('pending').textContent = jittered ? '下局恢复默认的五项抖动参数。' :
      '固定规则 · 沿用下方实时参数，种子控制随机流。';
    return true;
  }
  $('profile').onchange = $('seed').oninput = preview;
  $('randomSeed').onclick = () => {
    $('seed').value = crypto.getRandomValues(new Uint32Array(1))[0];
    preview();
  };
  $('mode').onchange = () => {
    const mode = $('mode').value;
    $('custom').hidden = mode !== 'custom';
    $('profile').hidden = mode === 'normal';
    $('profile').options[0].disabled = mode === 'jitter';
    if (mode === 'jitter' && !profile()) $('profile').value = 'train';
    if (mode === 'normal') $('profile').value = '';
    if (mode === 'custom') showDraft();
    else {
      if (editing) {
        customGame = false;
        setEditing(false);
        X.newGame();
        G.running = false;
        $('activeRules').textContent = '标准阵型 · 待开局';
        syncUI();
      }
      preview();
    }
  };
  function start() {
    if (!preview()) { $('seed').reportValidity(); $('seed').focus(); return; }
    seed = +$('seed').value;
    const custom = $('mode').value === 'custom';
    customGame = custom;
    const kind = profile();
    if (kind) Object.assign(cfg, rules.ruleJitter(seed, kind));
    else if (jittered) for (const key of Object.keys(rules.JITTER)) cfg[key] = defaults[key];
    jittered = !!kind;
    syncInputs();
    setEditing(false);
    X.seedRng(seed);
    X.newGame(custom ? draft : undefined);
    G.running = !$('pausedStart').checked;
    for (const side of ['r', 'b']) attach(side);
    $('activeRules').textContent = (custom ? '不规则对抗' : '标准阵型') +
      ' · ' + ({ train: '训练档', exam: '正式档' }[kind] || '固定规则') + ' · 种子 ' + seed;
    X.logMsg($('activeRules').textContent + '　' + (sides.r || '人类') + ' vs ' + (sides.b || '人类'));
    syncUI();
    preview();
  }
  $('apply').onclick = () => globalThis.XiangqiApp.restart();
  return { start, sync, probe, paint, prepareBot, forceGap() { overrideGap = true; }, get editing() { return editing; } };
};
