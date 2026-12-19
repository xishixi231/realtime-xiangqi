/* node desk/test-game.cjs  只读本机赛季数据，不启动正式比赛。 */
'use strict';
const assert = require('node:assert/strict');
const { boot } = require('../arena/runner/env');
const { collect, bundle } = require('../arena/tools/webbots');
const { ruleJitter } = require('../arena/runner/match');
const vm = require('node:vm');
const env = boot({ ui: false });
const { X, sandbox } = env;
const { G } = X;
const entries = collect();
assert.equal(new Set(entries.map(e => e.id)).size, entries.length);
vm.runInContext(bundle(entries), sandbox);
const el = id => sandbox.document.getElementById(id);
sandbox.Option = function (text, value) { this.text = text; this.value = value; };
for (const id of ['groupR', 'groupB', 'botR', 'botB', 'brush', 'profile', 'unit']) {
  const select = el(id);
  select.options = [];
  select.add = option => {
    if (!select.options.length) select.value = option.value;
    select.options.push(option);
  };
  select.replaceChildren = () => { select.options = []; };
  select.value = '';
}
el('profile').add(new sandbox.Option('固定规则', ''));
el('mode').value = 'normal';
el('seed').value = '42';
el('seed').checkValidity = () => true;
el('brushSide').value = 'r';
env.load('runner/jitter.js');
env.load('ui/render.js');
env.load('ui/lab.js');
env.load('ui/app.js');
const click = id => el(id).onclick();
const choose = (id, value) => { el(id).value = value; el(id).onchange(); };
assert.equal(G.pieces.length, 32);
assert.deepEqual(ruleJitter(42, 'exam'), { moveMs: 3817, cdRatio: 0.7, reloadMs: 3259, shotSpeed: 4.66, maxMov: 1 });
choose('mode', 'custom');
click('redCars');
assert.equal(G.pieces.filter(p => p.side === 'r' && p.type === 'R').length, 4);
assert.equal(G.pieces.length, 34);
assert.equal(G.running, false);
assert.equal(G.occ.size, G.pieces.length);
const current = G.pieces;
for (const invalid of [[], [...current, current[0]], [...current, { type:'H', side:'r', x:9, y:4 }]]) {
  assert.throws(() => X.newGame(invalid));
  assert.equal(G.pieces, current);
}
click('mirror');
assert.equal(G.pieces.filter(p => p.side === 'b' && p.type === 'R').length, 4);
click('undo');
choose('profile', 'exam');
el('pausedStart').checked = true;
click('apply');
for (const [k, v] of Object.entries(ruleJitter(42, 'exam'))) assert.equal(X.CONFIG[k], v);
click('step');
assert.equal(G.t, 40);
click('second');
assert.equal(G.t, 1040);
el('btnNew').dispatch('click');
assert.equal(G.pieces.length, 34);
assert.equal(G.t, 0);
choose('mode', 'normal');
click('apply');
assert.equal(G.pieces.length, 32);
assert.equal(X.CONFIG.moveMs, 5000);
// 关闭自动判和后越过两个时限，重开仍保留开关，吃将仍然判胜。
const autoDraw = el('autoDraw');
const toggleDraw = checked => {
  autoDraw.checked = checked;
  autoDraw.onchange({ target: autoDraw });
  for (const id of ['drawMs', 'maxMs']) assert.equal(el(id).disabled, !checked);
};
assert.equal(autoDraw.checked, true);
sandbox.XiangqiApp.uiSetBot('b', null);
toggleDraw(false);
for (let i = 0; i < 601; i++) click('second');
assert.equal(G.t, 601000);
assert.equal(G.over, null);
toggleDraw(true);
click('step');
assert.equal(G.over, 'draw');
toggleDraw(false);
click('apply');
assert.equal(autoDraw.checked, false);
X.newGame([
  { side: 'b', type: 'K', x: 4, y: 0 },
  { side: 'r', type: 'K', x: 4, y: 9 },
  { side: 'r', type: 'R', x: 4, y: 1 }
]);
assert.ok(X.command(X.pieceAt(4, 1), 4, 0, false));
for (let i = 0; i < 4; i++) click('second');
assert.equal(G.over, 'r');
click('resetRules');
assert.equal(autoDraw.checked, true);
choose('mode', 'custom');
click('horses');
for (const { id } of entries) {
  for (const side of ['r', 'b']) sandbox.XiangqiApp.uiSetBot(side, id);
  click('apply');
  for (const side of ['r', 'b']) assert.equal(sandbox.XiangqiApp.SIDE_BOT_NAME[side], id);
  assert.notEqual(G.bots.r, G.bots.b);
  for (const side of ['r', 'b']) G.nextTurn[side] = 0;
  click('step');
  assert.equal(G.botErrors.length, 0, id + ' ' + G.botErrors[0]?.msg);
  for (const side of ['r', 'b']) assert.ok(G.botTurns[side], id);
}
// 辅助仅用于不规则对抗。空指令选手用于区分原招和辅助指令。
const assist = el('activePlay');
assert.equal(assist.checked, false);
let view;
X.registerBot('testIdle', () => ({ interval: 200, onTurn(api) { view = api.cfg; return []; } }));
const setBot = sandbox.XiangqiApp.uiSetBot;
setBot('b', null);
setBot('r', 'testIdle');
const kings = X.standardSetup().filter(p => p.type === 'K');
function position(extra) {
  el('code').value = JSON.stringify([...kings, extra]);
  click('import');
  click('apply');
}
position({ side: 'r', type: 'R', x: 4, y: 1 });
const rook = X.pieceAt(4, 1);
toggleDraw(false);
click('second');
assert.equal(rook.moving, null);
assert.ok(view.maxMs > 700000 && view.drawMs > 700000);
assert.equal(X.CONFIG.drawMs, 90000);
assert.equal(X.CONFIG.maxMs, 600000);
toggleDraw(true);
assist.checked = true;
rook.cdEnd = G.t + 1500;
click('second');
assert.equal(view.drawMs, 90000);
assert.equal(rook.moving, null);
click('second');
assert.equal(rook.moving.to.y, 0);
assert.ok(G.log.some(e => e.msg.includes('积极出招·攻将')));
for (let i = 0; i < 3; i++) click('second');
assert.equal(G.over, 'r');
position({ side: 'r', type: 'R', x: 1, y: 6 });
for (let i = 0; i < 4; i++) click('second');
assert.ok(G.pieces.every(p => !p.moving));
click('second');
assert.ok(G.pieces.some(p => p.moving));
assert.ok(G.log.some(e => e.msg.includes('久停补招')));
assert.equal(G.bots.b, null);
choose('mode', 'normal');
click('apply');
for (let i = 0; i < 6; i++) click('second');
assert.ok(G.pieces.every(p => !p.moving));
assert.equal(el('assistRow').hidden, true);
choose('mode', 'custom');
for (const side of ['r', 'b']) {
  setBot(X.other(side), null);
  const target = side === 'r' ? 0 : 9;
  const y = side === 'r' ? 1 : 8;
  position({ side, type: 'R', x: 4, y });
  for (const { id } of entries) {
    click('apply');
    setBot(side, id);
    G.nextTurn[side] = 0;
    click('step');
    assert.equal(G.botErrors.length, 0, id);
    assert.equal(G.pieces.at(-1).moving?.to.y, target, id);
  }
}
console.log('阵型、重开、抖动、单步、判和时限与辅助开关通过。双边出招与贴将检查通过 ' + entries.length + ' 份。');
