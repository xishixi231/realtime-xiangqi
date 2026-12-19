/* ============================================================================
   回放播放器（浏览器 / Node 通用）
   ----------------------------------------------------------------------------
   回放文件里没有帧数据，只有「种子 + 规则参数 + 指令流」。
   因为引擎是确定性固定步长，把这些指令按时间重放一遍，就能逐毫秒复现整局。
   一局通常只有 3–8 KB，30000 局也不过几十 MB。

   用法：
     const player = XiangqiReplay.create(replayJson);
     player.step(1000);              // 推进 1000ms 模拟时间
     player.seekTo(45000);           // 跳到第 45 秒（内部从头重放，稳态约 1.5s/10min）
     player.draw();                  // 若页面上有 canvas，交给渲染层画
   ========================================================================== */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.XiangqiReplay = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
'use strict';

const X = root.Xiangqi
  || (typeof require === 'function' ? require('../engine/xiangqi.js') : null);
if (!X) throw new Error('replay/player.js 需要先载入 engine/xiangqi.js');

const R = root.XiangqiRender
  || (typeof require === 'function' ? (() => { try { return require('../ui/render.js'); } catch (e) { return null; } })() : null);

const SIM = X.SIM_STEP;

/**
 * 从头开始把引擎复位到回放的初始状态。
 * 注意：这里**不挂任何机器人**——所有指令都来自回放。
 */
function resetToStart(replay, verbose) {
  const v = !!verbose;
  X.CONFIG.verbose = v;
  X.Arena.start(Object.assign({ seed: replay.seed, verbose: v }, replay.config || {}));
  X.setSideBot('r', null);
  X.setSideBot('b', null);
}

/**
 * @param {object} replay  回放 JSON
 * @param {{maxMs?:number}} [opt]
 */
function create(replay, opt) {
  opt = opt || {};
  if (!replay || replay.format !== 'rts-xiangqi-replay') {
    throw new Error('不是合法的回放文件（缺 format 字段）');
  }
  const orders = (replay.orders || []).slice().sort((a, b) => a.t - b.t || a.i - b.i);
  const maxT = opt.maxMs || (replay.config && replay.config.maxMs) || X.CONFIG.maxMs;

  let idx = 0;
  let drawn = 0;

  resetToStart(replay, opt.verbose);

  const player = {
    replay,
    get t() { return X.G.t; },
    get G() { return X.G; },
    get over() { return !!X.G.over; },
    get duration() { return replay.result && replay.result.t || 0; },
    /** 已下达的指令条数 / 总条数 */
    get progress() { return orders.length ? idx / orders.length : 0; },

    /* 把 t 之前（含）的指令全部下达 */
    _flush() {
      const G = X.G;
      let n = 0;
      while (idx < orders.length && orders[idx].t <= G.t + 1e-9) {
        const o = orders[idx++];
        const p = G.byId.get(o.id);
        if (p && p.alive) {
          try { X.T.command(p, o.x, o.y, o.append, true); } catch (e) { /* 回放容错 */ }
        }
        if (++n > 4000) break;   // 防御：脏数据不至于死循环
      }
    },

    /**
     * 推进 ms 毫秒模拟时间。
     * 每走一步之前先下达"该时刻应下达"的指令——与原对局的下令时机完全一致。
     */
    step(ms) {
      const G = X.G;
      let n = Math.ceil((ms || 0) / SIM);
      while (n-- > 0 && !G.over) {
        this._flush();
        X.simulate(SIM);
        drawn++;
      }
      // 收尾：最后一步之后仍可能有一批指令
      if (G.over) this._flush();
      return G.over;
    },

    /** 直接推进到指定时刻（从头重放，所以可以往前跳） */
    seekTo(ms) {
      const target = Math.max(0, Math.min(ms, maxT));
      if (target >= X.G.t && !X.G.over) return this.step(target - X.G.t);
      // 往回跳：重来
      resetToStart(replay, opt.verbose);
      idx = 0;
      drawn = 0;
      return this.step(target);
    },

    /** 一步到底，用于校验回放是否复现了原始结果 */
    runToEnd() {
      const guard = Math.ceil(maxT / SIM) + 200;
      let n = guard;
      while (n-- > 0 && !X.G.over) {
        this._flush();
        X.simulate(SIM);
      }
      this._flush();
      return X.Arena.result();
    },

    draw() {
      if (R && typeof R.draw === 'function') R.draw();
    },

    /** 当前局面摘要，给界面用 */
    status() {
      const G = X.G;
      let r = 0, b = 0;
      for (const p of G.pieces) if (p.alive) (p.side === 'r' ? r++ : b++);
      return {
        t: G.t, over: G.over, alive: { r, b },
        captures: { r: G.captured.r, b: G.captured.b },
        steps: G.steps, orders: idx
      };
    }
  };

  return player;
}

/**
 * 校验回放：重放一遍，比对结果是否与文件里记录的一致。
 * 只要引擎版本没变，这必须严格相等；不等说明回放损坏或引擎被改过。
 */
function verify(replay) {
  const p = create(replay);
  const res = p.runToEnd();
  const want = replay.result || {};
  /* 比对的是**引擎层**胜负：回放只重跑到引擎判和为止，
     而正式结果是那之后按子力裁决出来的。两者本来就不是一回事，
     以前没暴露只是因为命中裁决的对局少。 */
  const wantW = want.engineWinner != null ? want.engineWinner : want.winner;
  const ok = res.t === want.t
    && (res.winner === wantW || (res.winner === 'draw' && wantW === 'draw'))
    && (res.captures.r === (want.captures ? want.captures.r : res.captures.r))
    && (res.captures.b === (want.captures ? want.captures.b : res.captures.b));
  return { ok, got: res, want };
}

return { create, verify, resetToStart };
});
