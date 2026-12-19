/* ============================================================================
   即时象棋 RTS · 界面层
   ----------------------------------------------------------------------------
   只做三件事：把 DOM 事件翻译成引擎指令、把引擎钩子翻译成 DOM 更新、驱动主循环。
   所有规则逻辑都在 Engine 里；这里出现任何"判断这步能不能走"都是 bug。
   ========================================================================== */
(function (root) {
'use strict';

const X = root.Xiangqi;
const R = root.XiangqiRender;
if (!X || !R) throw new Error('index.html 必须先载入 engine/xiangqi.js 与 ui/render.js');

const {
  G, CONFIG, TYPE, NAME, BOND_TYPES, BOND_NAME, SIM_STEP,
  bonds, pickAt, movingCount, movingWeight, humanControls,
  newGame, seedRng, setSideBot, command, simulate,
  pieceName, sideName, BOTS, registerBot
} = X;

/* ---------------------- 外挂机器人（bots/ 下的文件） ----------------------
   引擎内置只注册了 random / greedy / heuristic 三个。
   其余基准（目前是 bots/baseline/hunter.js）用普通 <script> 加载，
   自己在 globalThis.XQ_BOTS 上登记，这里把它们搬进引擎的 BOTS 表。
   必须在下拉框填充之前做——下拉框就是按 Object.keys(BOTS) 生成的。 */
const BOT_LABEL = {
  random: 'random（旧基准·地板）',
  greedy: 'greedy（旧基准·分界线）',
  heuristic: 'heuristic（旧基准·最强）',
  hunter: 'hunter（新基准·天花板）'
};
for (const k in (root.XQ_BOTS || {})) {
  try { registerBot(k, root.XQ_BOTS[k]); } catch (e) { /* 坏掉的机器人不许拖垮界面 */ }
}

const { draw, setupCanvas, toGrid, cv } = R;

const $ = id => document.getElementById(id);
let lastBotWait = '', lab;
function restart() {
  acc = 0;
  lastTs = performance.now();
  if (lab) lab.start();
  else newGame();
}

/* ------------------------------- 钩子接线 -------------------------------- */
/* 引擎只管模拟，界面表现全靠这几个回调。批量对战时不装钩子 → 零开销。 */
X.setHooks({
  log(rec) {
    const el = $('log');
    if (!el) return;
    const line = document.createElement('div');
    line.textContent = `[${(rec.t / 1000).toFixed(1).padStart(5, ' ')}s] ${rec.msg}`;
    if (rec.cls) line.className = rec.cls;
    el.appendChild(line);
    while (el.childElementCount > 240) el.removeChild(el.firstChild);
    el.scrollTop = el.scrollHeight;
  },
  reset() {
    lastBotWait = '';
    const ov = $('overlay'); if (ov) ov.classList.remove('on');
    const lg = $('log'); if (lg) lg.textContent = '';
    syncUI();
  },
  end(e) {
    const title = $('ovTitle'), sub = $('ovSub'), ov = $('overlay');
    if (title) {
      title.textContent = e.winner === 'draw' ? '和棋' : sideName(e.winner) + '方胜';
      title.style.color = e.winner === 'r' ? '#b23a2e' : e.winner === 'b' ? '#2b2b30' : '#8a7b66';
    }
    if (sub) {
      const summary = `用时 ${(e.t / 1000).toFixed(1)} 秒 · ${e.captures.r + e.captures.b} 子阵亡`;
      sub.textContent = e.drawReason ? `${e.drawReason} · ${summary}` : summary;
    }
    if (ov) ov.classList.add('on');
    syncUI();
  },
  warn(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = typeof msg === 'string' ? msg : `${msg.side === 'r' ? '红' : '黑'}方机器人异常，详见对局日志`;
    el.classList.add('on');
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => el.classList.remove('on'), 1400);
  }
});
let _toastTimer = 0;

/* -------------------------------- 输入处理 -------------------------------- */
cv.addEventListener('pointermove', e => {
  const g = toGrid(e);
  G.hover = g;
  cv.style.cursor = g && !G.over ? 'pointer' : 'default';
});
cv.addEventListener('pointerleave', () => { G.hover = null; });

cv.addEventListener('contextmenu', e => {
  e.preventDefault();
  const g = toGrid(e);
  if (!g) return;
  if (lab?.editing) return lab.paint(g, true);
  const p = pickAt(g.x, g.y);
  if (p && p.queue.length) {
    p.queue.length = 0;
    X.logMsg(`已取消 ${sideName(p.side)}${pieceName(p)} 的队列`);
  }
});

cv.addEventListener('click', e => {
  if (G.over) return;
  const g = toGrid(e);
  if (!g) { G.sel = null; return; }
  if (lab?.editing) return lab.paint(g);
  const p = pickAt(g.x, g.y);
  const append = e.shiftKey || CONFIG.queueMode;

  if (G.sel == null) {
    if (p && humanControls(p.side)) G.sel = p.id;
    return;
  }
  const sel = G.byId.get(G.sel);
  if (!sel || !sel.alive) { G.sel = null; return; }

  if (p && p.side === sel.side && humanControls(p.side) && !append) {
    G.sel = p.id;
    return;
  }
  const ok = command(sel, g.x, g.y, append);
  if (ok && !append) G.sel = null;
});

document.addEventListener('keydown', e => {
  if ($('app')?.hidden) return;
  const tag = (e.target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (e.code === 'Space') { e.preventDefault(); togglePause(); }
  else if (e.key === 'Escape') G.sel = null;
  else if (e.key === 'c' || e.key === 'C') cleanQueues();
  else if (e.key === 'n' || e.key === 'N') restart();
});

function cleanQueues() {
  let n = 0;
  for (const p of G.pieces) if (p.alive && p.queue.length) { n += p.queue.length; p.queue.length = 0; }
  if (n) X.logMsg(`已清空 ${n} 条排队指令`);
}

function togglePause() {
  if (G.over || lab?.editing) return;
  G.running = !G.running;
  syncUI();
}

/* --------------------------------- 主循环 -------------------------------- */
let lastTs = (typeof performance !== 'undefined' ? performance.now() : 0);
let acc = 0;
function frame(ts) {
  const real = Math.min(200, ts - lastTs);
  lastTs = ts;
  if (G.running && !G.over) {
    acc += real * CONFIG.timeScale;
    let n = 0;
    while (acc >= SIM_STEP && n < 900) {
      simulate(SIM_STEP);
      acc -= SIM_STEP;
      n++;
      if (G.over) break;
    }
    if (n >= 900) acc = 0;
  } else acc = 0;
  // Rendering must not be able to stop the simulation loop. A draw/HUD bug
  // otherwise leaves both bots idle with no engine or bot error reported.
  try { draw(); } catch (e) {
    X.logMsg('画面渲染异常：' + String(e && e.message || e), 'w');
  }
  try { hudTick(); } catch (e) {
    X.logMsg('状态栏更新异常：' + String(e && e.message || e), 'w');
  }
  requestAnimationFrame(frame);
}

/* 每帧都在变的两个读数：计时 + 并发/存活数。渲染层只管画画，数字归界面层。 */
function hudTick() {
  const secs = (G.t / 1000).toFixed(G.running ? 1 : 2) + 's';
  const el = $('stT');
  if (el && el.textContent !== secs) el.textContent = secs;
  syncCounters();
  renderBonds();
  lab?.probe();
  syncMatchStatus();
}

/* -------------------------------- UI 绑定 -------------------------------- */
function syncCounters() {
  let r = 0, b = 0;
  for (const p of G.pieces) if (p.alive) (p.side === 'r' ? r++ : b++);
  const set = (id, v) => { const el = $(id); if (el && el.textContent !== String(v)) el.textContent = v; };
  set('stR', r); set('stB', b);
  /* 兵占 0.5，显示也要按权重，否则两只兵在走时界面上还是 0 个名额 */
  const cr = movingWeight('r'), cb = movingWeight('b');
  const fmt = v => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  const txt = `并发 ${fmt(Math.max(cr, cb))}/${CONFIG.maxMov}`;
  const cEl = $('stConc');
  if (cEl) {
    if (cEl.textContent !== txt) cEl.textContent = txt;
    cEl.classList.toggle('full', cr >= CONFIG.maxMov || cb >= CONFIG.maxMov);
  }
}

/* 羁绊状态条：只在状态变化时重绘 DOM */
let _bondSig = '';
function renderBonds() {
  const bar = $('bondBar');
  if (!bar) return;
  const br = bonds('r'), bb = bonds('b');
  const sig = BOND_TYPES.map(t => (br[t] ? '1' : '0') + (bb[t] ? '1' : '0')).join('');
  if (sig === _bondSig) return;
  _bondSig = sig;
  const chips = (b, cls) => {
    const on = BOND_TYPES.filter(t => b[t]);
    if (!on.length) return '<i class="bchip none">无</i>';
    return on.map(t => `<i class="bchip ${cls}">${BOND_NAME[t]}</i>`).join('');
  };
  bar.innerHTML = '<span>红</span>' + chips(br, 'r') +
                  '<span style="margin-left:8px">黑</span>' + chips(bb, 'b');
}

const BOT_WAIT_REASON = { empty: '未出招', rejected: '指令均未受理', error: '机器人异常' };

function syncMatchStatus() {
  const st = $('stState');
  if (!st) return;
  let status;
  if (lab?.editing) status = '摆棋中';
  else if (G.over) status = G.over === 'draw' ? '和棋' : `${sideName(G.over)}胜`;
  else if (!G.running) status = '已暂停';
  else {
    status = '进行中';
    let wait = '';
    const { r, b } = G.botTurns;
    if (r && b && BOT_WAIT_REASON[r.kind] && BOT_WAIT_REASON[b.kind] &&
        G.t - Math.max(r.since, b.since) >= 8000 &&
        !G.shots.length && !G.pieces.some(p => p.alive && p.moving)) {
      wait = r.kind === 'empty' && b.kind === 'empty' ? '双方未出招' :
        `红方${BOT_WAIT_REASON[r.kind]} · 黑方${BOT_WAIT_REASON[b.kind]}`;
      status = `${wait}（棋钟继续）`;
      if (wait !== lastBotWait) X.logMsg(status, 'w');
    }
    lastBotWait = wait;
  }
  if (st.textContent !== status) st.textContent = status;
}

function syncUI() {
  syncCounters();
  renderBonds();
  syncMatchStatus();
  const bp = $('btnPause'); if (bp) bp.textContent = G.running ? '暂停' : '继续';
  const setv = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  setv('vMove', (CONFIG.moveMs / 1000).toFixed(3) + 's');
  setv('vCD', CONFIG.cdRatio.toFixed(2));
  setv('vMax', CONFIG.maxMov);
  setv('vRel', (CONFIG.reloadMs / 1000).toFixed(3) + 's');
  setv('vAI', (CONFIG.aiGap / 1000).toFixed(1) + 's');
  setv('vFast', CONFIG.timeScale + '×');
  if (lab) return lab.sync();
  const br = $('botR'), bb = $('botB');
  if (br && br.value !== (SIDE_BOT_NAME.r || '')) br.value = SIDE_BOT_NAME.r || '';
  if (bb && bb.value !== (SIDE_BOT_NAME.b || '')) bb.value = SIDE_BOT_NAME.b || '';
}

const SIDE_BOT_NAME = { r: null, b: null };

function uiSetBot(side, name) {
  try {
    if (!setSideBot(side, name || null)) throw Error('选手不存在');
  } catch (error) {
    X.warn('选手加载失败 ' + error.message);
    syncUI();
    return;
  }
  G.sel = null;
  SIDE_BOT_NAME[side] = name || null;
  if (name) {
    lab?.prepareBot(side);
    X.logMsg(`${sideName(side)}方 交由机器人「${name}」接管`, 'g');
    G.nextTurn[side] = G.t + 300;
  } else {
    X.logMsg(`${sideName(side)}方 交回人类操作`);
  }
  syncUI();
}

function fillBotSelect(sel) {
  if (!sel) return;
  const opts = [['', '人类']].concat(Object.keys(BOTS).map(k => [k, BOT_LABEL[k] || (root.XQ_BOT_LABELS || {})[k] || k]));
  sel.innerHTML = '';
  for (const [v, label] of opts) {
    const o = document.createElement('option');
    o.value = v; o.textContent = label;
    sel.appendChild(o);
  }
}

/* -------------------------------- 兵种表 --------------------------------- */
function renderTypeTable() {
  const el = $('typeTbl');
  if (!el) return;
  const order = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  el.innerHTML =
    '<div class="tr hd"><span>子</span><span>移速</span><span>冷却</span><span>特性</span></div>' +
    order.map(t => {
      const d = TYPE[t];
      const dim = d.skill === '—' || d.skill.indexOf('预留') >= 0;
      return `<div class="tr"><b>${d.nm}</b>` +
        `<span>${d.spd.toFixed(2)}×</span>` +
        `<span>${d.cd.toFixed(2)}×</span>` +
        `<span class="sk${dim ? ' dim' : ''}">${d.skill}</span></div>`;
    }).join('');
}

/* --------------------------------- 启动 ---------------------------------- */
function boot() {
  setupCanvas();
  if (root.createMatchLab) {
    lab = root.createMatchLab(X, SIDE_BOT_NAME, BOT_LABEL, uiSetBot, syncUI, renderTypeTable);
  } else {
    fillBotSelect($('botR'));
    fillBotSelect($('botB'));
  }
  SIDE_BOT_NAME.r = null;
  SIDE_BOT_NAME.b = 'heuristic';
  G.bots.b = BOTS.heuristic({ side: 'b', interval: CONFIG.aiGap });

  $('botR').addEventListener('change', e => uiSetBot('r', e.target.value));
  $('botB').addEventListener('change', e => uiSetBot('b', e.target.value));

  $('btnNew').addEventListener('click', restart);
  $('btnPause').addEventListener('click', togglePause);
  $('btnClean').addEventListener('click', cleanQueues);
  $('ovBtn').addEventListener('click', restart);

  if (!lab) $('chkIntercept').addEventListener('change', e => { CONFIG.intercept = e.target.checked; });
  $('chkSmooth').addEventListener('change', e => { CONFIG.smooth = e.target.checked; });
  $('chkEase').addEventListener('change', e => { CONFIG.ease = e.target.checked; });
  $('chkQueue').addEventListener('change', e => { CONFIG.queueMode = e.target.checked; });
  $('chkEta').addEventListener('change', e => { CONFIG.showEta = e.target.checked; });
  /* 音效：浏览器要求 AudioContext 必须在用户手势里创建，所以第一次点击/按键解锁 */
  const AU = root.XiangqiAudio;
  if (AU) {
    const snd = $('chkSound');
    if (snd) {
      snd.checked = AU.enabled;
      snd.addEventListener('change', e => AU.toggle(e.target.checked));
    }
    const unlock = () => { AU.unlock(); };
    document.addEventListener('pointerdown', unlock, { once: true });
    document.addEventListener('keydown', unlock, { once: true });
  }
  $('selPolicy').addEventListener('change', e => { CONFIG.policy = e.target.value; });

  $('rngMove').addEventListener('input', e => { CONFIG.moveMs = +e.target.value; syncUI(); });
  $('rngCD').addEventListener('input', e => { CONFIG.cdRatio = +e.target.value; syncUI(); });
  $('rngMax').addEventListener('input', e => { CONFIG.maxMov = +e.target.value; syncUI(); });
  $('rngRel').addEventListener('input', e => { CONFIG.reloadMs = +e.target.value; syncUI(); });
  $('rngAI').addEventListener('input', e => {
    CONFIG.aiGap = +e.target.value;
    lab?.forceGap();
    for (const s of ['r', 'b']) if (G.bots[s]) G.bots[s].interval = CONFIG.aiGap;
    syncUI();
  });
  $('rngFast').addEventListener('input', e => {
    CONFIG.timeScale = [0.25, 0.5, 1, 2, 4, 8, 16, 32][+e.target.value];
    syncUI();
  });

  window.addEventListener('message', e => {
    if (e.source === window.parent && e.data === 'pause-game' && G.running) togglePause();
  });
  window.addEventListener('error', ev => X.logMsg('脚本错误：' + ev.message, 'k'));

  renderTypeTable();
  seedRng(1);
  restart();

  /* URL 参数：?auto=1 双方挂 AI 观战；?warm=30000 直接快进 30 秒 */
  if (typeof location !== 'undefined' && location.search) {
    const qs = new URLSearchParams(location.search);
    if (qs.get('auto')) {
      uiSetBot('r', 'heuristic');
      uiSetBot('b', 'heuristic');
      if ($('botR')) $('botR').value = 'heuristic';
      X.logMsg('自动演示：红黑双方均由 heuristic 接管', 'g');
    }
    const warm = +qs.get('warm') || 0;
    if (warm > 0) {
      const n = Math.ceil(warm / SIM_STEP);
      for (let i = 0; i < n && !G.over; i++) simulate(SIM_STEP);
      syncUI();
    }
  }

  lastTs = performance.now();
  requestAnimationFrame(frame);
}

root.XiangqiApp = { boot, restart, syncUI, uiSetBot, togglePause, cleanQueues, SIDE_BOT_NAME };

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
}
})(typeof globalThis !== 'undefined' ? globalThis : this);
