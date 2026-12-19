# 机器人 API

> **本文件是冻结契约。** 版本 `1.0`。
> 引擎内部怎么改都不许动这里写的字段；要加字段必须同时提升版本号并在 CHANGELOG 段落记录。
> 你的程序只要按这份文档写，就能在任何一场对局里跑。

---

## 一、最小可运行程序

新建 `arena/bots/submissions/my-bot.js`：

```js
module.exports = function myBot(ctx) {
  // ctx = { side: 'r'|'b', interval: 600, seed: 12345 }
  return {
    interval: 600,                    // 出手频率(ms)，可省略，默认用 ctx.interval

    onTurn(api) {
      const out = [];
      for (const p of api.mine()) {
        // 只有"闲着"的子能接新指令
        if (p.moving || p.busy || p.q || api.t < p.cdEnd) continue;
        const targets = api.legal(p.id);
        if (!targets.length) continue;
        const g = targets[0];
        out.push({ id: p.id, x: g.x, y: g.y, append: false });
      }
      return out;
    }
  };
};
```

跑起来：

```bash
node arena/runner/cli.js check --bot ./arena/bots/submissions/my-bot.js
```

---

## 二、契约

### 模块导出

```js
module.exports = function factory(ctx) {
  return {
    interval?: number,           // 出手间隔 ms，最小 100
    onTurn(api): Order[]         // 必须同步返回数组
  };
}
```

- 工厂函数**每局调用一次**，返回的对象在整局里复用——你可以把状态挂在闭包上。
- `onTurn` **必须同步**返回。返回 `Promise` 会被当作空数组（沙箱里没有 `async` 的运行条件）。
- 返回 `[]` 表示本回合不下令。
- 抛异常不会炸掉对局，该回合按"不下令"处理，并计入一次违规。

### ctx

| 字段 | 类型 | 说明 |
|---|---|---|
| `side` | `'r' \| 'b'` | 你执哪一方 |
| `interval` | number | 期望出手间隔（ms），可被返回值的 `interval` 覆盖 |
| `seed` | number | 本局分配给你的随机种子（确定性） |

### Order

```js
{ id: number, x: number, y: number, append?: boolean }
```

| 字段 | 说明 |
|---|---|
| `id` | 要下令的棋子 id。**必须是你自己的棋子**，否则整条丢弃 |
| `x, y` | 目标格点。可以不在 `api.legal(id)` 里——引擎会自己规划路径，但走不到就丢弃 |
| `append` | `true` = 追加到该棋子队列尾部；`false`/省略 = 替换队列（若该子正忙则排队） |

**限制**：单回合最多 **64** 条（超出的静默丢弃），单回合墙钟预算 **50ms**（可配）。

---

## 三、api

### 只读属性

#### `api.side`
`'r'` 或 `'b'`。

#### `api.t`
当前对局时间，单位 **毫秒**（整数）。这是判断冷却、计时的唯一依据。

#### `api.pieces`
**所有存活棋子**（双方都有）的快照数组。棋盘本来就是公开信息，不隐藏对手的子。

每个元素：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | number | 唯一 id，整局不变 |
| `side` | `'r'\|'b'` | |
| `type` | `'R'\|'H'\|'C'\|'E'\|'A'\|'K'\|'S'` | 见 RULES.md 兵种表 |
| `x, y` | number | 当前格。**移动中的子这里是出发格**（它已不占格） |
| `star` | number | 象的星级，其他兵种恒为 1 |
| `moving` | `{x, y, t1} \| null` | 正在移动时给出目标格与落地时刻；静止为 `null` |
| `cdEnd` | number | 冷却结束的绝对时刻（`api.t >= cdEnd` 才算冷却好了） |
| `ammo` | boolean | 炮：是否有弹药 |
| `busy` | boolean | 是否正在开炮（弹道飞行中） |
| `q` | number | 队列里还有几条指令 |
| `revives` | number \| undefined | **兵专用**：这只兵复活过几次。0 = 还没死过（下次死了 8 秒回来）；3 次以上要等 64 秒 |
| `turned` | boolean \| undefined | **兵专用**：`true` 表示它已踩过对方底线、正在往回走。其他兵种为 `undefined` |

> ⚠️ `api.pieces` 是**当回合的冻结快照**。同一回合内多次读取是同一份数据，
> 不会因为你下了令就更新。下一回合才看得到变化。

#### `api.shots`
飞行中的炮弹：`[{ side, x, y, t1 }]`。`t1` 是命中时刻。

#### `api.cfg`
规则参数副本：`moveMs, cdRatio, maxMov, reloadMs, shotSpeed, intercept, policy, drawMs, maxMs, eMax, eSpawnMs, types`。
`cfg.types` 是兵种基表（`spd` / `cd` / `nm`），注意它是**基础值**，不含羁绊修正——要算实际值用 `api.rate()`。

---

### 查询方法

#### `api.mine()` / `api.foes()` / `api.of(side)`
返回按阵营过滤的棋子数组。

#### `api.at(x, y)`
返回该格上**静止**的棋子，没有则 `null`。
移动中的棋子不占格，所以查不到——这是有意的。

#### `api.legal(id)`
返回该棋子当前所有合法目标：`[{ x, y, kind }]`。

`kind` 的含义：

| kind | 含义 | 备注 |
|---|---|---|
| `move` | 空格，走过去 | |
| `cap` | 敌子，走过去吃 | 目标必须静止 |
| `fire` | 隔炮架炮击 | 需要 `ammo`，有弹道飞行时间 |
| `shoot` | 直射（炮·直射羁绊） | 需要 `ammo`，打直线第一个敌子 |
| `merge` | 与同方同星象合并 | 合并后星级 +1 |

- 移动中的棋子返回 `[]`（它不能接新指令）。
- 冷却中的棋子**仍然返回目标**——能不能下令是你自己的判断（`api.t >= p.cdEnd`）。
- 对敌方棋子调用也返回结果（规则是公开的），但下的令会被校验拦掉。

#### `api.value(type, star?)`
棋子价值：车 900 / 马 400 / 炮 450 / 象 200 / 士 200 / 将 100000 / 兵 100。
象按星级放大（2 星 ×2.6，3 星 ×6）。

#### `api.pads(side)`
该方的两个炮位坐标 `[{x,y}]`。炮在炮位静止装填是 ×3 速度。

#### `api.bonds()`
本方当前激活的九宫羁绊：`{ A, E, R, H, C, EStar }`。
含义：`A` 士替死 / `E` 象疾行 / `R` 车免并发 / `H` 车马对调 / `C` 炮直射。
`EStar` 是九宫里那只象的**星级**（没有就是 0）——象升星后羁绊会更强，
行军耗时倍率 1 星 0.70 / 2 星 0.58 / 3 星 0.42，用 `api.rate('E')` 取即可。

#### `api.rate(type)`
本方该兵种**实际生效**的倍率：`{ spd, cd }`。
羁绊会改写它——**算耗时请用它，不要用 `cfg.types`**。
象的 `spd` 还跟九宫里那只象的星级有关（升星后更快），这里已经算进去了。
象的 spd 还跟九宫里那只象的星级有关（升星后更快），这里已经算进去了。

```js
const { spd, cd } = api.rate('R');
const perTile = api.cfg.moveMs * spd;        // 每格耗时
const cooldown = api.cfg.moveMs * api.cfg.cdRatio * cd;
```

#### `api.dist(a, b)`
曼哈顿距离，`a`/`b` 只要有 `x` `y` 就行。

#### `api.rnd()`
返回 `[0, 1)` 的随机数。**确定性**：同一局、同一回合序列，得到的序列完全一致。
它与你对手的随机流互相独立，不会互相污染。

---

## 四、确定性与可复现

同一份程序 + 同一颗种子 ⇒ **逐毫秒完全相同的对局**。

保证这一点的前提：
- 沙箱里的 `Date` 已确定化：`Date.now()` 返回 `api.t`；没有 `Promise` / 定时器，无法引入真实墙钟
- `Math.random` 被替换成按 `(种子, 阵营)` 播种的 PRNG
- `api.rnd()` 用的是同一个 PRNG 的下一段

所以：**不要试图用时间或外部状态做决策**。你拿不到，也拿不到好处。

调试时：

```bash
node arena/runner/cli.js match --red ./my.js --black builtin:greedy --seed 42
```

改一行代码，`--seed 42` 重跑，差异就是你的改动造成的。

---

## 五、日志

沙箱里可以用 `console.log / warn / error`。它们不会输出到终端，而是被收集起来：

```bash
node arena/runner/cli.js check --bot ./my.js        # 会打印前 10 条
```

每局最多保留 200 条。**请只在调试时打日志**——大量日志会拖慢对局，也更容易被截断。

---

## 六、常见错误

| 现象 | 原因 |
|---|---|
| 输出全是 `[]`，棋子不动 | 忘了过滤 `p.moving / p.busy / p.q / p.cdEnd`，把指令下给了忙着的子 |
| 指令被大量丢弃（`rejected` 很大） | `id` 不是自己的子，或 `x/y` 越界 / 非整数 |
| 对局很快输 | 没理解"移动中不可被吃"——你的子停在原地挨打 |
| 明明下了令却没动 | 并发已满 3 个；或目标不可达被引擎丢弃 |
| 程序在别处能跑，这里超时 | 读取了真实墙钟或其他宿主 API，或循环没有出口 |
| 分数抖动很大 | 没固定种子。用 `--seed` 固定下来再优化 |

---

## 七、CHANGELOG

- **1.0** — 从 `象棋8.html` 抽出竞技场时的快照。字段即上文。
