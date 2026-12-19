/* 浏览器与正式裁判共用同一套随机流和参数表。 */
(function (root) {
'use strict';

/** mulberry32 —— 与引擎、沙箱预置同款，三处必须一致 */
function mulberry32(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fnv1a(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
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

const api = { mulberry32, fnv1a, ruleJitter, JITTER };
if (typeof module === 'object' && module.exports) module.exports = api;
else root.XiangqiRules = api;
})(globalThis);
