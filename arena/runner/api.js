/* ============================================================================
   机器人视图（View）构造与 API 装配
   ----------------------------------------------------------------------------
   一条硬规矩：**无论机器人在沙箱里跑还是在进程内跑，它看到的 api 必须一模一样。**
   所以这里只从引擎抓一次快照，序列化成纯数据，再由 makeApi 包成对象。
   内置基准机器人也走这条路径——不许它偷偷看到更多。

   快照里有什么、没有什么：
     有：所有存活棋子的位置/冷却/弹药、弹道、每子的合法目标、棋子价值、
         炮位坐标、双方九宫羁绊、兵种实际倍率、对局规则参数
     没有：随机数发生器的内部状态、未来的事件队列、还没落地的指令细节
   ========================================================================== */
'use strict';

const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];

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

/**
 * 从当前局面构造某个阵营的只读视图（纯数据，可 JSON 化）。
 * @param {object} X 引擎命名空间
 * @param {'r'|'b'} side
 */
function buildView(X, side) {
  const { G, CONFIG, VALUE, TYPE, T } = X;

  const pieces = [];
  const legal = {};

  for (const p of G.pieces) {
    if (!p.alive) continue;
    pieces.push({
      id: p.id, side: p.side, type: p.type, x: p.x, y: p.y, star: p.star,
      moving: p.moving ? { x: p.moving.to.x, y: p.moving.to.y, t1: p.moving.t1 } : null,
      cdEnd: p.cdEnd, ammo: p.ammo, busy: !!p.busyShot, q: p.queue.length,
      /* 兵过底线后会掉头往回走；不给这个字段，选手会把兵算成还在往前 */
      turned: p.type === 'S' ? !!p.turned : undefined,
      /* 这只兵复活过几次。0 = 还没死过（下次死只要 8 秒就回来），
         3 次以上就要等 64 秒——所以"送兵"是有代价的，而且是递增的。 */
      revives: p.type === 'S' ? p.revives : undefined
    });
    // 合法目标是公开规则推导出的信息，对双方都给全，免得"谁先问谁占便宜"
    const tg = T.genTargets(p, { x: p.x, y: p.y });
    legal[String(p.id)] = tg.map(t => ({ x: t.x, y: t.y, kind: t.kind }));
  }

  const rate = {};
  const bonds = {};
  for (const s of ['r', 'b']) {
    bonds[s] = X.bonds(s);
    rate[s] = {};
    for (const t of TYPES) {
      const d = X.effType(t, s);
      rate[s][t] = { spd: d.spd, cd: d.cd };
    }
  }

  return {
    side,
    t: G.t,
    pieces,
    shots: G.shots.map(s => ({ side: s.side, x: s.to.x, y: s.to.y, t1: s.t1 })),
    legal,
    values: VALUE,
    pads: { r: X.PADS.r.map(q => ({ x: q.x, y: q.y })), b: X.PADS.b.map(q => ({ x: q.x, y: q.y })) },
    bonds,
    rate,
    cfg: {
      moveMs: CONFIG.moveMs, cdRatio: CONFIG.cdRatio, maxMov: CONFIG.maxMov,
      reloadMs: CONFIG.reloadMs, shotSpeed: CONFIG.shotSpeed,
      intercept: CONFIG.intercept, policy: CONFIG.policy,
      drawMs: CONFIG.drawMs, maxMs: CONFIG.maxMs,
      eMax: CONFIG.eMax, eSpawnMs: CONFIG.eSpawnMs,
      types: TYPE
    }
  };
}

/**
 * 把视图包成 api 对象。字段与沙箱内 PRELUDE 的 makeApi 逐项对应，改一处必须改两处。
 * @param {object} v  buildView 的产物
 * @param {Function} rng 该阵营的 PRNG
 */
function makeApi(v, rng) {
  const all = v.pieces;
  const occ = new Map();
  for (const p of all) if (!p.moving) occ.set(p.x + ',' + p.y, p);
  const side = v.side;

  const api = {
    side,
    t: v.t,
    pieces: all,
    shots: v.shots,
    cfg: v.cfg,

    of(s) { return all.filter(p => p.side === s); },
    mine() { return all.filter(p => p.side === side); },
    foes() { return all.filter(p => p.side !== side); },

    at(x, y) {
      const q = occ.get(x + ',' + y);
      return q ? {
        id: q.id, side: q.side, type: q.type, x: q.x, y: q.y, star: q.star,
        turned: q.type === 'S' ? !!q.turned : undefined,
        revives: q.type === 'S' ? q.revives : undefined
      } : null;
    },

    legal(id) { return v.legal[String(id)] || []; },

    value(type, star) {
      const base = v.values[type] || 0;
      if (type === 'E' && star > 1) return Math.round(base * ([0, 1, 2.6, 6.5][star] || 1));
      return Math.round(base);
    },

    pads(s) { return v.pads[s] || []; },
    bonds() { return v.bonds[side]; },
    rate(type) { return v.rate[side][type]; },
    dist(a, b) { return Math.abs(a.x - b.x) + Math.abs(a.y - b.y); },
    rnd() { return rng(); }
  };
  return api;
}

/**
 * 校验机器人交上来的指令。只认 {id,x,y,append} 四个字段；
 * 越界 / 不存在 / 不是本方棋子的一律丢弃，并计入 rejected。
 */
function validate(orders, v, side) {
  const ok = [];
  let bad = 0;
  const byId = new Map();
  for (const p of v.pieces) byId.set(p.id, p);
  const COLS = 9, ROWS = 10;

  for (const o of orders || []) {
    if (!o || typeof o !== 'object') { bad++; continue; }
    const p = byId.get(+o.id);
    const x = +o.x, y = +o.y;
    if (!p || p.side !== side) { bad++; continue; }
    if (!Number.isInteger(x) || !Number.isInteger(y)) { bad++; continue; }
    if (x < 0 || x >= COLS || y < 0 || y >= ROWS) { bad++; continue; }
    ok.push({ id: p.id, x, y, append: !!o.append });
  }
  return { orders: ok, rejected: bad };
}

module.exports = { buildView, makeApi, validate, mulberry32, fnv1a, TYPES };
