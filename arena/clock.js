#!/usr/bin/env node
/* 选手入口：node clock.js —— 看这场还剩多少时间。
   实现在 runner/clock.js，这里只是个转发，让选手少打几个字。 */
require('./runner/clock').main(process.argv.slice(2));
