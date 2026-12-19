/**
 * 无头运行环境：在 Node 的 vm 里给浏览器代码搭一套最小 DOM / Canvas 桩。
 *
 *   const env = require('./runner/env');
 *   const { X, R, App } = env.boot({ ui: true });     // 引擎 + 渲染 + 界面
 *   const { X }            = env.boot();             // 只要引擎（最快）
 *
 * 为什么用 vm 而不是直接 require：engine/xiangqi.js 是 UMD，require 也能跑；
 * 但 ui/render.js 与 ui/app.js 依赖 window/document，必须造环境。用 vm 还能顺手
 * 验证"引擎零 DOM"这条不变式——只要 ui:false 就跑不起来，说明有渲染代码漏进了引擎。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ARENA = path.resolve(__dirname, '..');

/* ----------------------------- Canvas 2D 桩 ----------------------------- */
function makeCtx() {
  const grad = { addColorStop() {} };
  const base = {
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    createPattern: () => null,
    measureText: t => ({ width: String(t).length * 8 }),
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    canvas: { width: 640, height: 710 }
  };
  // 任何没显式实现的 2D 方法都退化成空函数，避免逐个列举漏掉
  return new Proxy(base, {
    get(o, k) {
      if (k in o) return o[k];
      if (typeof k === 'symbol') return undefined;
      return (o[k] = () => {});
    },
    set(o, k, v) { o[k] = v; return true; }
  });
}

/* ------------------------------- 元素桩 -------------------------------- */
/* 高亮/蒙版/classList 这些在无头模式下没有意义，但必须存在且可调用。 */
function makeEl(id, tag) {
  const el = {
    id, tagName: (tag || 'div').toUpperCase(),
    textContent: '', innerHTML: '', className: '', value: '0',
    checked: false, disabled: false,
    style: new Proxy({}, { get: (o, k) => o[k], set: (o, k, v) => (o[k] = v, true) }),
    children: [], _h: {},
    classList: {
      _s: new Set(),
      add(...c) { c.forEach(x => this._s.add(x)); },
      remove(...c) { c.forEach(x => this._s.delete(x)); },
      contains(c) { return this._s.has(c); },
      toggle(c, on) { on === undefined ? (this._s.has(c) ? this._s.delete(c) : this._s.add(c)) : (on ? this._s.add(c) : this._s.delete(c)); }
    },
    addEventListener(t, fn) { (el._h[t] = el._h[t] || []).push(fn); },
    removeEventListener() {},
    dispatch(t, ev) {
      (el._h[t] || []).forEach(fn => fn(ev || { target: el, preventDefault() {}, clientX: 0, clientY: 0 }));
    },
    appendChild(c) { el.children.push(c); return c; },
    removeChild(c) { el.children = el.children.filter(x => x !== c); return c; },
    get firstChild() { return el.children[0]; },
    get childElementCount() { return el.children.length; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 710 }),
    getContext: () => makeCtx(),
    setAttribute() {}, focus() {}, blur() {},
    scrollTop: 0, scrollHeight: 0, width: 640, height: 710
  };
  return el;
}

/* ------------------------------- 主入口 -------------------------------- */
/**
 * @param {{ui?:boolean, files?:string[]}} opt
 * @returns {{X:object, R:object|null, App:object|null, els:Map, win:object, tick(ms:number):void}}
 */
function boot(opt) {
  opt = opt || {};
  const withUI = opt.ui !== false;

  const els = new Map();
  const document = {
    readyState: 'complete',
    _h: {},
    getElementById(id) {
      if (!els.has(id)) els.set(id, makeEl(id, id === 'cv' ? 'canvas' : 'div'));
      return els.get(id);
    },
    createElement(tag) { return makeEl('', tag); },
    createTextNode(t) { return { textContent: String(t) }; },
    addEventListener(t, fn) { (document._h[t] = document._h[t] || []).push(fn); },
    removeEventListener() {},
    dispatch(t, ev) { (document._h[t] || []).forEach(fn => fn(ev)); }
  };

  let now = 0;
  let rafQueue = [];
  const win = {
    devicePixelRatio: 1,
    _h: {},
    addEventListener(t, fn) { (win._h[t] = win._h[t] || []).push(fn); },
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '' })
  };

  const sandbox = {
    document, window: win, console,
    performance: { now: () => now },
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame() {},
    setTimeout: () => 0, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    Uint8ClampedArray, Math, Date, JSON, Set, Map, WeakMap, Promise,
    Array, Object, String, Number, Boolean, Error, RegExp,
    Infinity, NaN, parseInt, parseFloat, isNaN
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);

  const load = rel => {
    const p = path.isAbsolute(rel) ? rel : path.join(ARENA, rel);
    vm.runInContext(fs.readFileSync(p, 'utf8'), sandbox, { filename: path.basename(p) });
  };

  load('engine/xiangqi.js');
  if (withUI) { load('ui/render.js'); load('ui/app.js'); }

  if (!sandbox.Xiangqi) throw new Error('引擎未挂载 globalThis.Xiangqi');

  return {
    X: sandbox.Xiangqi,
    R: withUI ? sandbox.XiangqiRender : null,
    App: withUI ? sandbox.XiangqiApp : null,
    els, win, sandbox, load,
    /** 推进渲染循环 ms 毫秒（每 16ms 一帧），用于验证绘制路径不抛异常 */
    tick(ms) {
      const step = 16;
      let left = ms;
      while (left > 0) {
        now += step;
        const q = rafQueue; rafQueue = [];
        for (const fn of q) fn(now);
        left -= step;
      }
    }
  };
}

module.exports = { boot, makeEl, makeCtx };
