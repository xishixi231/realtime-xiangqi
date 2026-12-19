/* ============================================================================
   音效层 —— 全部用 WebAudio 现场合成，不依赖任何音频文件
   ----------------------------------------------------------------------------
   为什么不用 <audio> + mp3：
     1. 这个工作区要求「双击 index.html 就能开」，file:// 下加载外部音频会被 CORS 挡；
     2. 几十 KB 的 mp3 不如几行振荡器，而且合成音可以按事件参数改音高。
   所以每一声都是 osc/noise + 包络，浏览器原生就能放。

   浏览器有个硬规矩：AudioContext 必须在**用户手势**里创建/恢复。
   所以真正发声前要先 unlock()（点击、按键时调一次即可）。

   事件映射（和引擎 addFx 的类型对齐）：
     burst  吃子       → 木质闷响 + 短噪声
     clash  对撞       → 金属撞击（两只失谐方波）
     sub    士替死     → 低沉的"咚"
     merge  象升星     → 上行三连音
     rebirth 补子/复活 → 轻铃
     ring   炮命中     → 短促爆点
     fizzle 炮打空     → 空放（低噪声扫）
     shot   开炮       → 火炮（低频扫 + 噪声）
     king   将死       → 长锣
     move   走子       → 木鱼轻击
   ========================================================================== */
(function (root) {
  'use strict';

  const KEY = 'xiangqi.sound';
  let ctx = null;
  let master = null;
  let enabled = true;
  try { enabled = localStorage.getItem(KEY) !== '0'; } catch (e) { /* 隐私模式 */ }

  const seen = typeof WeakSet === 'function' ? new WeakSet() : null;

  function unlock() {
    if (!ctx) {
      const AC = root.AudioContext || root.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = .55;
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  /* 一段带包络的振荡 */
  function tone(freq, dur, type, gain, slideTo, delay) {
    const t0 = ctx.currentTime + (delay || 0);
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type || 'sine';
    o.frequency.setValueAtTime(freq, t0);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(gain == null ? .3 : gain, t0 + Math.min(.012, dur * .2));
    g.gain.exponentialRampToValueAtTime(.0001, t0 + dur);
    o.connect(g); g.connect(master);
    o.start(t0); o.stop(t0 + dur + .02);
  }

  /* 噪声（吃子/撞击的"糙"感来源） */
  function noise(dur, gain, hp, delay) {
    const t0 = ctx.currentTime + (delay || 0);
    const n = Math.floor(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, n, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const f = ctx.createBiquadFilter();
    f.type = 'highpass';
    f.frequency.value = hp || 800;
    const g = ctx.createGain();
    g.gain.value = gain == null ? .18 : gain;
    src.connect(f); f.connect(g); g.connect(master);
    src.start(t0);
  }

  const SFX = {
    move(vol) {
      tone(520, .07, 'sine', .16 * vol, 430);
      noise(.05, .05 * vol, 1800);
    },
    cap(vol) {
      tone(150, .18, 'sine', .34 * vol, 70);
      noise(.12, .16 * vol, 700);
    },
    clash(vol) {
      tone(1180, .16, 'square', .12 * vol, 900);
      tone(1520, .14, 'square', .09 * vol, 1200);
      noise(.09, .12 * vol, 2200);
    },
    sub(vol) {
      tone(96, .3, 'sine', .3 * vol, 60);
    },
    merge(vol) {
      tone(660, .1, 'triangle', .2 * vol);
      tone(880, .1, 'triangle', .18 * vol, null, .07);
      tone(1180, .14, 'triangle', .16 * vol, null, .14);
    },
    rebirth(vol) {
      tone(880, .16, 'sine', .13 * vol, 1180);
    },
    ring(vol) {
      tone(760, .1, 'triangle', .16 * vol, 520);
      noise(.07, .1 * vol, 1400);
    },
    fizzle(vol) {
      noise(.18, .1 * vol, 500);
      tone(220, .16, 'sawtooth', .05 * vol, 90);
    },
    shot(vol) {
      tone(180, .28, 'sawtooth', .2 * vol, 60);
      noise(.2, .22 * vol, 350);
    },
    king(vol) {
      tone(70, 1.1, 'sine', .38 * vol, 48);
      tone(140, .9, 'triangle', .14 * vol, 90);
      noise(.5, .1 * vol, 200);
    },
    click(vol) {
      tone(680, .04, 'square', .1 * vol, 620);
    }
  };

  /* 每帧喂一次引擎的 fx 列表，只对"新出现"的放声 */
  function feed(fx) {
    if (!enabled || !ctx || !fx || !seen) return;
    for (const f of fx) {
      if (seen.has(f)) continue;
      seen.add(f);
      const fn = SFX[f.type];
      if (!fn) continue;
      /* 同一帧里多个同类事件会叠成噪音墙，按距离衰减一下 */
      fn(1);
    }
  }

  function play(name, vol) {
    if (!enabled) return;
    if (!unlock()) return;
    const fn = SFX[name];
    if (fn) fn(vol == null ? 1 : vol);
  }

  function toggle(force) {
    enabled = force == null ? !enabled : !!force;
    try { localStorage.setItem(KEY, enabled ? '1' : '0'); } catch (e) {}
    if (enabled) { unlock(); play('click'); }
    return enabled;
  }

  root.XiangqiAudio = { unlock, play, feed, toggle, get enabled() { return enabled; } };
})(typeof globalThis !== 'undefined' ? globalThis : this);
