#!/usr/bin/env node
/* ============================================================================
   开赛 —— 跑一次，登记起点
   ----------------------------------------------------------------------------
   为什么要单独一个脚本：
     "什么时候算开赛"这件事，主办方没法自动知道（卷是人工发出去的），
     AI 也不会主动看表。参考的办赛项目用"解压出 clock.py 的时刻"当起点，
     但那依赖文件系统创建时间，且只在"解压到新目录"时才成立。

     这里换个更直接的办法：让**开赛变成一个动作**。跑这个脚本 = 开赛，
     它把当前时刻写进 .session.json，之后 clock.js 就有起点可算了。

   幂等：已经登记过就不覆盖，只把剩余时间念一遍。
   所以重复跑、忘跑后补跑，都不会把计时搞乱。
   ========================================================================== */
'use strict';
const path = require('path');
const clock = require('./runner/clock');

const MINUTES = 60;

function main() {
  const dir = process.cwd();
  const old = clock.read(dir);

  if (old) {
    console.log('');
    console.log('  这场已经开过表了，不重复登记。');
    console.log('');
    console.log(clock.render(old));
    console.log('');
    return 0;
  }

  clock.write(dir, {
    name: path.basename(dir),
    startedAt: new Date().toISOString(),
    minutes: MINUTES,
    sealedAt: null,
    sealFile: null
  });

  const s = clock.read(dir);
  console.log('');
  console.log('  开表。时限 ' + MINUTES + ' 分钟，从此刻起算。');
  console.log('');
  console.log(clock.render(s));
  console.log('');
  console.log('  随时看剩余时间：node clock.js');
  console.log('');
  return 0;
}

if (require.main === module) process.exitCode = main();
