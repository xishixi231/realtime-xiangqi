/* 对局工作线程：等主线程派活，打完一局领下一局。
   ----------------------------------------------------------------------------
   为什么是"一局一派"而不是"一次给一批"：
   批分发要先切块，快 worker 干完自己那块就闲了，慢的还在跑。
   实测切块版只快 1.27 倍，因为 4 个 worker 里最慢的那个决定了整体。
   改成动态派活后，快的多拿，总时间由"总量 ÷ 并行度"决定，而不是最慢那一块。 */
'use strict';
const { workerData, parentPort } = require('worker_threads');
const { playMatch } = require('./match');

const { players, common } = workerData;

function play(j) {
  const A = players[j.i];
  const B = players[j.j];
  const res = playMatch({
    red: j.aIsRed ? A.spec : B.spec,
    black: j.aIsRed ? B.spec : A.spec,
    seed: j.seed, record: common.record,
    jitterProfile: common.jitterProfile,
    config: common.config,
    budget: common.budget,
    interval: common.interval,
    adjudicate: common.adjudicate
  });
  /* 只回传聚合用得到的字段：完整 res 里可能挂着引擎内部引用，不能跨线程 */
  return {
    winner: res.winner, replay: res.replay,
    score: res.score,
    t: res.t,
    reason: res.reason,
    material: res.material,
    violations: (res.violations || []).map(v => ({ bot: v.bot, kind: v.kind })),
    rules: res.rules
  };
}

parentPort.on('message', m => {
  if (m.t === 'stop') { parentPort.close(); return; }
  if (m.t !== 'job') return;
  const res = play(m.job);
  parentPort.postMessage({ t: 'done', k: m.job.k, res });
  parentPort.postMessage({ t: 'ready' });
});

parentPort.postMessage({ t: 'ready' });
