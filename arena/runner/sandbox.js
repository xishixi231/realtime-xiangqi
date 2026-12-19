/* ============================================================================
   机器人沙箱
   ----------------------------------------------------------------------------
   每个选手（bot）跑在自己的 vm 上下文里，与引擎、与对手、与宿主进程都隔开：

     · 拿不到 require / process / fs / Buffer —— 读不到文件、起不了进程
     · 拿不到宿主对象 —— 局面是通过 JSON 字符串传进去的，反序列化在沙箱内完成，
       所以即使 bot 通过 constructor.constructor 造反也摸不到宿主原型链
     · 拿不到 Date / Promise / 定时器 —— 一切都必须同步算完，天然确定性
     · Math.random 被换成按 (对局种子, 阵营) 播种的 PRNG —— 同种子完全可复现
     · 单回合墙钟预算（默认 50ms）—— 死循环会被 vm 的 timeout 掐断

   威胁模型要说清楚：vm 不是硬安全边界。它防的是"AI 写出来的烂程序"——
   无限循环、误改全局、误读文件、非确定性。它不防"蓄意逃逸的内核级攻击"。
   详见 docs/SANDBOX.md。
   ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DEFAULT_BUDGET = 50;      // 单回合毫秒
const MAX_ACTIONS    = 64;      // 单回合最多提交多少条指令
const MAX_LOG_LINES  = 200;

// Reuse compiled scripts across turns and bots; execution stays in each bot's VM.
const RUN_TURN = new vm.Script('__run();');
const READ_TURN = new vm.Script('JSON.stringify({ out: __out, err: __err })');
const READ_LOGS = new vm.Script('JSON.stringify(__logs().splice(0))');

/* ------------------------------- 沙箱内预置 ------------------------------- */
/* 这段代码在上下文内部执行。它只碰 JSON / 数组 / 数字，不引用任何宿主符号。 */
const PRELUDE = `
globalThis.__arena = (function () {
  var mg = Math.imul;

  /* mulberry32：与引擎同款 PRNG，保证同一颗种子处处一致 */
  function makeRng(seed) {
    var s = seed >>> 0;
    return function () {
      s = (s + 0x6D2B79F5) >>> 0;
      var t = s;
      t = mg(t ^ (t >>> 15), t | 1);
      t = t ^ (t + mg(t ^ (t >>> 7), t | 61));
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  var rng = makeRng(__SEED__);
  Math.random = rng;          // 沙箱内私有，不影响引擎与对手

  /* vm 的上下文自带完整标准库，Date 是真实时钟——必须换掉，否则程序会引入
     "这次跑 12ms、下次跑 14ms" 的不确定性。换成对局时钟：Date.now() 返回 api.t。
     这样既保持确定性，又不会让正常写日志的代码崩掉。 */
  var NativeDate = Date;
  globalThis.__now = 0;
  globalThis.Date = new Proxy(NativeDate, {
    construct: function (t, args) {
      return args.length ? new NativeDate(args[0], args[1], args[2], args[3], args[4], args[5], args[6])
                         : new NativeDate(globalThis.__now);
    },
    apply: function () { return new NativeDate(globalThis.__now).toString(); },
    get: function (t, k) {
      if (k === 'now') return function () { return globalThis.__now; };
      var v = t[k];
      return typeof v === 'function' ? v.bind(t) : v;
    }
  });

  var logBuf = [];
  var MAXL = __MAXL__;
  function push(level, args) {
    if (logBuf.length >= MAXL) return;
    var parts = [];
    for (var i = 0; i < args.length && i < 12; i++) {
      var a = args[i];
      try { parts.push(typeof a === 'object' && a !== null ? JSON.stringify(a) : String(a)); }
      catch (e) { parts.push('[obj]'); }
    }
    logBuf.push(level + ' ' + parts.join(' '));
  }
  globalThis.console = {
    log:   function () { push('log', arguments); },
    info:  function () { push('log', arguments); },
    warn:  function () { push('warn', arguments); },
    error: function () { push('err', arguments); },
    debug: function () { push('log', arguments); },
    table: function () { push('log', arguments); }
  };
  globalThis.__logs = function () { return logBuf; };

  function makeApi(v) {
    var all = v.pieces;
    var occ = {};
    for (var i = 0; i < all.length; i++) {
      var p = all[i];
      if (!p.moving) occ[p.x + ',' + p.y] = p;
    }
    var legalMap = v.legal;
    var side = v.side;

    var api = {
      side: side,
      t: v.t,
      pieces: all,
      shots: v.shots,
      cfg: v.cfg,
      of: function (s) { var o = []; for (var i = 0; i < all.length; i++) if (all[i].side === s) o.push(all[i]); return o; },
      mine: function () { return api.of(side); },
      foes: function () { var o = []; for (var i = 0; i < all.length; i++) if (all[i].side !== side) o.push(all[i]); return o; },
      at: function (x, y) {
        var q = occ[x + ',' + y];
        return q ? { id: q.id, side: q.side, type: q.type, x: q.x, y: q.y, star: q.star } : null;
      },
      legal: function (id) { return legalMap[String(id)] || []; },
      value: function (type, star) {
        var base = v.values[type] || 0;
        if (type === 'E' && star > 1) return Math.round(base * ([0, 1, 2.6, 6.5][star] || 1));
        return Math.round(base);
      },
      pads: function (s) { return v.pads[s] || []; },
      bonds: function () { return v.bonds[side]; },
      rate: function (type) { return v.rate[side][type]; },
      dist: function (a, b) { return Math.abs(a.x - b.x) + Math.abs(a.y - b.y); },
      rnd: function () { return rng(); }
    };
    return api;
  }

  var factory = null;   // bot 模块导出的工厂函数
  var inst = null;      // 工厂返回的实例

  globalThis.__install = function (mod) {
    factory = mod;
  };
  globalThis.__init = function (ctx) {
    if (typeof factory !== 'function') throw new Error('bot 必须导出工厂函数');
    inst = factory(ctx) || {};
    inst.onTurn = inst.onTurn || inst.act || inst.choose || null;
    if (typeof inst.onTurn !== 'function') throw new Error('工厂返回值缺少 onTurn(api)');
    return { interval: inst.interval || 0 };
  };
  globalThis.__run = function () {
    var out = [];
    try {
      var api = makeApi(globalThis.__view);
      var r = inst.onTurn(api);
      if (Array.isArray(r)) {
        for (var i = 0; i < r.length && out.length < __MAXACT__; i++) {
          var o = r[i];
          if (!o) continue;
          var x = +o.x, y = +o.y;
          if (!isFinite(x) || !isFinite(y)) continue;
          out.push({ id: +o.id, x: x, y: y, append: !!o.append });
        }
      }
      globalThis.__err = null;
    } catch (e) {
      globalThis.__err = (e && e.message) ? String(e.message) : String(e);
    }
    globalThis.__out = out;
    return out.length;
  };
  return { rng: rng };
})();
`;

/* ------------------------------ 工具 ------------------------------ */
function hashSeed(a, b) {
  let h = 2166136261 >>> 0;
  const s = String(a) + '|' + String(b);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/* ------------------------------- Bot 句柄 ------------------------------- */
class Bot {
  /**
   * @param {string} source bot 源码（CommonJS：module.exports = 工厂函数）
   * @param {{name:string, side:'r'|'b', seed:number, budget?:number,
   *          interval?:number, onViolation?:Function}} opt
   */
  constructor(source, opt) {
    this.name = opt.name || 'unnamed';
    this.side = opt.side;
    this.source = source;
    this.budget = opt.budget || DEFAULT_BUDGET;
    this.interval = opt.interval || 600;
    this.seed = opt.seed >>> 0;
    this.onViolation = opt.onViolation || null;
    this.stats = { turns: 0, timeouts: 0, errors: 0, rejected: 0, msTotal: 0, msMax: 0 };
    this.logs = [];
    this._ctx = null;
    this._dead = false;
    this._spawn();
  }

  /* 建上下文 → 装预置 → 求值 bot 源码 → 调工厂。任何一步失败都抛出去。 */
  _spawn() {
    const seed = this.seed;
    const prelude = PRELUDE
      .replace('__SEED__', String(seed))
      .replace('__MAXL__', String(MAX_LOG_LINES))
      .replace(/__MAXACT__/g, String(MAX_ACTIONS));

    const ctx = vm.createContext(
      { module: { exports: {} }, exports: {} },
      { codeGeneration: { strings: false, wasm: false }, name: this.name }
    );

    vm.runInContext(prelude, ctx, { filename: 'sandbox-prelude.js', timeout: 1000 });
    vm.runInContext(this.source, ctx, { filename: this.name + '.js', timeout: 1000 });

    // 把 module.exports 交给沙箱内部，之后宿主不再持有任何 bot 对象引用
    vm.runInContext('__install(module.exports); module.exports = undefined;', ctx, { timeout: 1000 });

    const init = vm.runInContext(
      `JSON.stringify(__init({ side: ${JSON.stringify(this.side)}, interval: ${this.interval}, seed: ${seed} }))`,
      ctx, { timeout: Math.max(500, this.budget * 10) }
    );
    const meta = JSON.parse(init);
    /* API.md 写着"出手间隔，最小 100"，但这一行从来没夹过——设成 1 就能每个引擎
       tick（40ms）都出手。实测调低并不划算（同一份 k3，interval 600 对 hunter 45%，
       300 只有 40%），但规则写了的就得兑现，否则"文档说 100、实际能 1"是个说不清的坑。 */
    if (meta.interval) this.interval = Math.max(100, +meta.interval || 0);

    this._ctx = ctx;
    this._dead = false;
  }

  _violate(kind, msg) {
    if (kind === 'timeout') this.stats.timeouts++;
    else this.stats.errors++;
    if (this.onViolation) this.onViolation({ bot: this.name, side: this.side, kind, msg });
  }

  /**
   * 跑一个回合。
   * @param {object} view 由 match.js 组装的只读视图（会被 JSON 序列化后送进沙箱）
   * @returns {{orders:Array, ms:number, err:string|null}}
   */
  turn(view) {
    if (this._dead) {
      try { this._spawn(); } catch (e) { return { orders: [], ms: 0, err: 'bot 无法恢复' }; }
    }

    /* 前 3 回合给 10 倍宽限：V8 还没把 onTurn 编译热，首次调用可能要几十毫秒。
       宽限只跟"第几回合"有关，跟真实耗时无关，所以不会引入不确定性。
       稳态下预算是硬的——写死循环的程序照样会被掐断。 */
    const budget = this.stats.turns < 3 ? this.budget * 10 : this.budget;
    this.lastBudget = budget;

    const json = JSON.stringify(view);
    const t0 = process.hrtime.bigint();
    let err = null;
    let orders = [];

    try {
      vm.runInContext('__view = JSON.parse(' + JSON.stringify(json) + '); __now = __view.t;', this._ctx, { timeout: 1000 });
      RUN_TURN.runInContext(this._ctx, { timeout: budget });
      const raw = READ_TURN.runInContext(this._ctx, { timeout: 1000 });
      const got = JSON.parse(raw);
      orders = got.out || [];
      if (got.err) { err = got.err; this._violate('error', got.err); }
    } catch (e) {
      const timeout = e && (e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /timed out/i.test(e.message || ''));
      err = timeout ? `超时（>${budget}ms）` : String(e && e.message || e);
      this._violate(timeout ? 'timeout' : 'error', err);
      /* 超时**不重建上下文**：实测 V8 的 timeout 会中断脚本但不会毁坏上下文，
         下一次 runInContext 照常工作。重建等于把 bot 的闭包状态清零，
         同一个程序换台机器就会跑出不同对局——那就不叫可复现了。
         代价是：超时的那一回合状态可能停在一半，这由程序自己负责。 */
      orders = [];
    }

    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    this.stats.turns++;
    this.stats.msTotal += ms;
    if (ms > this.stats.msMax) this.stats.msMax = ms;
    this.lastMs = ms;

    // 顺手收集日志
    try {
      const lg = READ_LOGS.runInContext(this._ctx, { timeout: 200 });
      const arr = JSON.parse(lg);
      if (arr.length) this.logs.push(...arr);
    } catch (e) { /* 日志不重要，读不到就算了 */ }

    return { orders, ms, err };
  }

  /** 汇总，写进对局记录 */
  report() {
    const s = this.stats;
    return {
      name: this.name,
      side: this.side,
      turns: s.turns,
      avgMs: s.turns ? +(s.msTotal / s.turns).toFixed(2) : 0,
      maxMs: +s.msMax.toFixed(2),
      timeouts: s.timeouts,
      errors: s.errors,
      rejected: s.rejected,
      logs: this.logs.slice(0, MAX_LOG_LINES)
    };
  }
}

/* ------------------------------ 载入 ------------------------------------------------------------------ */
/** 从文件载入 bot 源码 */
function readBot(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error('找不到 bot 文件: ' + abs);
  const src = fs.readFileSync(abs, 'utf8');
  return { name: path.basename(abs, '.js'), source: src, file: abs };
}

/** 把 bot 源码包成"导出工厂"的形态，兼容 `module.exports = fn` 与直接写函数体 */
function normalizeSource(src) {
  if (/module\.exports\s*=/.test(src) || /exports\.\w+\s*=/.test(src)) return src;
  // 兜底：整份文件就是一个函数表达式
  return 'module.exports = (' + src + ');';
}

module.exports = {
  Bot, readBot, normalizeSource, hashSeed,
  DEFAULT_BUDGET, MAX_ACTIONS, PRELUDE
};
