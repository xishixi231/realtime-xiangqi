/* ============================================================================
   即时象棋 RTS · 引擎（纯逻辑，零 DOM）
   ----------------------------------------------------------------------------
   本文件是从 象棋8.html 拆出的确定性模拟内核。它不引用 window / document /
   performance / 定时器，因此可以在浏览器、Node、Web Worker、vm 沙箱里以完全相同
   的方式运行。渲染与交互在 ../ui/ 下，比赛与沙箱在 ../runner/ 下。

   不变式：
     · 固定步长 SIM_STEP = 40ms，同种子 + 同指令序列 ⇒ 逐帧完全相同的对局
     · 移动中的棋子不在任何格点上（不可被吃、不阻挡），落地才写回占位表
     · 冷却 = 每格用时 × CONFIG.cdRatio × 兵种倍率，兵种倍率受九宫羁绊影响
   ========================================================================== */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.Xiangqi = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
'use strict';

/* ---------------------------------- 基础 --------------------------------- */
const COLS = 9, ROWS = 10, TILE = 70, MARGIN = 50;
const BW = (COLS - 1) * TILE;
const BH = (ROWS - 1) * TILE;
const CW = MARGIN * 2 + BW;
const CH = MARGIN * 2 + BH;
const PIECE_R = 26;
const SIM_STEP = 40;

const NAME = {
  r: { K:'帅', A:'仕', E:'相', H:'马', R:'车', C:'炮', S:'兵' },
  b: { K:'将', A:'士', E:'象', H:'马', R:'车', C:'炮', S:'卒' }
};
const VALUE = { K: 100000, R: 900, C: 450, H: 400, E: 200, A: 200, S: 100 };

/* spd = 每格耗时倍率（越小越快）；cd = 冷却倍率 */
const TYPE = {
  R: { spd: 0.55, cd: 1.00, nm:'车', skill:'移速最快 · 羁绊 免并发' },
  H: { spd: 0.85, cd: 0.45, nm:'马', skill:'冷却极短 · 羁绊 车马对调' },
  C: { spd: 0.80, cd: 1.00, nm:'炮', skill:'虚影炮 · 羁绊 直射' },
  E: { spd: 1.00, cd: 1.20, nm:'象', skill:'合并升星 · 羁绊 疾行' },
  A: { spd: 1.05, cd: 1.00, nm:'士', skill:'— · 羁绊 替死' },
  K: { spd: 1.30, cd: 1.60, nm:'将', skill:'—' },
  S: { spd: 1.40, cd: 0.85, nm:'兵', skill:'—' }
};

const DIR = { r: -1, b: 1 };

/* ---- 象 · 合并升星 ----
   star 1 → 斜走 2 格（就是传统象）；不能过河
   star 2 → 斜走 3 格；可以过河
   star 3 → 斜走 4 格（每方只有 2 只象，实战一般到不了 3 星，代码保留）
   走法 = 沿 45° 滑行 n 格，路径上每个中间格点都必须为空。
   1 星时唯一中间点就是传统"象眼"，所以规则是它的自然推广。
   两只同星、同方的象走到同一格 → 合并，star+1，代价是少一只象。 */
const MAX_STAR = 3;
const eStep  = star => star + 1;
const eCross = p => p.star >= 2;
const canMerge = (a, b) =>
  !!a && !!b && a !== b && a.type === 'E' && b.type === 'E' &&
  a.side === b.side && a.star === b.star && a.star < MAX_STAR;
/* 象的斜向路径（不含起点与终点） */
function ePath(fx, fy, tx, ty) {
  const dx = Math.sign(tx - fx), dy = Math.sign(ty - fy);
  const n = Math.abs(tx - fx);
  const out = [];
  for (let k = 1; k < n; k++) out.push({ x: fx + dx * k, y: fy + dy * k });
  return out;
}
/* 升星后的子力价值：1 星 200 / 2 星 520 / 3 星 1200 */
const pieceValue = p =>
  VALUE[p.type] * (p.type === 'E' && p.star > 1 ? [0, 1, 2.6, 6.5][p.star] : 1);
const PALACE = { r: { x0:3, x1:5, y0:7, y1:9 }, b: { x0:3, x1:5, y0:0, y1:2 } };
const PADS = { r: [{x:1,y:7},{x:7,y:7}], b: [{x:1,y:2},{x:7,y:2}] };
const ORTHO = [[0,-1],[0,1],[-1,0],[1,0]];
const JUMPS = [[1,2],[2,1],[2,-1],[1,-2],[-1,-2],[-2,-1],[-2,1],[-1,2]];

/* ---------------------------------- 工具 --------------------------------- */
const K = (x, y) => x + ',' + y;
const inB = (x, y) => x >= 0 && x < COLS && y >= 0 && y < ROWS;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const md = (a, b, c, d) => Math.abs(a - c) + Math.abs(b - d);
const easeIO = t => (t < .5 ? 4*t*t*t : 1 - Math.pow(-2*t + 2, 3) / 2);
const gridPx = (x, y) => [MARGIN + x * TILE, MARGIN + y * TILE];
const crossed = (side, y) => (side === 'r' ? y <= 4 : y >= 5);
const inPalace = (side, x, y) => {
  const p = PALACE[side];
  return x >= p.x0 && x <= p.x1 && y >= p.y0 && y <= p.y1;
};
const other = s => (s === 'r' ? 'b' : 'r');
const sideName = s => (s === 'r' ? '红' : s === 'b' ? '黑' : '和');
const pieceName = p => NAME[p.side][p.type];

/* ------------------------------ 确定性随机数 ----------------------------- */
let _seed = 1;
/* 机器人专用随机流：与引擎的 rnd() 分离，机器人多抽几次不会扰动引擎自己的随机序列，
   但仍然是确定性的（同种子同结果）。 */
let _localSeed = { r: 1, b: 1 };
function seedRng(v) {
  _seed = (v >>> 0) || 1;
  _localSeed = { r: _seed, b: (_seed ^ 0x9E3779B9) >>> 0 || 1 };
}
function localRnd(side) {
  let t = (_localSeed[side] = (_localSeed[side] + 0x6D2B79F5) >>> 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function rnd() {
  _seed = (_seed + 0x6D2B79F5) >>> 0;
  let t = _seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function between(fx, fy, tx, ty) {
  const out = [];
  if (fx === tx) { const s = Math.sign(ty - fy); for (let y = fy + s; y !== ty; y += s) out.push({ x: fx, y }); }
  else if (fy === ty) { const s = Math.sign(tx - fx); for (let x = fx + s; x !== tx; x += s) out.push({ x, y: fy }); }
  return out;
}
function pathTo(fx, fy, tx, ty) {
  const out = [];
  if (fx === tx) { const s = Math.sign(ty - fy); for (let y = fy + s; ; y += s) { out.push({ x: fx, y }); if (y === ty) break; } }
  else if (fy === ty) { const s = Math.sign(tx - fx); for (let x = fx + s; ; x += s) { out.push({ x, y: fy }); if (x === tx) break; } }
  return out;
}
function horseLegOf(fx, fy, tx, ty) {
  const dx = tx - fx, dy = ty - fy, ax = Math.abs(dx), ay = Math.abs(dy);
  if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return null;
  return ax === 1 ? { x: fx, y: fy + Math.sign(dy) } : { x: fx + Math.sign(dx), y: fy };
}
function elephantEyeOf(fx, fy, tx, ty) {
  const dx = tx - fx, dy = ty - fy;
  if (Math.abs(dx) !== 2 || Math.abs(dy) !== 2) return null;
  return { x: fx + dx / 2, y: fy + dy / 2 };
}

/* --------------------------------- 配置 ---------------------------------- */
const CONFIG = {
  moveMs:   5000,
  cdRatio:  0.8,
  maxMov:   3,
  reloadMs: 3000,
  shotSpeed: 2.5,
  intercept: true,
  policy:   'later',
  /* 对撞后赢的一方是否原地刹停（默认关 = 旧行为：赢家继续飞到目标）。
     打开后，拦截方拼着死也能把对手挡在路上——"用子换时间"才有意义。 */
  clashStop: false,
  /* 「车·免并发」是否生效（默认 true）。做成开关只为做单变量实验：
     关掉之后九宫里的车也要占并发名额，用来量这条羁绊到底值多少。 */
  bondRFree: true,
  smooth:   true,
  ease:     true,
  showEta:  true,
  queueMode:false,
  timeScale:1,
  aiGap:    1000,
  autoDraw: true,
  drawMs:   90000,
  maxMs:    600000,
  bondESpd: 0.70,      // 将/对象羁绊：象在九宫时的移速倍率（1 星基准值）
  /* 象羁绊的移速倍率，按**九宫里那只象的星级**取（下标 = 星级）：
     升星之后羁绊也跟着变强，这样"双象汇合"付出少一只象的代价才值。
     0.70 → 0.58 → 0.42，每升一星快一档。 */
  bondESpdByStar: [0.70, 0.70, 0.58, 0.42],
  /* 双象汇合的时间窗：两只象的落地时刻相差不超过这个毫秒数才算"同时到达"。
     给到 600ms（一个半节拍）—— 定得太死几乎没人能凑上，定得太松等于不要求同时。 */
  mergeWindow: 600,
  eMax:     4,         // 每方象数上限（由「将」补位，见 updateSpawn）
  eSpawnMs: 12000,     // 象离开象位后，原位补一只象所需时间
  /* 基础兵种表（只读数据，给机器人算行军时间用）。
     放在 CONFIG 上是刻意的：`api.cfg` 是机器人唯一稳定拿得到的只读快照，
     而 `api.rate(type)` 给的是**自己这一方**羁绊修正后的倍率，
     拿它去估敌人的行军速度会在「车马对调」生效时全错。
     机器人要的是"这个兵种本来多快"，那就把原始表给它。 */
  types: TYPE,
  verbose:  true
};

const G = {
  t: 0, running: true, over: null, seq: 1,
  pieces: [], byId: new Map(), occ: new Map(),
  events: [], shots: [], fx: [],
  sel: null, hover: null,
  nextId: 1, nextShot: 1,
  captured: { r: 0, b: 0 },
  lastCapT: 0,
  nextTurn: { r: 0, b: 0 },
  steps: 0,
  spawnT: { r: [0, 0], b: [0, 0] },   // 两个象位的补位计时
  bots: { r: null, b: null },
  botTurns: { r: null, b: null },
  botErrors: [],
  log: []            // 最近 400 条日志（无头模式下为空）
};
/* ------------------------------ 日志与钩子 ------------------------------- */
/* 引擎不碰 DOM。所有界面相关动作通过钩子转交给调用方（ui/app.js 或测试桩）。
   G.log 是一份环形日志，无头模式下 verbose:false 时不产生任何记录。 */
const HOOKS = { log: null, reset: null, end: null, sync: null, warn: null, event: null };

function setHooks(h) {
  for (const k in HOOKS) HOOKS[k] = null;
  if (h) for (const k in h) if (k in HOOKS) HOOKS[k] = h[k];
}
function hook(name, arg) {
  const fn = HOOKS[name];
  if (fn) { try { fn(arg); } catch (e) { /* 界面钩子异常不得污染模拟 */ } }
}

function logMsg(msg, cls) {
  if (!CONFIG.verbose) return;
  const rec = { t: G.t, msg, cls: cls || '' };
  G.log.push(rec);
  if (G.log.length > 400) G.log.shift();
  hook('log', rec);
}

function warn(msg) { logMsg(msg, 'w'); hook('warn', msg); }

/* ================================ 开局 =================================== */
function standardSetup() {
  const pieces = [];
  const put = (side, type, x, y) => pieces.push({ side, type, x, y, star: 1 });
  ['R','H','E','A','K','A','E','H','R'].forEach((t, x) => put('b', t, x, 0));
  put('b','C',1,2); put('b','C',7,2);
  [0,2,4,6,8].forEach(x => put('b','S',x,3));
  ['R','H','E','A','K','A','E','H','R'].forEach((t, x) => put('r', t, x, 9));
  put('r','C',1,7); put('r','C',7,7);
  [0,2,4,6,8].forEach(x => put('r','S',x,6));

  return pieces;
}

function validateSetup(pieces) {
  if (!Array.isArray(pieces) || pieces.length > COLS * ROWS) throw Error('棋子列表无效');
  const used = new Set(), kings = { r: 0, b: 0 };
  for (const { side, type, x, y, star = 1 } of pieces) {
    if ((side !== 'r' && side !== 'b') || typeof type !== 'string' || !Object.hasOwn(TYPE, type))
      throw Error('未知阵营或兵种');
    if (!Number.isInteger(x) || !Number.isInteger(y) || !inB(x, y) || used.has(K(x, y)))
      throw Error('棋子重叠或超出棋盘');
    if (!Number.isInteger(star) || star < 1 || star > (type === 'E' ? MAX_STAR : 1))
      throw Error('仅象可设置 1 至 3 星');
    if (type === 'K') {
      if (!inPalace(side, x, y)) throw Error('将帅须在己方九宫内');
      kings[side]++;
    }
    used.add(K(x, y));
  }
  if (kings.r !== 1 || kings.b !== 1) throw Error('双方各需要一位将帅');
}

function newGame(setup = standardSetup()) {
  validateSetup(setup);
  G.t = 0; G.running = true; G.over = null; G.seq = 1;
  G.pieces = []; G.byId = new Map(); G.occ = new Map();
  G.events = []; G.shots = []; G.fx = [];
  G.sel = null; G.hover = null; G.nextId = 1; G.nextShot = 1;
  G.captured = { r: 0, b: 0 };
  G.lastCapT = 0; G.steps = 0;
  G.nextTurn = { r: 600, b: 600 };
  G.botTurns = { r: null, b: null };
  G.botErrors = [];
  G.spawnT = { r: [0, 0], b: [0, 0] };

  const put = (side, type, x, y, star = 1) => {
    const p = {
      id: G.nextId++, side, type, x, y,
      alive: true, queue: [], moving: null,
      cdStart: -1e9, cdEnd: -1e9,
      ammo: type === 'C', reload: 0, busyShot: false,
      waitSince: -1,
      star,
      home: { x, y },        // 象位 / 兵的出生点：补象与复活都靠它
      deadAt: -1,            // 阵亡时刻（兵用来算复活倒计时）
      revives: 0             // 已经复活过几次（决定下次的等待时长）
    };
    G.pieces.push(p); G.byId.set(p.id, p); G.occ.set(K(x, y), p.id);
  };
  for (const p of setup) put(p.side, p.type, p.x, p.y, p.star);

  G.log.length = 0;
  logMsg('开新局。移动中的棋子不可被吃——只有静止的棋子可被吃，冷却期是唯一破绽。', 'k');
  logMsg('兵种差异：车 0.55× 用时 · 马 0.45× 冷却 · 兵 1.40× 用时 · 将 1.30× 用时。');
  hook('reset', null);
}

/* ================================ 基础查询 =============================== */
const pieceAt = (x, y) => { const id = G.occ.get(K(x, y)); return id ? G.byId.get(id) : null; };
const pickAt = (x, y) => {
  const a = pieceAt(x, y);
  if (a) return a;
  for (const p of G.pieces) {
    if (p.alive && p.moving && p.moving.from.x === x && p.moving.from.y === y) return p;
  }
  return null;
};
const movingCount = side => {
  let n = 0;
  for (const p of G.pieces) {
    if (!p.alive || !p.moving || p.side !== side) continue;
    if (p.moving.freeSlot) continue;          // 从九宫出发的车不占名额
    n++;
  }
  return n;
};

/* 并发占用要按"权重"算，不能按"只数"算。
   兵一只占 0.5，所以两只兵才顶一个名额；如果先把只数加起来再除以二取整，
   单独一只兵就会被算成 0——等于免费。
   excludeId：判断"这一只能不能起步"时要先把自己排除，否则它已在走时会被算两次。 */
const movingWeight = (side, excludeId) => {
  let w = 0;
  for (const p of G.pieces) {
    if (!p.alive || !p.moving || p.side !== side) continue;
    if (p.moving.freeSlot) continue;
    if (excludeId != null && p.id === excludeId) continue;
    w += p.type === 'S' ? 0.5 : 1;
  }
  return w;
};
const moveCost = p => (p.type === 'S' ? 0.5 : 1);
const isPad = (p, x, y) => PADS[p.side].some(s => s.x === x && s.y === y);

/* ============================== 将 · 九宫羁绊 =============================
   条件：该类棋子「静止在己方九宫内」。士的走法本身被限制在九宫，所以
   「将对士」只要有士活着就成立（相当于将开局有 3 条命）。
   兵进不了己方九宫（不能后退：红兵出生 y=6，而红方九宫 y≥7），本轮不做兵羁绊。

   —— 将对士：将受致命伤时，最近的士代死（每只士只能替一次）
   —— 将对象：象移速 1.00 → bondESpd(0.70)
   —— 将对车：从九宫出发的车，启动时不占并发名额
   —— 将对马：整方「车马倍率对调」——马变最快，车变冷却最短
   —— 将对炮：该方所有炮获得「直射」，打直线第一个敌子不必隔子
*/
const BOND_TYPES = ['A', 'E', 'R', 'H', 'C'];
const BOND_NAME = {
  A: '士·替死', E: '象·疾行', R: '车·免并发', H: '马·车马对调', C: '炮·直射'
};

function calcBonds(side) {
  const on = { A: false, E: false, R: false, H: false, C: false, EStar: 0 };
  for (const p of G.pieces) {
    if (!p.alive || p.side !== side || p.moving) continue;
    if (!(p.type in on)) continue;
    if (inPalace(side, p.x, p.y)) {
      if (p.type === 'R' && !CONFIG.bondRFree) continue;
      on[p.type] = true;
      /* 记下九宫里象的最高星级：羁绊强度随星级走 */
      if (p.type === 'E' && p.star > on.EStar) on.EStar = p.star;
    }
  }
  return on;
}
function bonds(side) { return calcBonds(side); }

/* 羁绊生效后的实际倍率（车马对调会改写整方，所以必须走这里取） */
function effType(type, side) {
  /* 只有车/马/象会被羁绊改倍率，其余直接返回，省掉一次全盘扫描 */
  if (type !== 'R' && type !== 'H' && type !== 'E') return TYPE[type];
  const b = bonds(side);
  if (b.H) {
    if (type === 'R') return { spd: TYPE.H.spd, cd: TYPE.H.cd };
    if (type === 'H') return { spd: TYPE.R.spd, cd: TYPE.R.cd };
  }
  if (type === 'E' && b.E) {
    /* 羁绊强度取九宫内最高象星级。 */
    const st = Math.max(1, Math.min(MAX_STAR, b.EStar || 1));
    const arr = CONFIG.bondESpdByStar;
    const mult = arr && arr[st] != null ? arr[st] : CONFIG.bondESpd;
    return { spd: mult, cd: TYPE.E.cd };
  }
  return TYPE[type];
}

/* 「车·免并发」：这只车此刻能不能不占名额（要看它出发时在不在九宫） */
function freeMover(p) {
  if (!CONFIG.bondRFree || !p || p.type !== 'R') return false;
  const b = p.moving ? p.moving.from : p;
  if (!inPalace(p.side, b.x, b.y)) return false;
  return bonds(p.side).R;
}
const legDur = p => CONFIG.moveMs * effType(p.type, p.side).spd;
const cdFor = p => CONFIG.moveMs * CONFIG.cdRatio * effType(p.type, p.side).cd;
const humanControls = side => !G.bots[side];

/* ================================ 目标生成 =============================== */
function genTargets(p, from) {
  const fx = from.x, fy = from.y;
  const out = [];
  const add = (x, y, kind) => { if (inB(x, y)) out.push({ x, y, kind }); };
  const at = (x, y) => pieceAt(x, y);

  switch (p.type) {
    case 'R':
      for (const [dx, dy] of ORTHO) {
        let x = fx + dx, y = fy + dy;
        while (inB(x, y)) {
          const o = at(x, y);
          if (!o) { add(x, y, 'move'); x += dx; y += dy; continue; }
          if (o.side !== p.side) add(x, y, 'cap');
          break;
        }
      }
      break;
    case 'C': {
      /* 「炮·直射」羁绊：直线上的第一个敌子可以直接打，不必隔子（仍需弹药） */
      const direct = bonds(p.side).C;
      for (const [dx, dy] of ORTHO) {
        let x = fx + dx, y = fy + dy, screen = false;
        while (inB(x, y)) {
          const o = at(x, y);
          if (!screen) {
            if (!o) add(x, y, 'move');
            else {
              if (direct && o.side !== p.side) add(x, y, 'shoot');
              screen = true;
            }
          } else if (o) {
            if (o.side !== p.side) add(x, y, 'fire');
            break;
          }
          x += dx; y += dy;
        }
      }
      break;
    }
    case 'H':
      for (const [dx, dy] of JUMPS) {
        const x = fx + dx, y = fy + dy;
        if (!inB(x, y)) continue;
        const leg = horseLegOf(fx, fy, x, y);
        if (!leg || (leg.x === fx && leg.y === fy)) continue;
        if (at(leg.x, leg.y)) continue;
        const o = at(x, y);
        if (!o) add(x, y, 'move');
        else if (o.side !== p.side) add(x, y, 'cap');
      }
      break;
    case 'E': {
      /* 沿 45° 滑行 n 格（n = star+1），路径上每个中间格都必须空 */
      const n = eStep(p.star);
      for (const dx of [-1, 1]) for (const dy of [-1, 1]) {
        let blocked = false;
        for (let k = 1; k < n; k++) {
          const mx = fx + dx * k, my = fy + dy * k;
          if (!inB(mx, my) || at(mx, my)) { blocked = true; break; }
        }
        if (blocked) continue;
        const x = fx + dx * n, y = fy + dy * n;
        if (!inB(x, y)) continue;
        if (!eCross(p) && (p.side === 'r' ? y < 5 : y > 4)) continue;  // 只有 2 星起能过河
        const o = at(x, y);
        if (!o) add(x, y, 'move');
        else if (o.side !== p.side) add(x, y, 'cap');
        /* 友军象不再作为合并目标：升星改成"双象同时飞进同一空格"，
           见 onLegEnd 里的双向奔赴判定。踩到站着的同伴身上不算了。 */
      }
      break;
    }
    case 'A':
      for (const dx of [-1, 1]) for (const dy of [-1, 1]) {
        const x = fx + dx, y = fy + dy;
        if (!inPalace(p.side, x, y)) continue;
        const o = at(x, y);
        if (!o) add(x, y, 'move');
        else if (o.side !== p.side) add(x, y, 'cap');
      }
      break;
    case 'K':
      for (const [dx, dy] of ORTHO) {
        const x = fx + dx, y = fy + dy;
        if (!inPalace(p.side, x, y)) continue;
        const o = at(x, y);
        if (!o) add(x, y, 'move');
        else if (o.side !== p.side) add(x, y, 'cap');
      }
      break;
    case 'S': {
      /* turned 是单向状态；掉头后即使返回己方半场，也保留横走能力。 */
      const d = p.turned ? -DIR[p.side] : DIR[p.side];
      const cand = [[0, d]];
      if (crossed(p.side, fy) || p.turned) cand.push([1, 0], [-1, 0]);
      for (const [dx, dy] of cand) {
        const x = fx + dx, y = fy + dy;
        if (!inB(x, y)) continue;
        const o = at(x, y);
        if (!o) add(x, y, 'move');
        else if (o.side !== p.side) add(x, y, 'cap');
      }
      break;
    }
  }
  return out;
}

/* ================================ 指令与队列 ============================= */
function lastAnchor(p) {
  for (let i = p.queue.length - 1; i >= 0; i--) {
    const c = p.queue[i];
    if (c.legs && c.legs.length) return { ...c.legs[c.legs.length - 1].to };
  }
  if (p.moving) return { ...p.moving.to };
  return { x: p.x, y: p.y };
}

function command(p, tx, ty, append, silent) {
  if (!p || !p.alive || G.over) return false;
  if (!silent && !humanControls(p.side)) return false;

  const anchor = lastAnchor(p);
  if (tx === anchor.x && ty === anchor.y) return false;

  const target = genTargets(p, anchor).find(t => t.x === tx && t.y === ty);
  if (!target) { if (!silent) warn('该位置不可到达'); return false; }

  if (!append) p.queue.length = 0;

  if (target.kind === 'fire' || target.kind === 'shoot') {
    if (!p.ammo) { if (!silent) warn('炮无弹药：静止等待装填，回开局炮位加速'); return false; }
    p.queue.push({
      kind: 'SHOT', legs: [], idx: 0, to: { x: tx, y: ty },
      direct: target.kind === 'shoot'
    });
  } else {
    const legs = [];
    const d = legDur(p);
    if (p.type === 'R' || p.type === 'C') {
      for (const sq of pathTo(anchor.x, anchor.y, tx, ty)) legs.push({ to: sq, dur: d });
    } else if (p.type === 'H') {
      const leg = horseLegOf(anchor.x, anchor.y, tx, ty);
      legs.push({ to: { ...leg }, dur: d });
      legs.push({ to: { x: tx, y: ty }, dur: d });
    } else if (p.type === 'E') {
      /* 象是单腿斜滑：把中间格作为 path 记录，飞行途中仍然校验 */
      const n = Math.abs(tx - anchor.x);
      legs.push({ to: { x: tx, y: ty }, path: ePath(anchor.x, anchor.y, tx, ty), dur: d * n });
    } else {
      legs.push({ to: { x: tx, y: ty }, dur: d });
    }
    p.queue.push({ kind: 'LINE', legs, idx: 0 });
  }

  if (p.queue.length > 8) p.queue.length = 8;
  if (!silent && G.t < p.cdEnd) logMsg(`${sideName(p.side)}${pieceName(p)} 冷却中，已排入队列`, 'w');
  pump(p);
  return true;
}

function checkLeg(p, leg) {
  const eta = G.t + leg.dur;
  if (leg.via) {
    const v = G.occ.get(K(leg.via.x, leg.via.y));
    if (v && v !== p.id) return false;
  }
  if (leg.path) for (const sq of leg.path) {
    const v = G.occ.get(K(sq.x, sq.y));
    if (v && v !== p.id) return false;
  }
  const dk = K(leg.to.x, leg.to.y);
  const oid = G.occ.get(dk);
  if (oid && oid !== p.id) {
    const o = G.byId.get(oid);
    /* 落点是友军：只有"同星同方象合并"才允许踩上去 */
    if (o && o.alive && o.side === p.side && !canMerge(p, o)) return false;
  }
  for (const q of G.pieces) {
    if (!q.alive || q.id === p.id || !q.moving || q.side !== p.side) continue;
    if (q.moving.to.x !== leg.to.x || q.moving.to.y !== leg.to.y) continue;
    /* 双象汇合是**唯一**允许"同方两子飞向同一格"的情况：
       同为象、同星级、且落地时刻差在窗口内，才放行。 */
    if (p.type === 'E' && q.type === 'E' && canMerge(p, q) &&
        Math.abs(q.moving.t1 - eta) <= CONFIG.mergeWindow) continue;
    if (q.moving.t1 <= eta) return false;
  }
  return true;
}

function pump(p) {
  if (!p.alive || p.moving || p.busyShot || G.over) return;
  if (!p.queue.length) return;
  if (G.t < p.cdEnd) return;
  /* 「车·免并发」的子不受名额限制，否则它在满额时永远动不了。
     兵按 0.5 计：只要"已占 + 0.5"不超过上限就能走，两只兵正好占满一格。 */
  if (!freeMover(p) && movingWeight(p.side, p.id) + moveCost(p) > CONFIG.maxMov + 1e-9) return;

  const cmd = p.queue[0];

  if (cmd.kind === 'SHOT') {
    if (!p.ammo) { p.queue.shift(); return; }
    doFire(p, cmd.to, !!cmd.direct);
    return;
  }

  const leg = cmd.legs[cmd.idx];
  if (!leg) { p.queue.shift(); startCd(p); return pump(p); }

  if (!checkLeg(p, leg)) {
    if (p.waitSince < 0) p.waitSince = G.t;
    const limit = Math.max(4000, CONFIG.moveMs * 1.6);
    if (G.t - p.waitSince > limit) {
      p.waitSince = -1;
      abortCommand(p, '路径被己方堵死，指令取消');
    }
    return;
  }
  p.waitSince = -1;
  startLeg(p, leg, cmd);
}

function startCd(p) { p.cdStart = G.t; p.cdEnd = G.t + cdFor(p); }

function abortCommand(p, msg) {
  const cmd = p.queue[0];
  if (cmd) p.queue.shift();
  p.moving = null;
  G.occ.set(K(p.x, p.y), p.id);
  p.cdStart = G.t; p.cdEnd = G.t + Math.min(800, cdFor(p));
  if (msg) logMsg(msg, 'w');
  pump(p);
}

/* ================================ 单步执行 =============================== */
function startLeg(p, leg, cmd) {
  const t1 = G.t + leg.dur;
  if (G.occ.get(K(p.x, p.y)) === p.id) G.occ.delete(K(p.x, p.y));
  p.moving = {
    from: { x: p.x, y: p.y },
    to:   { x: leg.to.x, y: leg.to.y },
    via:  leg.via ? { x: leg.via.x, y: leg.via.y } : null,
    t0: G.t, t1, cmd,
    freeSlot: false
  };
  /* 将对车：从九宫出发的车不占并发名额（在出发那一刻定型） */
  if (CONFIG.bondRFree && p.type === 'R' && inPalace(p.side, p.moving.from.x, p.moving.from.y) && bonds(p.side).R) {
    p.moving.freeSlot = true;
  }
  if (CONFIG.intercept) detectClash(p, leg.dur);
  pushEvent({ t: t1, type: 'LEG_END', pieceId: p.id, to: { x: leg.to.x, y: leg.to.y } });
}

/* 真实相遇点：解 (t-t0a)/da + (t-t0b)/db = 1 */
function detectClash(p, da) {
  const m = p.moving;
  for (const q of G.pieces) {
    if (!q.alive || q.side === p.side || !q.moving) continue;
    const o = q.moving;
    if (o.from.x !== m.to.x || o.from.y !== m.to.y) continue;
    if (o.to.x !== m.from.x || o.to.y !== m.from.y) continue;
    const db = o.t1 - o.t0;
    const hitT = (1 + m.t0 / da + o.t0 / db) / (1 / da + 1 / db);
    if (hitT <= Math.max(m.t0, o.t0) || hitT >= Math.min(m.t1, o.t1)) continue;

    let winnerId = null, loserId = null;
    if (CONFIG.policy === 'both') {
      winnerId = 'both';
    } else {
      /* 同 t0（两边同时出发）→ 同归于尽。
         以前这里的兜底是"id 小者胜"，而棋子是红方先创建的、id 永远更小，
         于是**每一次同时对撞都判红方赢**。这就是那个"即时象棋里的先手优势"：
         实测同一份程序自战，红方 100%、8/8 与 96/96，不管换哪个 bot。
         即时对局里双方同时出发是常态，所以这条兜底决定了整局的天平。 */
      if (CONFIG.policy === 'earlier') {
        winnerId = m.t0 < o.t0 ? p.id : o.t0 < m.t0 ? q.id : 'both';
      } else {
        winnerId = m.t0 > o.t0 ? p.id : o.t0 > m.t0 ? q.id : 'both';
      }
    }
    if (winnerId !== 'both') loserId = winnerId === p.id ? q.id : p.id;

    const pair = p.id < q.id ? p.id + ':' + q.id : q.id + ':' + p.id;
    if (G.events.some(e => e.type === 'CLASH' && e.pair === pair)) continue;
    pushEvent({ t: hitT, type: 'CLASH', winnerId, loserId, pair, a: p.id, b: q.id });
  }
}

function pushEvent(ev) {
  ev.seq = G.seq++;
  const evs = G.events;
  let i = evs.length;
  while (i > 0 && evs[i - 1].t > ev.t) i--;
  evs.splice(i, 0, ev);
}

/* ============================== 命中/吃子/阵亡 =========================== */
/* 将对士：找最近的存活士来代死（同距离取 id 小的，保证确定性） */
function findShield(side, x, y) {
  let best = null, bd = Infinity;
  for (const q of G.pieces) {
    if (!q.alive || q.side !== side || q.type !== 'A') continue;
    const d = md(q.x, q.y, x, y);
    if (d < bd || (d === bd && best && q.id < best.id)) { bd = d; best = q; }
  }
  return best;
}

/* 棋子消失（阵亡/被合并）时清掉它的未决事件——但**不能清 SHOT_END**。
   炮弹出膛之后就是一颗独立的飞行物：炮手死在弹道上，弹照样会落地开火。
   早先这里无条件按 pieceId 过滤，于是"炮死了 → SHOT_END 被删 → onShotEnd 永不执行
   → G.shots 里那颗弹永远不会被删除"，渲染层每帧照画，棋盘上就钉着一颗
   深色圆点 + 外圈虚线的幽灵炮弹（玩家截图里的那个）。
   判据与回归探针见 tools/shotprobe.js。 */
function dropEventsOf(id) {
  G.events = G.events.filter(e =>
    e.type === 'SHOT_END' ? true :           /* 弹已出膛，与炮手生死无关 */
      e.pieceId !== id && e.loserId !== id && e.a !== id && e.b !== id);
}

/* 返回"实际死掉的那一个"：如果触发士代死，返回的是士，而不是受伤的将 */
function killPiece(p, noSub) {
  if (!p || !p.alive) return null;

  if (p.type === 'K' && !noSub && bonds(p.side).A) {
    const sub = findShield(p.side, p.x, p.y);
    if (sub) {
      const sx = sub.x, sy = sub.y;
      /* 将陨落 → 直接在士的位置转生，原格空出来让攻击者站 */
      if (G.occ.get(K(p.x, p.y)) === p.id) G.occ.delete(K(p.x, p.y));
      addFx('rebirth', p.x, p.y, p.side);
      logMsg(`${sideName(p.side)}将 陨落，在士的位置 (${sx},${sy}) 转生`, 'w');
      killPiece(sub, true);            // 士替死
      p.x = sx; p.y = sy;
      G.occ.set(K(sx, sy), p.id);
      addFx('rebirth', sx, sy, p.side);
      return sub;
    }
  }

  p.alive = false;
  p.queue.length = 0;
  p.moving = null;
  p.busyShot = false;
  if (p.type === 'S') p.deadAt = G.t;    // 兵：开始复活倒计时
  if (G.occ.get(K(p.x, p.y)) === p.id) G.occ.delete(K(p.x, p.y));
  dropEventsOf(p.id);
  G.captured[p.side]++;
  G.lastCapT = G.t;
  checkOver();
  return p;
}

/* 吃掉 victim；将位被攻破时会转生，攻击者可以直接占据原格（返回 true） */
function capture(attacker, victim) {
  const died = killPiece(victim);
  if (died && died !== victim) {
    logMsg(`${sideName(attacker.side)}${pieceName(attacker)} 攻破将位，但${sideName(victim.side)}将已转生`, 'k');
    return true;
  }
  addFx('burst', victim.x, victim.y, victim.side);
  /* 带上坐标：复盘时"谁吃了谁"远远不够，还得知道在哪一格吃的。
     （tools/why.js 就是靠这行定位凶手的射击几何。） */
  logMsg(`${sideName(attacker.side)}${pieceName(attacker)} 吃掉 ${sideName(victim.side)}${pieceName(victim)}` +
    `（${victim.x},${victim.y}）`, 'k');
  return true;
}

function checkOver() {
  if (G.over) return;
  const kr = G.pieces.find(p => p.alive && p.side === 'r' && p.type === 'K');
  const kb = G.pieces.find(p => p.alive && p.side === 'b' && p.type === 'K');
  if (kr && kb) return;
  endGame(kr ? 'r' : 'b');
}

function endGame(winner, drawReason) {
  if (G.over) return;
  G.over = winner || 'draw';
  G.running = false;
  G.sel = null;
  /* 残局定格的画面上不留飞行物：handleEvent 在 G.over 之后直接返回，
     在飞的弹再也没人结算，会以"半途的炮弹"永久挂在最后一帧上。 */
  G.shots.length = 0;
  G.events.length = 0;
  if (winner) logMsg(`对局结束：${sideName(winner)}方胜`, 'k');
  else logMsg(drawReason ? `对局结束：和棋（${drawReason}）` : '对局结束：和棋', 'w');
  hook('end', { winner: G.over, t: G.t, captures: { r: G.captured.r, b: G.captured.b }, drawReason });
}

/* ================================== 事件 ================================= */
function handleEvent(ev) {
  if (G.over) return;
  hook('event', ev);
  if (ev.type === 'LEG_END') onLegEnd(ev);
  else if (ev.type === 'SHOT_END') onShotEnd(ev);
  else if (ev.type === 'CLASH') onClash(ev);
}

function onLegEnd(ev) {
  const p = G.byId.get(ev.pieceId);
  if (!p || !p.alive) return;
  const cmd = (p.moving && p.queue[0] === p.moving.cmd) ? p.moving.cmd : null;
  const halt = !!p.stopAfter;
  p.stopAfter = false;
  p.moving = null;
  p.waitSince = -1;

  /* ---- 象 · 双向奔赴 ----
     升星的条件是"两只象都在空中、奔向同一个空格、并且差不多同时落地"。
     以前是一只象走到另一只**站着**的象身上就合并，等于单方面白嫖一次升星；
     现在两边都得先付出行动，凑不齐就只是各自飞到那儿、谁也不升。
     判在落地这一刻做，而不是提前排事件：后到的那只如果半路被吃，
     先到的那只自然就只是普通落地，不用额外撤销。 */
  if (p.type === 'E' && p.star < MAX_STAR) {
    const mate = G.pieces.find(q =>
      q !== p && q.alive && q.type === 'E' && q.side === p.side &&
      q.moving &&
      q.moving.to.x === ev.to.x && q.moving.to.y === ev.to.y &&
      Math.abs(q.moving.t1 - ev.t) <= CONFIG.mergeWindow &&
      canMerge(p, q));
    if (mate) {
      const occNow = G.occ.get(K(ev.to.x, ev.to.y));
      if (!occNow || occNow === p.id || occNow === mate.id) {
        doChargeMerge(p, mate, cmd, ev.to);
        return;
      }
    }
  }

  const dk = K(ev.to.x, ev.to.y);
  const oid = G.occ.get(dk);
  if (oid && oid !== p.id) {
    const o = G.byId.get(oid);
    if (o && o.alive) {
      if (o.side === p.side) {
        /* 友军占格：象也不能踩上去了（升星不再是"走过去"） */
        G.occ.set(K(p.x, p.y), p.id);
        abortCommand(p, `${sideName(p.side)}${pieceName(p)} 落点被友方抢占，指令取消`);
        return;
      }
      /* 将对士羁绊可能让士代死 —— 那样这一格还是将领着，攻击者进不去 */
      if (!capture(p, o)) { abortCommand(p, ''); return; }
    }
  }

  p.x = ev.to.x; p.y = ev.to.y;
  G.occ.set(dk, p.id);

  /* 兵踩到对方底线 → 自动掉头。红兵的对面底线是 y=0，黑兵是 y=9。
     只置位、不提供反向操作，所以它从此只会往回走。 */
  if (p.type === 'S' && !p.turned) {
    const backRank = p.side === 'r' ? 0 : 9;
    if (p.y === backRank) {
      p.turned = true;
      logMsg(`${sideName(p.side)}兵 抵达底线，掉头往回走`, 'g');
    }
  }

  if (cmd) {
    cmd.idx++;
    if (cmd.idx >= cmd.legs.length) { p.queue.shift(); startCd(p); }
  }

  /* 撞停：这一腿落地就收工，剩余指令已经在 onClash 里丢掉了 */
  if (halt) { startCd(p); return; }

  pump(p);
}

/* ============================== 象 · 合并升星 =========================== */
/* 双象汇合：a 是刚落地的、b 还在空中（b 的落点与 a 相同、落地时刻在窗口内）。
   两只合成一只，保留 id 小的那只（确定性），星级 +1，落在共同的目标格。 */
function doChargeMerge(a, b, cmd, to) {
  const keep = a.id < b.id ? a : b;
  const gone = keep === a ? b : a;
  const keepCmd = keep === a
    ? cmd
    : (keep.moving && keep.queue[0] === keep.moving.cmd ? keep.moving.cmd : null);

  gone.alive = false;
  gone.moving = null;
  gone.queue.length = 0;
  gone.busyShot = false;
  dropEventsOf(gone.id);

  keep.moving = null;
  keep.waitSince = -1;
  keep.x = to.x; keep.y = to.y;
  keep.star = Math.min(MAX_STAR, keep.star + 1);
  G.occ.set(K(to.x, to.y), keep.id);

  if (keepCmd) {
    keepCmd.idx++;
    if (keepCmd.idx >= keepCmd.legs.length) keep.queue.shift();
  }

  /* 代价：合并比正常走完更久不能动，不能靠合并无限加速 */
  keep.cdStart = G.t;
  keep.cdEnd = G.t + cdFor(keep) * 2;

  addFx('merge', to.x, to.y, keep.side);
  logMsg(
    `${sideName(keep.side)}双象汇合 → ${keep.star} 星` +
    `（走 ${eStep(keep.star)} 格${eCross(keep) ? '，可过河' : ''}）`, 'g'
  );
  pump(keep);
}

function onClash(ev) {
  const a = G.byId.get(ev.a), b = G.byId.get(ev.b);
  if (!a || !b || !a.alive || !b.alive) return;
  if (ev.winnerId === 'both') {
    addFx('clash', (a.x + b.x) / 2, (a.y + b.y) / 2, null);
    logMsg(`边对撞：${sideName(a.side)}${pieceName(a)} 与 ${sideName(b.side)}${pieceName(b)} 同归于尽`, 'w');
    killPiece(a); killPiece(b);
    return;
  }
  const loser = G.byId.get(ev.loserId);
  if (!loser || !loser.alive) return;
  addFx('clash', loser.x, loser.y, loser.side);
  const died = killPiece(loser);
  if (died && died !== loser) logMsg(`边对撞：${sideName(loser.side)}士 替将挡下`, 'w');
  else logMsg(`边对撞：${sideName(loser.side)}${pieceName(loser)} 阵亡`, 'w');

  /* 赢家刹停：撞死对手后，把**当前这一小步走完**就停，停在吃掉对手的那一格，
     但整条指令作废——到不了原来的终点。
     为什么不是退回出发格：那是瞬移，一格都没前进。它明明已经撞到人了。
     为什么不是直接停在相遇点：棋子移动中不落在格点上，棋盘模型没有"半格"这个状态。
     所以取离相遇点最近的那个格点，也就是它这一腿的落点。 */
  if (CONFIG.clashStop) {
    const win = G.byId.get(ev.winnerId);
    if (win && win.alive && win.moving) {
      win.queue.length = 0;      // 后面的腿全部作废
      win.stopAfter = true;      // 飞完当前这一腿就停（onLegEnd 里处理）
      logMsg(`${sideName(loser.side)}${pieceName(loser)} 拼掉了${sideName(win.side)}${pieceName(win)} 的这次推进`, 'k');
    }
  }
}

/* ================================= 虚影炮 =============================== */
function doFire(p, to, direct) {
  const screens = between(p.x, p.y, to.x, to.y);
  if (!(p.x === to.x || p.y === to.y)) { p.queue.shift(); return; }
  let cnt = 0;
  for (const sq of screens) if (G.occ.has(K(sq.x, sq.y))) cnt++;
  const victim = pieceAt(to.x, to.y);
  /* 传统炮要恰好一个炮架；「炮·直射」羁绊允许零炮架（打直线第一个敌子） */
  const need = direct ? 0 : 1;
  if (cnt !== need || !victim || victim.side === p.side) { p.queue.shift(); return; }

  p.queue.shift();
  p.ammo = false;
  p.reload = 0;
  p.busyShot = true;

  const dist = md(p.x, p.y, to.x, to.y);
  const dur = Math.max(1, dist) * legDur(p) / CONFIG.shotSpeed;
  const shot = {
    id: G.nextShot++, side: p.side, pieceId: p.id,
    from: { x: p.x, y: p.y }, to: { x: to.x, y: to.y },
    t0: G.t, t1: G.t + dur
  };
  G.shots.push(shot);
  pushEvent({ t: shot.t1, type: 'SHOT_END', shotId: shot.id, pieceId: p.id, to: { ...to } });
  logMsg(`${sideName(p.side)}炮 发射虚影弹 → (${to.x},${to.y})`);
}

function onShotEnd(ev) {
  G.shots = G.shots.filter(s => s.id !== ev.shotId);
  const p = G.byId.get(ev.pieceId);
  const target = pieceAt(ev.to.x, ev.to.y);
  let hit = false, subbed = null;
  if (target && target.alive && (!p || target.side !== p.side)) {
    const died = killPiece(target);
    if (died && died !== target) { subbed = died; addFx('sub', died.x, died.y, died.side); }
    else addFx('burst', ev.to.x, ev.to.y, target.side);
    hit = true;
  }
  if (hit) {
    addFx('ring', ev.to.x, ev.to.y, null);
    logMsg(subbed ? '虚影弹命中，士替将挡下' : '虚影弹命中，敌子阵亡', 'k');
  } else {
    addFx('fizzle', ev.to.x, ev.to.y, null);
    logMsg('虚影弹落空');
  }
  if (p && p.alive) { p.busyShot = false; startCd(p); pump(p); }
}

/* ================================ 装填 ==================================
   静止即可缓慢装填，站在开局炮位为 3 倍速。                              */
function updateReload(dt) {
  for (const p of G.pieces) {
    if (!p.alive || p.type !== 'C') continue;
    if (p.ammo) { p.reload = 0; continue; }
    const ready = !p.moving && !p.busyShot && G.t >= p.cdEnd;
    if (!ready) { p.reload = 0; continue; }
    const rate = isPad(p, p.x, p.y) ? 3 : 1;
    p.reload += dt * rate;
    if (p.reload >= CONFIG.reloadMs) {
      p.reload = 0; p.ammo = true;
      addFx('ring', p.x, p.y, p.side);
      logMsg(`${sideName(p.side)}炮 装填完成`, 'g');
    }
  }
}

/* =================================== 机器人 ==============================
   机器人 = { interval, onTurn(api) -> [{id,x,y,append}] }
   api 只暴露"看得见"的信息：局面快照 + 合法目标 + 确定性随机数。        */
/* ============================== 将 · 补象 ===============================
   象离开自己开局的象位之后，原位开始计时，满 eSpawnMs 就补出一只 1 星象。
   上限 eMax 只/方 —— 到上限就停表，等有象死了再继续。
   这个能力挂在「将」身上：将没了游戏就结束了，所以等价于"将活着就一直补"。
   注意：全新补出的象 home 就是那个象位，所以它自己就是"在位"状态。 */
const E_HOME = { r: [{ x: 2, y: 9 }, { x: 6, y: 9 }], b: [{ x: 2, y: 0 }, { x: 6, y: 0 }] };

function countAlive(side, type) {
  let n = 0;
  for (const p of G.pieces) if (p.alive && p.side === side && p.type === type) n++;
  return n;
}

function spawnPiece(side, type, x, y) {
  const p = {
    id: G.nextId++, side, type, x, y,
    alive: true, queue: [], moving: null,
    cdStart: -1e9, cdEnd: -1e9,
    ammo: type === 'C', reload: 0, busyShot: false,
    waitSince: -1, star: 1,
    home: { x, y }, deadAt: -1, revives: 0
  };
  G.pieces.push(p); G.byId.set(p.id, p); G.occ.set(K(x, y), p.id);
  addFx('spawn', x, y, side);
  return p;
}

function updateSpawn(dt) {
  for (const side of ['r', 'b']) {
    let n = countAlive(side, 'E');
    const homes = E_HOME[side];
    for (let i = 0; i < homes.length; i++) {
      const h = homes[i];
      const occ = pieceAt(h.x, h.y);
      /* 象自己站在象位上 → 清零计时 */
      if (occ && occ.type === 'E' && occ.side === side) { G.spawnT[side][i] = 0; continue; }
      if (n >= CONFIG.eMax) continue;
      G.spawnT[side][i] += dt;
      if (G.spawnT[side][i] < CONFIG.eSpawnMs) continue;
      if (occ) { G.spawnT[side][i] = CONFIG.eSpawnMs; continue; }  // 位子被占，等它空
      spawnPiece(side, 'E', h.x, h.y);
      n++;
      G.spawnT[side][i] = 0;
      logMsg(`${sideName(side)}将 在 (${h.x},${h.y}) 补出一只象`, 'g');
    }
  }
}

/* ============================== 兵 · 无限复活 ===========================
   兵被吃掉后在自己出生点复活，次数无限；每次复活要等的时间逐次翻倍，
   8s → 16s → 32s → 64s，之后固定 64s。 */
const reviveDelay = n => Math.min(64000, 8000 * Math.pow(2, Math.max(0, n)));

function updateRevive() {
  for (const p of G.pieces) {
    if (p.alive || p.type !== 'S' || p.deadAt < 0) continue;
    if (G.t - p.deadAt < reviveDelay(p.revives)) continue;
    const h = p.home;
    if (pieceAt(h.x, h.y)) continue;      // 出生点被占，继续等
    p.alive = true;
    p.x = h.x; p.y = h.y;
    p.queue.length = 0; p.moving = null; p.busyShot = false;
    p.cdStart = -1e9; p.cdEnd = -1e9;
    p.turned = false;                     // 回到出生点，重新朝前
    p.revives++;
    p.deadAt = -1;
    G.occ.set(K(h.x, h.y), p.id);
    addFx('spawn', h.x, h.y, p.side);
    logMsg(`${sideName(p.side)}兵 在 (${h.x},${h.y}) 复活（第 ${p.revives} 次）`, 'g');
  }
}

const BOTS = {};

function botRandom() {
  return {
    interval: CONFIG.aiGap,
    onTurn(api) {
      const pool = api.pieces.filter(p =>
        p.side === api.side && !p.moving && !p.busy && !p.q && api.t >= p.cdEnd);
      const out = [];
      const used = new Set();
      for (let i = 0; i < 2 && pool.length; i++) {
        const p = pool[Math.floor(api.rnd() * pool.length)];
        if (!p || used.has(p.id)) continue;
        const tg = api.legal(p.id);
        if (!tg.length) continue;
        const t = tg[Math.floor(api.rnd() * tg.length)];
        used.add(p.id);
        out.push({ id: p.id, x: t.x, y: t.y, append: false });
      }
      return out;
    }
  };
}

function botGreedy() {
  return {
    interval: CONFIG.aiGap,
    onTurn(api) {
      const out = [];
      const used = new Set();
      const pool = api.pieces.filter(p =>
        p.side === api.side && !p.moving && !p.busy && !p.q && api.t >= p.cdEnd);
      const scored = [];
      for (const p of pool) {
        for (const t of api.legal(p.id)) {
          if (t.kind !== 'cap' && t.kind !== 'fire') continue;   // 只吃子，不合并
          const v = api.pieces.find(q => q.x === t.x && q.y === t.y);
          if (!v) continue;
          scored.push({ id: p.id, x: t.x, y: t.y, s: api.value(v.type, v.star) });
        }
      }
      scored.sort((a, b) => b.s - a.s);
      for (const a of scored) {
        if (out.length >= 2) break;
        if (used.has(a.id)) continue;
        used.add(a.id);
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
      }
      return out;
    }
  };
}

function botHeuristic() {
  return {
    interval: CONFIG.aiGap,
    onTurn(api) {
      const side = api.side;
      const mine = api.pieces.filter(p =>
        p.side === side && !p.moving && !p.busy && !p.q && api.t >= p.cdEnd);
      const king = api.pieces.find(p => p.side !== side && p.type === 'K');
      const acts = [];

      for (const p of mine) {
        for (const t of api.legal(p.id)) {
          const v = api.pieces.find(q => q.x === t.x && q.y === t.y);
          let s = 0;
          if (t.kind === 'fire') {
            if (!p.ammo || !v) continue;
            s = api.value(v.type, v.star) * 1.5 + 40;
          } else if (t.kind === 'cap') {
            if (!v) continue;
            s += api.value(v.type, v.star) * 0.95;
          } else if (t.kind === 'merge') {
            /* 升星：价值涨不少，但要花掉一只象的时间，给个中等分 */
            s += 320;
          } else {
            s += api.rnd() * 10;
          }
          if (king) s += (md(p.x, p.y, king.x, king.y) - md(t.x, t.y, king.x, king.y)) * 4;
          s += (4 - Math.abs(t.x - 4)) * 2;
          for (const q of api.pieces) {
            if (q.side === side) continue;
            if (Math.abs(q.x - t.x) + Math.abs(q.y - t.y) <= 1) { s -= VALUE[p.type] * 0.55; break; }
          }
          acts.push({ id: p.id, x: t.x, y: t.y, s });
        }
      }
      acts.sort((a, b) => b.s - a.s);
      const out = [];
      const used = new Set();
      for (const a of acts) {
        if (out.length >= 2) break;
        if (used.has(a.id)) continue;
        used.add(a.id);
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
      }
      return out;
    }
  };
}

function registerBot(name, factory) { BOTS[name] = factory; }
registerBot('random', botRandom);
registerBot('greedy', botGreedy);
registerBot('heuristic', botHeuristic);

function setSideBot(side, name) {
  G.botTurns[side] = null;
  if (!name) { G.bots[side] = null; return true; }
  if (typeof name === 'function') { G.bots[side] = name({ side, interval: CONFIG.aiGap }); return true; }
  const f = BOTS[name];
  if (!f) return false;
  G.bots[side] = f({ side, interval: CONFIG.aiGap });
  G.nextTurn[side] = G.t + (G.bots[side].interval || CONFIG.aiGap);
  return true;
}

function makeApi(side) {
  const all = G.pieces.filter(p => p.alive).map(p => ({
    id: p.id, side: p.side, type: p.type, x: p.x, y: p.y, star: p.star,
    moving: p.moving ? { x: p.moving.to.x, y: p.moving.to.y, t1: p.moving.t1 } : null,
    cdEnd: p.cdEnd, ammo: p.ammo, busy: p.busyShot, q: p.queue.length,
    turned: p.type === 'S' ? !!p.turned : undefined,
    revives: p.type === 'S' ? p.revives : undefined
  }));
  return {
    side,
    t: G.t,
    /* 全部存活棋子（双方都有，棋盘本来就是公开信息） */
    pieces: all,
    of(s) { return all.filter(p => p.side === s); },
    mine() { return all.filter(p => p.side === side); },
    foes() { return all.filter(p => p.side !== side); },
    /* 某格上"静止"的棋子；移动中的子不占格，返回 null */
    at(x, y) {
      const id = G.occ.get(K(x, y));
      const p = id != null && G.byId.get(id);
      return p && p.alive ? {
        id: p.id, side: p.side, type: p.type, x: p.x, y: p.y, star: p.star,
        turned: p.type === 'S' ? !!p.turned : undefined,
        revives: p.type === 'S' ? p.revives : undefined
      } : null;
    },
    shots: G.shots.map(s => ({ side: s.side, x: s.to.x, y: s.to.y, t1: s.t1 })),
    legal(id) {
      const p = G.byId.get(id);
      if (!p || !p.alive) return [];
      return genTargets(p, { x: p.x, y: p.y }).map(t => ({ x: t.x, y: t.y, kind: t.kind }));
    },
    value(type, star) {
      return Math.round(VALUE[type] * (type === 'E' && star > 1 ? [0, 1, 2.6, 6.5][star] : 1));
    },
    /* 该方的两个炮位坐标（炮在此静止装填 ×3） */
    pads(s) { return PADS[s].map(q => ({ x: q.x, y: q.y })); },
    /* 当前激活的九宫羁绊：A 士替死 / E 象疾行 / R 车免并发 / H 车马对调 / C 炮直射 */
    bonds() { return bonds(side); },
    /* 羁绊生效后的实际倍率（车马对调会改写整方，建议用它而不是 TYPE） */
    rate(type) { return effType(type, side); },
    /* 曼哈顿距离。沙箱视图（runner/api.js）有这个、这里以前没有，
       于是选手写的 api.dist(...) 在页面里会抛异常——被他们自己的 try/catch 吞掉，
       表现为"某个 bot 在观战页里明显变笨"。两套 api 必须是超集关系。 */
    dist(a, b) { return Math.abs(a.x - b.x) + Math.abs(a.y - b.y); },
    /* 机器人私有随机流（确定性，且不污染引擎） */
    rnd() { return localRnd(side); },
    // 老作品用这两个数值推算终局，且常把 0 当作默认时限。
    // 不判和时仅在机器人视图中移开截止时间，保留面板中的真实设置。
    cfg: CONFIG.autoDraw ? CONFIG : {
      ...CONFIG, drawMs: 2147483647, maxMs: 2147483647
    }
  };
}

function recordBotTurn(side, kind) {
  if (G.botTurns[side]?.kind !== kind) G.botTurns[side] = { kind, since: G.t };
}

function runBots() {
  for (const side of ['r', 'b']) {
    const bot = G.bots[side];
    if (!bot || typeof bot.onTurn !== 'function') continue;
    if (G.t < G.nextTurn[side]) continue;
    G.nextTurn[side] = G.t + (bot.interval || CONFIG.aiGap);
    let orders;
    try {
      orders = bot.onTurn(makeApi(side)) || [];
      if (!Array.isArray(orders)) throw new TypeError('onTurn 必须返回指令数组');
    } catch (e) {
      const msg = String(e && e.stack || e && e.message || e);
      G.botErrors.push({ side, t: G.t, msg });
      if (G.botErrors.length > 20) G.botErrors.shift();
      if (G.botTurns[side]?.kind !== 'error') {
        logMsg(`${sideName(side)}方机器人异常：${msg.split('\n')[0]}`, 'w');
        hook('warn', { side, t: G.t, msg });
      }
      recordBotTurn(side, 'error');
      continue;
    }
    let accepted = false;
    for (const o of orders) {
      if (!o) continue;
      const p = G.byId.get(o.id);
      if (!p || p.side !== side) continue;
      if (command(p, o.x, o.y, !!o.append, true)) accepted = true;
    }
    recordBotTurn(side, accepted ? 'accepted' : orders.length ? 'rejected' : 'empty');
  }
}

/* ================================ 竞技场 API ============================= */
const Arena = {
  version: '8.3.3',
  register: registerBot,
  bots: () => Object.keys(BOTS),
  attach: setSideBot,
  snapshot() {
    return {
      t: G.t, over: G.over, steps: G.steps,
      pieces: G.pieces.filter(p => p.alive).map(p => ({
        id: p.id, side: p.side, type: p.type, x: p.x, y: p.y, star: p.star,
        moving: p.moving ? { x: p.moving.to.x, y: p.moving.to.y, t1: p.moving.t1 } : null,
        cdEnd: p.cdEnd, ammo: p.ammo, busy: p.busyShot, q: p.queue.length
      })),
      shots: G.shots.map(s => ({ side: s.side, x: s.to.x, y: s.to.y, t1: s.t1 }))
    };
  },
  start(opt) {
    opt = opt || {};
    if (opt.seed != null) seedRng(opt.seed);
    if (opt.moveMs != null) CONFIG.moveMs = opt.moveMs;
    if (opt.cdRatio != null) CONFIG.cdRatio = opt.cdRatio;
    if (opt.maxMov != null) CONFIG.maxMov = opt.maxMov;
    /* 这两个以前没人传，所以 start 里一直没接。规则抖动开始用它们之后就露馅了：
       回放重建走的是 start，炮装填和弹速被静默忽略，重放必然对不上。 */
    if (opt.reloadMs != null) CONFIG.reloadMs = opt.reloadMs;
    if (opt.shotSpeed != null) CONFIG.shotSpeed = opt.shotSpeed;
    if (opt.policy) CONFIG.policy = opt.policy;
    if (opt.drawMs != null) CONFIG.drawMs = opt.drawMs;
    if (opt.maxMs != null) CONFIG.maxMs = opt.maxMs;
    if (opt.aiGap != null) CONFIG.aiGap = opt.aiGap;
    if (opt.intercept != null) CONFIG.intercept = opt.intercept;
    if (opt.verbose != null) CONFIG.verbose = opt.verbose;

    newGame();
    G.bots = { r: null, b: null };
    setSideBot('r', opt.red || null);
    setSideBot('b', opt.black || null);
    return { seed: _seed, t: G.t };
  },
  step(ms) {
    let n = Math.ceil((ms || 0) / SIM_STEP);
    while (n-- > 0 && !G.over) simulate(SIM_STEP);
    return G.over;
  },
  runToEnd(limitMs) {
    const limit = limitMs || CONFIG.maxMs + 1000;
    let n = Math.ceil(limit / SIM_STEP);
    while (n-- > 0 && !G.over) simulate(SIM_STEP);
    return G.over;
  },
  result() {
    return {
      winner: G.over === 'draw' ? 'draw' : G.over,
      t: Math.round(G.t),
      captures: { ...G.captured },
      alive: {
        r: G.pieces.filter(p => p.alive && p.side === 'r').length,
        b: G.pieces.filter(p => p.alive && p.side === 'b').length
      },
      steps: G.steps
    };
  },
  config: CONFIG,
  state: G
};

/* 引擎内部工具（常量与纯函数），供外部机器人作者与自动化测试直接调用。
   注意：这些都是只读查询，不要试图通过它绕过 command() 修改局面。 */
const T = {
  TYPE, VALUE, NAME, SIM_STEP,
  COLS, ROWS, TILE, PADS, PALACE, ORTHO, JUMPS,
  legDur, cdFor, genTargets, command,
  eStep, eCross, ePath, canMerge, pieceValue, MAX_STAR,
  bonds, effType, freeMover, BOND_NAME, BOND_TYPES, findShield,
  reviveDelay, spawnPiece, E_HOME, countAlive, updateSpawn, updateRevive,
  isPad, inB, inPalace, crossed, md, other, clamp,
  K, pieceName, sideName,
  newGame, seedRng, setSideBot, registerBot, rnd
};

function simulate(dt) {
  if (G.over) return;
  G.t += dt;
  G.steps++;

  let guard = 0;
  while (G.events.length && G.events[0].t <= G.t && guard++ < 3000) {
    handleEvent(G.events.shift());
    if (G.over) return;
  }

  /* 逐帧交替遍历顺序。
     以前固定按 G.pieces 的数组顺序（红子在前），于是"同一帧双方都想落进同一格"
     时，红方的落地事件总是先入队、先结算，红方赢下每一次争抢。实测同一份程序
     自己打自己，红方 100% 胜（8/8、96/96）——这不是先手优势，是遍历顺序的偏袒。
     交替之后，争抢的先后在整局里被摊平，剩下的是纯实力差。 */
  if (G.steps & 1) {
    for (let i = G.pieces.length - 1; i >= 0; i--) if (G.pieces[i].alive) pump(G.pieces[i]);
  } else {
    for (const p of G.pieces) if (p.alive) pump(p);
  }
  updateReload(dt);
  updateSpawn(dt);
  updateRevive();
  runBots();
  if (G.fx.length > 80) G.fx = G.fx.filter(f => G.t - f.t0 < f.dur);

  if (!CONFIG.autoDraw) return;
  if (G.t - G.lastCapT > CONFIG.drawMs) endGame(null, `连续 ${CONFIG.drawMs / 1000} 秒无吃子`);
  else if (G.t >= CONFIG.maxMs) endGame(null, `达到 ${CONFIG.maxMs / 1000} 秒对局上限`);
}

/* --------------------------------- 特效 ---------------------------------- */
function addFx(type, gx, gy, side) {
  G.fx.push({
    type, gx, gy, side, t0: G.t,
    dur: type === 'burst' ? 620 : type === 'clash' ? 520 : 700,
    seed: rnd() * 100
  });
}

/* ------------------------------ 对外导出 --------------------------------- */
return {
  Arena, G, T, CONFIG, TYPE, VALUE, NAME,
  HOOKS, setHooks, simulate, logMsg, warn,
  PADS, COLS, ROWS, TILE, SIM_STEP, PIECE_R, MARGIN, CW, CH, BW, BH,
  standardSetup, validateSetup, newGame, seedRng, setSideBot, registerBot, BOTS,
  calcBonds, effType, bonds, PADS, freeMover, findShield,
  BOND_TYPES, BOND_NAME,
  eStep, eCross, ePath, canMerge, MAX_STAR, E_HOME,
  legDur, cdFor, genTargets, command, pieceValue,
  reviveDelay, spawnPiece, countAlive, updateSpawn, updateRevive,
  inPalace, inB, crossed, isPad, md, other, clamp, K,
  pieceName, sideName, pieceAt, pickAt, movingCount, movingWeight,
  handleEvent, endGame, addFx,
  gridPx, humanControls, easeIO
};
});
