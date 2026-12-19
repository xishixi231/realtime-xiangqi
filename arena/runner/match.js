/* ============================================================================
   单场对局执行器
   ----------------------------------------------------------------------------
   一个 match = 一颗种子 + 两份机器人 + 一套规则参数 → 一个可复现的结果。

   主循环是手写的，不用引擎自带的 runBots：
     · 引擎的 runBots 只能跑"进程内、拿真 api"的机器人
     · 选手机器人必须跑在沙箱里，看的是 JSON 视图
   为了不让两类选手待遇不同，这里对**所有**机器人统一走 view → api → 指令 的路径，
   引擎的 G.bots 全程留空，runBots 自然空转。
   ========================================================================== */
'use strict';
const { boot } = require('./env');
const { Bot, normalizeSource, hashSeed } = require('./sandbox');
const { buildView, makeApi, validate, mulberry32, fnv1a } = require('./api');

/* --------------------------- 引擎单例 --------------------------- */
let _X = null;
let _baseCfg = null;

function getEngine() {
  if (!_X) {
    _X = boot({ ui: false }).X;
    _baseCfg = Object.assign({}, _X.CONFIG);
  }
  return _X;
}

function resetConfig(X, over) {
  Object.assign(X.CONFIG, _baseCfg);  if (over) {
    for (const k in over) {
      if (over[k] === undefined) continue;
      if (!(k in X.CONFIG)) throw new Error('未知的规则参数: ' + k);
      X.CONFIG[k] = over[k];
    }
  }
}

/* --------------------------- 规则抖动 --------------------------- */
/* 每颗种子映射一组物理参数（就是界面上那几个滑块）。
 *
 * 为什么需要：两个都不掷骰子的 bot + 一套固定规则 = 同一颗种子必然跑出同一局。
 * 实测"96 局"里只有 3 种局面指纹，等于同一局重放——多打几局完全没有统计意义，
 * 而且胜负被单一策略完全锁死（小米 96:0 阶跃，就是这个 96 其实是 1）。
 *
 * 让每局的物理条件随种子浮动，同一种子仍能精确复现，不同种子才是不同对局。
 * 幅度刻意收窄：目的是让局面分叉，不是换一个游戏。
 * 注意这些参数是**全局**的（双方共用同一套），所以不存在偏向。
 */
/* 两套抖动：练和考不是一回事。
   train —— 选手自测用。区间收窄、反馈稳定，方便他反复迭代调参。
   exam  —— 正式比赛用。区间拉开到极端，分布公开，正式种子起点由主办方生成并留档。 */
const JITTER_TRAIN = {
  moveMs:    { base: 5000, mul: [0.65, 1.45], round: 1 },   // 每格用时：3250 ~ 7250ms
  cdRatio:   { base: 0.80, add: [-0.22, 0.22], min: 0.45, max: 1.15, round: 100 },
  reloadMs:  { base: 3000, mul: [0.55, 1.60], round: 1 },
  shotSpeed: { base: 2.50, mul: [0.75, 1.35], round: 100 },
  maxMov:    { pick: [2, 3, 3, 4, 4, 5] }
};

const JITTER_EXAM = {
  /* 每格 500 ~ 12000ms：快得看不懂 / 慢得像散步，两头都出 */
  moveMs:    { base: 5000, mul: [0.10, 2.40], round: 1 },
  /* 冷却 0.30 ~ 1.35：冷却比行军还短时，"落地暴露"这个前提会变形 */
  cdRatio:   { base: 0.80, add: [-0.50, 0.55], min: 0.30, max: 1.35, round: 100 },
  reloadMs:  { base: 3000, mul: [0.30, 2.20], round: 1 },
  shotSpeed: { base: 2.50, mul: [0.55, 1.90], round: 100 },
  /* 并发 1 ~ 6：1 的时候连"兵分两路"都做不到 */
  maxMov:    { pick: [1, 1, 2, 3, 3, 4, 5, 6] }
};

const JITTER_PROFILES = { train: JITTER_TRAIN, exam: JITTER_EXAM };
/* 老名字保留：默认就是训练档，避免已有调用点全部改一遍 */
const JITTER = JITTER_TRAIN;

/** 由种子决定的一组规则参数。确定性：同种子 → 同参数。 */
function ruleJitter(seed, profile) {
  const TABLE = JITTER_PROFILES[profile] || JITTER_TRAIN;
  /* 档位参与随机种子：同一颗种子在 train/exam 下是两套完全不同的参数 */
  const r = mulberry32(fnv1a('rules:' + (profile || 'train') + ':' + seed));
  const out = {};
  for (const k of Object.keys(TABLE)) {
    const s = TABLE[k];
    if (s.pick) { out[k] = s.pick[Math.floor(r() * s.pick.length) % s.pick.length]; continue; }
    const q = r();
    let v;
    if (s.mul) v = s.base * (s.mul[0] + (s.mul[1] - s.mul[0]) * q);
    else v = s.base + s.add[0] + (s.add[1] - s.add[0]) * q;
    if (s.min != null) v = Math.max(s.min, v);
    if (s.max != null) v = Math.min(s.max, v);
    out[k] = s.round ? Math.round(v * s.round) / s.round : v;
  }
  return out;
}

/* --------------------------- 选手装配 --------------------------- */
/**
 * @param {object} spec
 *   {kind:'builtin', name:'heuristic'}                      进程内基准
 *   {kind:'sandbox', file:'./x.js'} 或 {source:'...', name}  沙箱选手
 */
function makeContender(X, spec, side, seed, opt) {
  const interval = opt.interval;
  if (spec.kind === 'builtin') {
    const factory = X.BOTS[spec.name];
    if (!factory) throw new Error('没有这个内置机器人: ' + spec.name + '（可用：' + Object.keys(X.BOTS).join(', ') + '）');
    const inst = factory({ side, interval });
    return {
      kind: 'builtin', name: spec.name, side,
      interval: inst.interval || interval,
      report: () => ({ name: spec.name, side, kind: 'builtin' }),
      act(view, rng) { return inst.onTurn(makeApi(view, rng)) || []; }
    };
  }
  const src = normalizeSource(spec.source);
  const name = spec.name || 'sandbox-bot';
  const bot = new Bot(src, {
    name, side,
    seed: hashSeed(String(seed) + ':' + side, name),
    budget: opt.budget, interval,
    onViolation: opt.onViolation
  });
  return {
    kind: 'sandbox', name, side,
    interval: bot.interval,
    reject(count) { bot.stats.rejected += count; },
    report: () => bot.report(),
    act(view) { return bot.turn(view).orders; }
  };
}

/* --------------------------- 主流程 --------------------------- */
/**
 * @param {{
 *   red: object, black: object,
 *   seed?: number, config?: object, budget?: number,
 *   interval?: number, onViolation?: Function, onLog?: Function
 * }} opts
 */
function playMatch(opts) {
  const X = getEngine();
  const seed = opts.seed == null ? 1 : opts.seed;
  /* 规则抖动：默认按种子给一套物理参数；opts.jitter === false 关掉（回归测试要固定规则），
     opts.rules 显式指定（复盘时按记录复原）。 */
  const rules = opts.jitter === false ? {} : (opts.rules || ruleJitter(seed, opts.jitterProfile));
  const cfg = Object.assign({}, rules, opts.config || {});
  const interval = opts.interval || 600;

  resetConfig(X, cfg);
  X.Arena.start(Object.assign({ seed, verbose: false }, cfg));
  /* 日志钩子：verbose 打开时引擎才会往 hook('log') 里推。
     why.js 靠它还原"死前发生了什么"——没有它，bench 的败局只能看到子力数字。 */
  if (opts.onLog) X.setHooks({ log: opts.onLog });
  else X.setHooks(null);
  // 关掉引擎自带的机器人调度，全部由本文件驱动
  X.setSideBot('r', null);
  X.setSideBot('b', null);

  /* 回合超时的抖动豁免。
     背景：沙箱用 vm 的 timeout 掐回合，那是**墙钟**计时，机器一忙（编译、GC、
     别的进程抢占）就会误杀。实测均耗 1.3ms 的 hunter 在 20 局里也会被判 1 次超时，
     于是 spar 说"❌ 未通过"——这显然不是程序的错。
     而超时本身已经自带惩罚：那一回合不下令，等于白丢一步。所以：
     每局每方前 3 次超时只记账、不判违规；第 4 次起才算违规（真卡死的程序
     每回合都超时，第 4 回合就会被抓到）。 */
  const TIMEOUT_ALLOWANCE = 3;
  const timeoutsSeen = { r: 0, b: 0 };

  const violations = [];
  const onViolation = v => {
    if (v.kind === 'timeout') {
      timeoutsSeen[v.side] = (timeoutsSeen[v.side] || 0) + 1;
      if (timeoutsSeen[v.side] <= TIMEOUT_ALLOWANCE) return;
    }
    violations.push(v);
    if (opts.onViolation) opts.onViolation(v);
  };

  const mk = (spec, side) => makeContender(X, spec, side, seed, { interval, budget: opts.budget, onViolation });
  const red = mk(opts.red, 'r');
  const black = mk(opts.black, 'b');

  const rng = { r: mulberry32(fnv1a(seed + ':r')), b: mulberry32(fnv1a(seed + ':b')) };
  const due = { r: 0, b: 0 };
  const botsBySide = { r: red, b: black };
  const rec = opts.record ? [] : null;
  const SIM = X.SIM_STEP;

  const G = X.G;
  let guardSteps = Math.ceil((X.CONFIG.maxMs + 1000) / SIM);
  let turns = 0;

  let syncRound = 0;
  while (!G.over && guardSteps-- > 0) {
    /* ---- 收指令：这一帧该动的都先算完 ----
       以前是"红先算 → 红指令立刻落盘 → 黑才 buildView"，于是黑方看到的是
       红方已经动过的局面，而且每一次"抢同一个格子/对撞"的裁决都固定判给红方。
       实测：同一份程序自己打自己，红方 100% 取胜（6/6、96/96）。那不是先手优势，
       是裁判偏袒。即时象棋的前提是双方同时下令，所以两边都必须从同一份局面快照
       出招，指令收齐之后再统一落地。 */
    const acts = [];
    let sharedView;
    const shareView = red.kind === 'sandbox' && black.kind === 'sandbox';
    for (const side of ['r', 'b']) {
      if (G.over) break;
      if (G.t + 1e-9 < due[side]) continue;
      const bot = botsBySide[side];
      due[side] = G.t + bot.interval;

      // Sandbox bots receive JSON copies and cannot mutate the shared snapshot.
      const view = shareView && sharedView ? { ...sharedView, side } : buildView(X, side);
      if (shareView && !sharedView) sharedView = view;
      let raw = [];
      try {
        raw = bot.act(view, rng[side]) || [];
      } catch (e) {
        onViolation({ bot: bot.name, side, kind: 'throw', msg: String(e && e.message || e) });
        raw = [];
      }

      const { orders, rejected } = validate(raw, view, side);
      if (rejected) {
        if (bot.kind === 'sandbox') bot.reject(rejected);
        onViolation({ bot: bot.name, side, kind: 'reject', msg: `丢弃 ${rejected} 条非法指令` });
      }
      acts.push({ side, bot, orders });
    }

    /* 同帧双方都下令时，交替谁先落地。固定顺序等于把每一次争抢都判给同一方。 */
    if (acts.length === 2 && (syncRound++ % 2 === 1)) acts.reverse();

    for (const a of acts) {
      for (const o of a.orders) {
        const p = X.G.byId.get(o.id);
        if (!p || !p.alive) continue;
        try {
          if (X.T.command(p, o.x, o.y, o.append, true)) {
            /* 只记录真正下达成功的指令。回放时按 (t, 顺序) 重放这些指令即可
               逐毫秒复现整局——引擎是确定性的，不需要存每帧状态。 */
            if (rec) rec.push({ t: G.t, side: a.side, id: o.id, x: o.x, y: o.y, append: !!o.append });
          }
        }
        catch (e) { onViolation({ bot: a.bot.name, side: a.side, kind: 'command', msg: String(e.message || e) }); }
      }
      turns++;
    }

    if (!G.over) {
      X.simulate(SIM);
      /* 逐帧探针：给"只可能在中途看到"的账本类 bug 留一个观察点
         （例：tools/shotprobe.js 要抓"炮弹卡在棋盘上"——它只在模拟中途成立，
         等对局结束再看就已经被下一次 Arena.start 清空了）。 */
      if (opts.onStep) opts.onStep(X, G, seed);
    }
  }

  const res = X.Arena.result();
  const engineOver = G.over;          // 'r' | 'b' | 'draw' | 'timeout'

  /* ---- 超时裁决（比赛规则，不是引擎规则） ----
     引擎判和之后如果两边还剩的子力差得明显，按子力判胜负；完全相等才算真和。
     目的：让 AI 循环里的对局尽量产生区分度，避免大量 0.5 分把排名压平。
     用 adjudicate:'none' 关掉，就退回纯引擎判定。 */
  let winner = res.winner;
  let reason = engineOver === 'draw' ? 'draw' : (winner ? 'king' : 'draw');
  if (winner === 'draw' && opts.adjudicate !== 'none') {
    const mr = material(X, 'r'), mb = material(X, 'b');
    if (mr !== mb) {
      winner = mr > mb ? 'r' : 'b';
      reason = 'material';
    }
  }

  const score = {
    r: winner === 'r' ? 1 : winner === 'draw' ? 0.5 : 0,
    b: winner === 'b' ? 1 : winner === 'draw' ? 0.5 : 0
  };

  const out = {
    seed, winner, score, reason,
    rules,                       // 这一局的物理参数（复盘/复现要用）
    engineWinner: engineOver,    // 引擎层胜负（裁决之前）。回放只跑到这一层，拿它比对
    t: res.t,
    steps: res.steps,
    captures: res.captures,
    alive: res.alive,
    material: { r: material(X, 'r'), b: material(X, 'b') },
    turns,
    bots: { r: red.report(), b: black.report() },
    violations
  };
  if (rec) out.replay = makeReplay(out, rec, red, black, X, cfg, interval);
  X.setHooks(null);          // 钩子不跨局残留
  return out;
}

/**
 * 回放包：只存"种子 + 规则参数 + 指令流"，不存每帧状态。
 * 因为引擎是确定性的，重放这些指令就能逐毫秒复现整局——一局通常只有几 KB。
 */
function makeReplay(result, rec, red, black, X, cfg, interval) {
  return {
    format: 'rts-xiangqi-replay',
    version: 1,
    seed: result.seed,
    config: Object.assign({}, cfg),
    interval,
    engine: X.Arena.version,
    red: { name: red.name, kind: red.kind },
    black: { name: black.name, kind: black.kind },
    orders: rec,
    result: {
      winner: result.winner,
      engineWinner: result.engineWinner,
      reason: result.reason,
      t: result.t,
      captures: result.captures,
      material: result.material
    }
  };
}

/** 剩余子力：活子的价值之和，象按星级加成（与 api.value 一致）。
 *  不含将/帅——将被吃对局就结束了，把 100000 算进去只会让所有数字失去意义。 */
function material(X, side) {
  let m = 0;
  for (const p of X.G.pieces) {
    if (!p.alive || p.side !== side || p.type === 'K') continue;
    const base = X.VALUE[p.type] || 0;
    m += (p.type === 'E' && p.star > 1) ? base * ([0, 1, 2.6, 6.5][p.star] || 1) : base;
  }
  /* 复活倒计时中的兵，按满值计入。
     原来的算法只看 alive，于是"刚吃掉的兵"会立刻从对方账上消失——
     可它 8 秒后就回来了。这等于把"吃子"当成永久收益，
     判定时谁家兵恰好在倒计时，谁就凭空少 100 分，和实力无关。 */
  for (const p of X.G.pieces) {
    if (p.alive || p.side !== side || p.type !== 'S') continue;
    if (p.deadAt >= 0) m += X.VALUE.S;
  }
  return Math.round(m);
}

module.exports = { playMatch, getEngine, resetConfig, makeContender, ruleJitter, JITTER };
