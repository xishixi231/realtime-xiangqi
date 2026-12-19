/**
 * hunter —— 威胁感知基准
 *
 * 与三个旧基准的根本差别：不是"看旁边有没有敌人"，而是把局面算成**时间**。
 *
 * 核心是四张表 + 一条时间轴：
 *
 *   danger[]  这一格现在能不能被吃掉（cap / fire / shoot）
 *             —— "我站的地方危不危险"
 *   reach[]   这一格敌子能不能一步走到（move 也算）
 *             —— "我把子落到这里安不安全"。两张图必须分开：
 *                引擎里吃子=走过去吃，落点是空格时 genTargets 只给 move 不给 cap，
 *                只统计 cap 的威胁图看不见"旁边那只车下一步正好走进来"。
 *                ★ 这两张图必须**同时**用在所有子的落点判断上。
 *                最初只把 reach 接进了将的 etaAt，非将子的落点还是只看 danger，
 *                结果车马炮一头扎进敌方九宫的空格——落地即死，还倒拿"安全"加分。
 *                30 局审计里车死 13 次，其中 4 次被敌将吃、4 次被敌士吃，
 *                全部来自这个盲区。
 *   screen[]  炮与将之间的连线格
 *             —— 直射羁绊下，空一条线的炮就能开火；往线上塞一个子，这条线立刻作废。
 *   cover     从某个格子能打到九宫里几格
 *             —— 驻防子该按"覆盖面"选址，不是按"离宫近"。这一条把胜率从 94% 抬到 98%。
 *
 * 时间轴（eta）：每个格子"最快多少毫秒后会被吃到"。
 *   · 冷却中的敌人也算（落地冷却 6.4 秒，这期间它就能咬人）
 *   · 移动中的敌人按"先落地（t1）、落地冷却、再过来"算
 *   · 炮不走路：同一条线 + 阻挡 0/1 → 冷却一结束就能打
 *   · 马、象按**步数**算，不是曼哈顿格数（把马的 3 格算成 3 个行军时间，
 *     等于把"下一秒就能吃的马"当成 20 秒后才到）
 *
 * 三条原则：
 *   1. 将的安全高于一切，而"危险"必须用时间衡量，不能用户格数
 *   2. 只做安全的吃子；不安全的交换宁可不动；将亲自吃子要额外过一道 eta 闸
 *   3. 落地即暴露（冷却期是唯一破绽），所以移动要往"没人能赶到"的格落
 *   4. 子力领先且时间过半 → 收工模式：缩回去、不换子，把领先带到终局
 */
function hunterBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';

  /* ========================== 权重表 ==========================
     所有"数字上的判断"都集中在这里。逻辑在下面，调参只动这里——
     arena/tools/tune.js 就是靠正则替换这一整块做参数搜索的。
     每一项后面都写了"它换来什么"，改之前先读那行注释。 */
  const W = {
    /* --- 将的安全（时间模型，单位毫秒） --- */
    kReact: 9000,        // eta 低于这个值才让将动：越小越稳，太大会被"落地即贴脸"的炮偷死
    kEtaCap: 30000,      // eta 封顶：再远也没有意义，否则将一路跑到宫角
    kEta: 14,            // 落点 eta 的权重（每毫秒）
    kCnt: 2600,          // 落点被几个敌人覆盖的惩罚
    kCenter: 900,        // 偏离九宫中心的惩罚：保留退路
    kMob: 9000,          // 落点还剩几个安全邻格（将的退路，不是格数）
    kCover: 4200,        // 落点有几个己方子能还手（将活在自己火力网里）
    kShot: 200000,       // 正在挨炮时必须挪的加分

    /* --- 吃子 --- */
    capMul: 1.25,        // 吃子收益 = 目标身价 × capMul
    capTradeWin: 0.9,    // 落地会被反吃时：交换差额的权重
    capTradeRisk: 0.55,  // 落地会被反吃时：自身身价的扣分
    capRaceMul: 0.45,    // 每个"能在冷却期内赶到"的敌人扣多少
    pawnHome: 220,       // 吃掉进了我方半场的敌兵（它专门拆我的士和马）
    cannonHunt: 500,     // 吃掉敌方炮——8 个败局凶器全是炮
    killerTrade: 1400,   // 士已耗光时，换掉贴到九宫边的敌车/炮/马（= 给将续一条命）
    threatener: 1.2,     // 吃掉"此刻正瞄准我"的那个子

    /* --- 落点安全（其他子） --- */
    flee: 1.9,           // 当前就在别人嘴里：跑掉的加分（太猛会让全方乱窜）
    threatPen: 2.5,      // 落到敌人当下就能吃到的格子：扣自身身价 × 这个数
    racersGood: 0.28,    // 冷却期内没人能赶到：加分
    racersBad: 1.3,     // 每有一个能赶到：扣分
    rushPen: 2,          // 敌人正朝着我这个落点飞过来

    /* --- 防守 --- */
    guardNeed0: 2,       // defcon 0 时留几个驻防子
    guardNeed1: 3,
    guardNeed2: 4,
    guardW0: 0,          // 回防引力：每个"更靠近入侵者"的格加多少分
    guardW1: 26,
    guardW2: 80,
    guardWThin: 10,      // 士少于 2 个时的回防引力
    homeFloor: 2,        // 家里剩这么少的人就不许再出去
    homeBack: 600,       // 回家加分

    /* --- 进攻 --- */
    pushW0: 3,           // defcon 0 时"靠近敌将"每格的收益
    pushW1: 1,
    pushW2: 0,
    pushEndgame: 10,     // 残局一击致命
    hitKing: 702,        // 站到能打到敌将的线上
    hitKingSafe: 260,    // 而且落点安全
    hitGuard: 300,       // 能打到敌士（护盾）
    mergeW: 260,         // 象合并升星的分数
    mergeThreat: 390,    // 升星落点在敌人嘴里时的扣分
    elephantCross: 400,  // 象过河的惩罚
    ringGood: 320,       // 驻防子在九宫外围一圈
    ringBad: 200,        // 离九宫太远的惩罚基数
    screen: 500,         // 站到"炮与将之间的那条线"上（用身体挡炮）
    cover: 120           // 驻防子：从这一格能覆盖几个宫格（每个）
  };

  function idx(x, y) { return y * 9 + x; }

  function inPalace(x, y, side) {
    if (x < 3 || x > 5) return false;
    return side === 'r' ? (y >= 7 && y <= 9) : (y >= 0 && y <= 2);
  }

  /** 到己方九宫矩形的最短曼哈顿距离，0 = 已在宫内 */
  function palaceDist(x, y, side) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const y0 = side === 'r' ? 7 : 0;
    const y1 = side === 'r' ? 9 : 2;
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  }

  /** 兵前进方向：红向上(y-1)，黑向下(y+1) */
  function fwd(side) { return side === 'r' ? -1 : 1; }

  /**
   * 敌子最快能在多少毫秒后吃到我落在 (gx,gy) 的子？
   *
   * 三件事必须一起算，少一件就会漏掉一整类杀着：
   *
   *   1. **冷却剩余** —— 刚落地的子暂时动不了。
   *   2. **步数** —— 不是曼哈顿格数。车炮沿直线走，格数=时间；
   *      但马是"日"字一步、象是斜着一步滑 2–4 格，
   *      把马的 3 格算成 3 × 每格耗时，等于把"下一秒就能吃的马"当成 20 秒后才到。
   *      s1021 的将就是这么被吃掉的：以为红马离得远，其实一步就到。
   *   3. **它自己还在路上** —— 移动中的子先要落到自己的落点（t1），落地冷却，再从落点过来。
   *      旧代码把移动中的敌人整个跳过（理由"它此刻不占格"），
   *      但"现在吃不了"不等于"十秒后吃不了"，s1077 的红炮就是落地即贴脸。
   */
  function foeEtaPre(f, gx, gy, t) {
    const dx = Math.abs(f.x - gx), dy = Math.abs(f.y - gy);
    const cdLeft = f.cdEnd > t ? f.cdEnd - t : 0;

    /* 一步能不能到（不管中间有没有阻挡，这里只求"够快到"） */
    function oneStep(tp, ax, ay) {
      const adx = Math.abs(ax), ady = Math.abs(ay);
      if (tp === 'H') return (adx === 1 && ady === 2) || (adx === 2 && ady === 1);
      if (tp === 'E') return adx === ady && adx >= 1 && adx <= 4;
      return false;
    }

    /* 静止状态下的行军时间 */
    function walk(tp, ax, ay) {
      const adx = Math.abs(ax), ady = Math.abs(ay);
      if (oneStep(tp, ax, ay)) return f.per;
      if (tp === 'H' || tp === 'E') {
        /* 两步以上：粗略按"两跳"估，宁可高估威胁 */
        return f.per + f.cdMs + f.per;
      }
      return (adx + ady) * f.per;
    }

    if (!f.moving) return cdLeft + walk(f.type, dx, dy);

    const land = f.t1 > t ? f.t1 - t : 0;
    /* 落点**就是**目标格：它是走过来吃，落地那一下就已经吃掉了，不用等冷却。
       漏掉这一点会把 eta 多算一整个冷却（4–6.4 秒），而 kReact 只留了 9 秒余量——
       一个 3 秒后落地的敌子会被算成 9.4 秒，将于是判断"还来得及"，原地不动，
       然后被落地那一下吃掉。s1336、s1119 都是这么死的（复盘显示"死因是移动中的子落地"）。 */
    if (f.tx === gx && f.ty === gy) return land;
    return land + f.cdMs + walk(f.type, f.tx - gx, f.ty - gy);
  }

  /**
   * 从 (fx,fy) 到 (tx,ty) 之间隔了几个子（不含两端）。
   * 车要 0，炮要 1，象要 0。board 是 90 格占用表。
   */
  function blockers(board, fx, fy, tx, ty) {
    const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
    const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
    let x = fx + dx, y = fy + dy, n = 0;
    let guard = 0;
    while ((x !== tx || y !== ty) && guard++ < 12) {
      if (board[y * 9 + x]) n++;
      x += dx; y += dy;
    }
    return n;
  }

  /**
   * 站在 (gx,gy) 的这个兵种，能不能打到目标子？
   * 这是"位置价值"的核心：车马炮并不是离敌将越近越好，
   * 而是**站到能打到它的那条线/那个日字上**才好。
   */
  function canHit(type, gx, gy, target, board, side) {
    const tx = target.x, ty = target.y;
    const dx = tx - gx, dy = ty - gy;
    const adx = dx < 0 ? -dx : dx;
    const ady = dy < 0 ? -dy : dy;
    if (!dx && !dy) return false;

    if (type === 'R') {
      if (dx && dy) return false;
      return blockers(board, gx, gy, tx, ty) === 0;
    }
    if (type === 'C') {
      if (dx && dy) return false;
      return blockers(board, gx, gy, tx, ty) === 1;
    }
    if (type === 'H') {
      if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
      const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
      const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
      return !board[ly * 9 + lx];                    // 蹩马腿
    }
    if (type === 'S') {
      const dir = side === 'r' ? -1 : 1;
      if (dx === 0 && dy === dir) return true;
      const crossed = side === 'r' ? gy <= 4 : gy >= 5;
      return crossed && ady === 0 && adx === 1;
    }
    return false;
  }

  return {
    interval: 300,

    onTurn(api) {
      const t = api.t;
      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];

      const foeKing = foes.find(p => p.type === 'K') || null;
      const myKingP = mine.find(p => p.type === 'K') || null;

      /* ================= 1. 敌威胁图 =================
         只统计**静止且已就绪**的敌子：
           · 移动中的子不能吃人（它不占格）
           · 冷却中的子当下吃不了我，我还有时间反应
         把冷却中的也算进来会让将不停地瞎跑——实测那样反而死得更快。

         两张图，缺一不可：

           danger[] —— 这一格现在我能不能被**吃掉**（cap / fire / shoot）。
                       用来判断"我现在站的地方危不危险"。

           reach[]  —— 这一格敌子能不能**一步走到**（move 也算）。
                       用来判断"我把子落到这里安不安全"。

         为什么必须分开：引擎里"吃子 = 走过去吃"，走过去的落点若是敌方子，
         落地即吃。而落点是**空**的时候，genTargets 只给 'move'，不给 'cap'。
         于是"我落在一个空格上，旁边一只车下一步正好走进来"这种事，
         danger[] 完全看不见——实测就是这样被吃的：
         将落到 (5,8)，隔壁的车没有任何'cap'目标，(5,8) 在它眼里是'空'，
         于是 danger 说安全，将落地就被吃。 */
      const danger = new Array(90).fill(null);   // 能被吃
      const reach = new Array(90).fill(null);    // 能被走到 / 能被吃
      const readyFoe = [];                       // 现在就具备吃子能力的敌子
      let kHits = 0;                             // 此刻能打到"我将所在格"的敌子数
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || f.busy || t < f.cdEnd) continue;
        readyFoe.push(f);
        const ls = api.legal(f.id);
        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const k = idx(g.x, g.y);
          if (!reach[k] || api.value(f.type) < api.value(reach[k].type)) reach[k] = f;
          if (myKingP && g.x === myKingP.x && g.y === myKingP.y) kHits++;
          if (g.kind !== 'cap' && g.kind !== 'fire' && g.kind !== 'shoot') continue;
          const cur = danger[k];
          if (!cur || api.value(f.type) < api.value(cur.type)) danger[k] = f;
        }
      }

      /* 我方九宫是否还有士（决定"将能不能白死一次"） */
      let myGuard = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'A' && inPalace(p.x, p.y, SIDE)) myGuard++;
      }
      /* 对方九宫是否还有士（决定"吃将"是白赚还是真赢） */
      let foeGuard = 0;
      const foeGuardList = [];
      for (let i = 0; i < foes.length; i++) {
        const p = foes[i];
        if (p.type === 'A' && inPalace(p.x, p.y, FOE)) { foeGuard++; foeGuardList.push(p); }
      }

      /* 对方有没有「炮·直射」羁绊：有的话，空一条线的炮也能直接打，
         判断炮的威胁时就不能只数"是否恰好隔一个子"。 */
      const foeBondC = !!(api.bonds(FOE) || {}).C;

      /* 占用表：判断车/炮的路径、马的蹩腿 */
      const board = new Array(90).fill(null);
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) board[idx(p.x, p.y)] = p;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) board[idx(f.x, f.y)] = f;
      }

      /* ================= 1.5 炮的"屏幕位" =================
         直射羁绊成立时，炮和将之间**一个子都没有**就能开火，而且炮不用走过来——
         这是全部败局的共同凶器。解法只有三个：吃炮、挪将、或者**往那条线上塞一个子**。
         前两个代价高（吃炮要跑过去、挪将只能挪一格），第三个性价比最高：
         任何子都能当屏幕，塞进去这条线立刻就废了。
         这里预先算出"哪些格子塞进去能挡住一条正在瞄准将的炮线"。 */
      const screen = new Array(90).fill(0);
      {
        const myKing = mine.find(p => p.type === 'K');
        if (myKing) {
          for (let i = 0; i < foes.length; i++) {
            const f = foes[i];
            if (f.type !== 'C' || !f.ammo) continue;
            if (f.y !== myKing.y && f.x !== myKing.x) continue;
            /* 隔 0 个子：直射（需要羁绊）；隔 1 个子：普通隔子打。
               两种情况都可以靠再加一个子破解，所以都算需要屏幕。 */
            if (blockers(board, f.x, f.y, myKing.x, myKing.y) > 1) continue;
            const dx = f.x === myKing.x ? 0 : (myKing.x > f.x ? 1 : -1);
            const dy = f.y === myKing.y ? 0 : (myKing.y > f.y ? 1 : -1);
            let x = f.x + dx, y = f.y + dy;
            let guard = 0;
            while ((x !== myKing.x || y !== myKing.y) && guard++ < 12) {
              screen[idx(x, y)] = 1;
              x += dx; y += dy;
            }
          }
        }
      }

      /* 飞行中的炮弹：这是唯一"不走过去也能杀你"的东西。
         之前完全没看 api.shots，结果是炮弹已经出膛了还在原地算别的。 */
      const incoming = new Array(90).fill(0);
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE) continue;
        const kk = idx(sh.x, sh.y);
        if (!incoming[kk] || sh.t1 < incoming[kk]) incoming[kk] = sh.t1;
      }

      /* ================= 2. 谁在威胁我的九宫 =================
         敌子一旦贴到九宫边上，必须有人去处理——实测不处理的话，
         一个车能在九宫角上待十几秒，把我的将活活憋死。 */
      let intruder = null, intruderD = 99, minPD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = palaceDist(f.x, f.y, SIDE);
        if (d < minPD) minPD = d;
        if (d <= 2 && d < intruderD) { intruderD = d; intruder = f; }
      }

      /* 威胁分级：不能一套权重走天下。
         等级 0 = 后方安稳，全力进攻；等级 2 = 敌人已到宫门，全员回防。 */
      const defcon = minPD <= 1 ? 2 : (minPD <= 3 ? 1 : 0);
      /* 士是对付"将死"的两条命。士少于 2 个就进入乌龟模式：
         多留护卫、更早回防——实测士被吃光之后，将就只剩一个格子等人来杀。 */
      const thinGuard = myGuard < 2;

      /* ================= 2.5 收工模式 =================
         比赛有 600 秒上限，超时按子力定胜负。子力领先时最划算的做法不是继续换子，
         而是把领先保住：缩回自家半场、不再压上、不做有风险的交换。
         实测两局都是这样输的——赢了 800 子力，剩 100 秒还在进攻，
         最后一个子被吃掉、将也被摸掉，明明只要站着不动就赢。 */
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) myMat += api.value(mine[i].type, mine[i].star);
      for (let i = 0; i < foes.length; i++) foeMat += api.value(foes[i].type, foes[i].star);
      const maxMs = (api.cfg && api.cfg.maxMs) || 600000;
      const frac = t / maxMs;
      const lead = myMat - foeMat;
      /* 门槛必须跟剩余时间联动，不能只用一个固定的 400。
         s1651 就是 594.5 秒时领先 360，卡在 400 门槛下面，
         于是它继续往前压，最后一个兵摸掉将——而它只要缩着不动就赢了（超时按子力判）。
         越往后越便宜：最后 10% 时间里哪怕只领先一个卒，也该收工了。 */
      const protect = lead > 0 &&
        (frac > 0.85 ||
         (frac > 0.7 && lead >= 400) ||
         (frac > 0.55 && lead >= 900));
      /* （试过在"士耗光 + 领先"时提前进入收工模式，想让将早点躲起来。
         结果对局从 150 秒被拖到 500–600 秒，反而给了对手更多摸将的机会，
         s1336 当场就输了。收工模式是"别再换子"，不是"别再防守"，
         用错地方就是把自己关进笼子里。） */

      /* 士是"将死一次"的保险。士一个不剩时，将就是一次性的：
         赢 100 个子不如将不死。这时全场收缩，不再压上。
         三局败局没有一局是"子力不够"，全是"将被人摸掉"。 */
      const noGuard = myGuard === 0;

      let guardW = defcon === 2 ? W.guardW2 : (defcon === 1 ? W.guardW1 : (thinGuard ? W.guardWThin : W.guardW0));
      if (protect || noGuard) guardW = Math.max(guardW, W.guardW2);
      /* 残局：对面子不多了，它护不住将，这时候该一拳打死而不是继续巡逻。
         实测子力领先 1300 还输的局，都是残局里还在跟对方少量子"对峙"。 */
      const endgame = foes.length <= 6;
      let pushW = endgame && defcon === 0 ? W.pushEndgame
                  : (defcon === 2 ? W.pushW2 : (defcon === 1 ? W.pushW1 : W.pushW0));
      /* 试过"对方士光了就全力压上（pushW=16）"，实测 heuristic 从 98 掉到 94：
         四局是子力领先 1500–2200 却被将死——压上把后方抽空了，而敌方的兵是无限复活的，
         后方永远有人在往九宫走。这个方向放弃，留在这里当记录。 */
      if (protect || noGuard) pushW = 0;   // 收工模式：领先了就不再往前压

      /* 我方半场还留着多少子？全跑出去进攻，后方就是一条空走廊。
         实测子力领先 800 还会被将死，就是因为家里一个人都没有。 */
      let homeCount = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'K') continue;
        const inHome = SIDE === 'r' ? p.y >= 5 : p.y <= 4;
        if (inHome) homeCount++;
      }

      /* 预处理敌子：把每格耗时和冷却剩余提前算好。
         内层循环里每调一次 api.cfg / api.rate 都是属性访问开销，
         候选动辄几百个，加起来会顶到 50ms 预算。 */
      const foeInfo = [];
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const tb = (api.cfg.types && api.cfg.types[f.type]) || null;
        foeInfo.push({
          id: f.id,
          x: f.x, y: f.y, type: f.type,
          ammo: !!f.ammo,
          moving: !!f.moving, busy: !!f.busy,
          cdEnd: f.cdEnd,
          per: api.cfg.moveMs * ((tb && tb.spd) || 1),
          /* 落地后要冷却多久——用来算"移动中的敌人还有多久能咬到我" */
          cdMs: api.cfg.moveMs * api.cfg.cdRatio * ((api.rate(f.type) || {}).cd || 1),
          tx: f.moving ? f.moving.x : f.x,
          ty: f.moving ? f.moving.y : f.y,
          t1: f.moving ? f.moving.t1 : 0
        });
      }

      /**
       * 某个格子"还有多少毫秒就会落到敌人嘴里"。
       * = 所有静止敌子里，最快能吃到这一格的那个的时间。
       *
       * 三种威胁要用三把尺子量，混在一起就会漏：
       *
       *   1. **炮** —— 它不走路，隔着恰好一个阻挡就开火。用"曼哈顿格数 × 每格耗时"
       *      估算炮的威胁，等于把一门 3 格外的炮当成还要走 19 秒：
       *      实测 8 个败局，凶器**全部**是炮，6 局我方子力还领先。
       *      所以炮要单独算：同一条直线上、中间正好一个子 → 冷却一结束就能打，eta = 冷却剩余。
       *
       *   2. **已经能吃到这一格的子** —— danger[] 就是"当下可吃"的集合，
       *      里面的人 eta 直接记 0，不用再算行军时间。
       *
       *   3. **其余走过来的子** —— 曼哈顿 × 每格耗时 + 冷却剩余，够用。
       */
      function etaAt(gx, gy) {
        let best = 1e9, n = 0;
        /* 这一格现在就能被"走进来/吃掉" → 落地即死 */
        if (danger[idx(gx, gy)] || reach[idx(gx, gy)]) { best = 0; n = 1; }

        for (let i = 0; i < foeInfo.length; i++) {
          const f = foeInfo[i];

          let e;
          /* 炮的射击几何只对"现在站着的炮"成立；移动中的炮按行军算（下面的 else 分支）。
             试过用"它将要落到的格子"来算射界，结果 98/100 掉到 95/100——
             因为落位预测太悲观，几乎每个宫格都变成"必死"，将反而乱窜。
             这个方向的收益不如它的副作用，先留着不动。 */
          if (f.type === 'C' && f.ammo && !f.moving) {
            /* 炮有两种杀法：
                 · 「隔子打」——同一条线上、中间**恰好一个**子（普通炮）
                 · 「直射」——对方的「炮·直射」羁绊一旦成立，
                   同一条线上中间**一个子都没有**也能打，这是最容易忽略的杀着。
               旧代码只判"恰好一个阻挡"，于是"一条空线上的炮"被当成没有威胁；
               实测 s1077 的红炮就是贴着将、零阻挡，一口吃掉的。 */
            const sameLine = (f.x === gx || f.y === gy);
            let open = false;
            if (sameLine) {
              const b = blockers(board, f.x, f.y, gx, gy);
              open = (b === 1) || (foeBondC && b === 0);
            }
            e = open ? Math.max(0, f.cdEnd - t) : 1e9;
            /* 它也可以走过来再打，两者取更快的那条路 */
            const walk = foeEtaPre(f, gx, gy, t) + 6500;
            if (walk < e) e = walk;
          } else {
            /* 静止的按行军算；移动中的按"先到落点 + 落地冷却 + 再过来"算 */
            e = foeEtaPre(f, gx, gy, t);
          }

          /* 马要额外算一层"几何威胁"：不看蹩马腿，只要是个日字就算。
             因为蹩马腿的"腿"随时会消失——最讽刺的一种是**挡腿的那个子被吃掉**。
             实测 s1574：将吃掉 (4,8) 的黑炮，而那门炮正好是黑马的马腿，
             炮一死腿就通了，马立刻把将吃掉。这种"我这一走，反而给他让路"
             的局面，靠 api.legal 是永远看不见的——它算的是"现在"，不是"我落子之后"。 */
          if (f.type === 'H' && !f.moving) {
            const ax = Math.abs(f.x - gx), ay = Math.abs(f.y - gy);
            if ((ax === 1 && ay === 2) || (ax === 2 && ay === 1)) {
              const eh = Math.max(0, f.cdEnd - t) + 2000;
              if (eh < e) e = eh;
            }
          }

          if (e < best) best = e;
          if (e < 12000) n++;
        }
        return { eta: best, n: n };
      }

      /* ================= 3. 角色分工 =================
         从 (gx,gy) 站一个 type 的子，能打到九宫里几个格子？
         这是"驻防位置好不好"的唯一标准：守卫的价值不是离宫近，
         而是能不能真的管到宫里那九个格子。 */
      function coverage(type, gx, gy) {
        let n = 0;
        const ys = SIDE === 'r' ? [7, 8, 9] : [0, 1, 2];
        for (let yi = 0; yi < 3; yi++) {
          const y = ys[yi];
          for (let x = 3; x <= 5; x++) {
            if (x === gx && y === gy) continue;      // 自己站的那格不算覆盖
            if (canHit(type, gx, gy, { x: x, y: y }, board, SIDE)) n++;
          }
        }
        return n;
      }

      /* 留几个子驻防：离九宫最近的车/马/炮（兵不算，兵只会往前走）。
         他们平时**静止待命**——静止的子照样能吃掉走进来的敌人，
         而且不占并发名额，这样进攻端仍然有完整的并发位。

         人数随威胁等级浮动：家门口安静时只留 2 个（保证进攻力），
         敌人已经杀进来时加到 4 个——实测固定 2 个挡不住 3 个一起来。 */
      const guardNeed = (protect || noGuard) ? 4
        : (defcon === 2 ? W.guardNeed2 : (defcon === 1 ? W.guardNeed1 : W.guardNeed0));
      const guardIds = {};
      {
        const cand = [];
        let hasCar = false;
        for (let i = 0; i < mine.length; i++) {
          const p = mine[i];
          if (p.type === 'K' || p.type === 'S') continue;
          if (p.type === 'R') hasCar = true;
          cand.push(p);
        }
        cand.sort((a, b) => palaceDist(a.x, a.y, SIDE) - palaceDist(b.x, b.y, SIDE));
        for (let i = 0; i < cand.length && i < guardNeed; i++) guardIds[cand[i].id] = 1;
      }

      /* ================= 4. 并发名额 ================= */
      let movingNow = 0;
      /* （试过按「车·免并发」规则把从九宫出发的车排除在名额统计之外——引擎的
         movingCount 确实会跳过它，模型上是对的。但实测三个种子区间里
         heuristic 从 97/95 掉到 93/93，只有 base 90000 略升（96）。
         原因大概是名额一多，同时在路上的子就多，别处的破绽跟着变多；
         "多发一条指令"本身不是收益。模型正确不等于着法更强，已回退。） */
      for (let i = 0; i < mine.length; i++) if (mine[i].moving) movingNow++;
      const maxMov = (api.cfg && api.cfg.maxMov) || 3;
      const slots = Math.max(0, maxMov - movingNow);

      /* ================= 3.5 将的保命名额 =================
         并发名额是**全局**的。三个进攻子一占满，将就算看见了威胁也发不出指令——
         "将的让位排在最前面"这一条在 take() 里毫无意义，
         因为 count >= lim 会直接把它的动作丢掉。

         kingwatch 实测 s1385：最后 7 秒将空闲、两颗敌子能打到它、空名额 0，
         连续 20 轮一条指令都没发出去，然后被吃。
         这不是权重问题，是调度问题——再好的判断，发不出指令等于没有。

         将的处境要提前看：它现在可能在冷却（起不了身），
         但冷却一结束就必须有名额可用，所以名额要**提前**留，不能等它空了才留。 */
      /* 只在"此刻已经有敌子能打到将"时才认危险。
         试过放宽成 etaAt(将) < 20 秒，结果 heuristic 直接崩到 85/100：
         那个条件几乎永远成立，于是常年只给两个并发名额，进攻端瘫掉，
         子力反而被打到 700/1820。判据必须窄，宁可漏报不能常态化。 */
      const kingAtRisk = kHits > 0;

      /* ================= 4. 候选动作打分 ================= */
      const acts = [];

      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        /* 只有真正闲着的子能接新指令 */
        if (p.moving || p.busy || p.q || t < p.cdEnd) continue;

        const base = api.value(p.type, p.star);
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        /* 这个子落地后要冷却多久（也就是暴露多久）——每个子算一次就够 */
        const myCd = api.cfg.moveMs * api.cfg.cdRatio *
                     ((api.rate(p.type) || {}).cd || 1);

        const curK = idx(p.x, p.y);
        const curThreat = danger[curK];
        const isKing = p.type === 'K';

        /* ---------- 将：按"时间"决定走不走 ----------
           将每动一格 6.5s、落地冷却 6.4s，这 13 秒它是活靶，所以不能一有风吹草动就跑。
           但"危险"必须用**时间**而不是**格数**来衡量：
           隔壁一只正在冷却的车，按格数是 1 格（看着不急），
           按时间是"6.4 秒后它就能过来"，这才是真正的截止时间。

           判据：当前格的 eta（最快被吃到还有多久）小于 9 秒才动。
           9 秒的来源：起步即离开 occ（不可被吃），所以只要在敌人落刀之前起身就安全，
           而起步只需要一瞬间，留 9 秒纯粹是给"这一轮没排上名额"留余量。 */
        if (isKing) {
          let rushing = false;
          for (let j = 0; j < foes.length; j++) {
            const f = foes[j];
            if (f.moving && f.moving.x === p.x && f.moving.y === p.y) { rushing = true; break; }
          }
          const curShot = incoming[curK] ? incoming[curK] - t : 1e9;
          const curEta = Math.min(etaAt(p.x, p.y).eta, curShot);
          if (!rushing && curEta > W.kReact) continue;
        }

        /* ---------- 士：守九宫才有"替死" ---------- */
        if (p.type === 'A' && !curThreat) continue;

        /* ---------- 驻防子：没人打进来就待命 ----------
           静止的守卫照样能吃掉走进来的敌人（吃子是"走过去吃"，
           只要敌人落到我嘴边就行），而且不占并发名额。 */
        const isGuard = !!guardIds[p.id];
        if (isGuard) {
          const pd = palaceDist(p.x, p.y, SIDE);
          if (!intruder && pd <= 2 && !curThreat) continue;   // 位置到位，待命
        }

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const k = idx(g.x, g.y);
          const threat = danger[k];
          /* 落点安全必须同时看 danger[] 和 reach[]，缺一个就会漏掉一整类。
             引擎里吃子 = 走过去吃，所以"敌子下一步能走进这一格"其实等于
             "我落地后立刻能被吃"。而 danger[] 只收 cap/fire/shoot：
             格子是**空**的时候，敌子眼里它是 'move' 而不是 'cap'，
             于是 danger[] 说这格安全，代码还额外给一份"没人能赶到"的加分。

             这就是为什么车马炮会一头扎进敌方九宫：空格看着安全，落地即死。
             30 局漏子审计里，车一共死 13 次，其中 4 次被敌将吃、4 次被敌士吃——
             全部是从这个盲区进去的。将之所以没这么死，是因为它的 etaAt 查了 reach[]；
             非将子这条路当初只补了 etaAt，落点判断漏了。 */
          const threatNear = threat || reach[k] || null;
          const isFire = (g.kind === 'fire' || g.kind === 'shoot');
          const victim = api.at(g.x, g.y);
          let s = 0;

          /* ---------- 吃子 ---------- */
          if (g.kind === 'cap' || isFire) {
            if (!victim) continue;
            const vv = api.value(victim.type, victim.star);

            /* 将亲自吃子必须格外小心：它走一格 6.5 秒、落地冷却 6.4 秒，
               这 13 秒里它就是个靶子。实测 s1574 就是这样输的——
               将吃掉 (4,8) 的黑炮，紧接着被旁边的马一口吃掉，一局就结束了。
               所以将只在"落点确实没人能来"的时候才吃，而且要真的白赚。 */
            if (isKing) {
              const ke = etaAt(g.x, g.y);
              if (ke.eta < 12000 || ke.n > 0) continue;
            }

            if (victim.type === 'K') {
              /* 有士在九宫 → 将转生、士替死，换掉护盾；没士 → 直接终局 */
              s += foeGuard > 0 ? 30000 : 1000000;
            } else if (victim.type === 'A' && inPalace(victim.x, victim.y, FOE)) {
              s += 4000 + (foeGuard <= 1 ? 3000 : 0);   // 拆最后一层护盾更值钱
            } else {
              s += vv * W.capMul;
            }
            /* 亲自把杀进九宫的敌子处理掉，比吃个远方的兵值钱 */
            if (intruder && victim.id === intruder.id) s += 900;

            /* 收工模式：只吃白送的。任何"落地会被反吃"的交换一律不接——
               领先方的目标是把差距带到终局，不是再多赚一个子。 */
            if (protect && threatNear) continue;

            /* 我这一格现在就在别人嘴里：吃掉这个威胁者是最干净的解法，
               比逃到任何一个格子都好。 */
            if (curThreat && victim.id === curThreat.id) s += base * W.threatener;

            /* 敌人的兵看着只值 100，但它过了河就能一口一口拆我的士和马。
               在自家半场吃掉敌兵要额外算钱，但别加太多，
               否则全方追着兵跑，阵型全散（实测加 420 反而掉到 34/40）。 */
            if (victim.type === 'S') {
              const inOurHalf = SIDE === 'r' ? victim.y >= 5 : victim.y <= 4;
              if (inOurHalf) s += W.pawnHome;
            }
            /* 炮是唯一"不用走过来就能杀将"的兵种，也是实测全部败局的凶器。
               能吃到就优先吃，别拿它跟别的子一个价。 */
            if (victim.type === 'C') s += W.cannonHunt;

            /* 我的士已经耗光 → 我的将只剩一条命。
               这时候"换掉一个能杀到九宫的重子"是纯赚：拿 400 的马换他 900 的车，
               账面赚 500，真实价值是"我的将又多活了一条命"。
               原来这笔交换在 capTradeWin 里算成 -495（同归于尽没人吃亏），
               于是一个子都不去动那个正在追将的车——s1420 就是这么输的：
               士在 252 秒被耗光，第 439 秒被一辆车追死在宫角。 */
            if (myGuard === 0 && (victim.type === 'R' || victim.type === 'C' || victim.type === 'H') &&
                palaceDist(victim.x, victim.y, SIDE) <= 3) {
              s += W.killerTrade;
            }

            /* 落地会不会被反吃。
               这里用 threatNear 而不是 threat：空格在敌子眼里是 'move'，
               只查 cap 会以为"没人能反吃我"，于是吃掉一个卒就被反手做掉一个车。
               实测这就是子力一路崩的起点。 */
            if (!isFire) {
              if (threatNear) {
                s += (vv - base) * W.capTradeWin - base * W.capTradeRisk;
              } else {
                let racers = 0;
                for (let q = 0; q < foeInfo.length; q++) {
                  const f = foeInfo[q];
                  /* 移动中的敌人也算：按"先到落点、冷却、再过来"预测（见 foeEtaPre） */
                  if (foeEtaPre(f, g.x, g.y, t) < myCd) racers++;
                }
                if (!racers) s += 80;
                else s -= base * W.capRaceMul * racers;
              }
            }
            acts.push({ id: p.id, x: g.x, y: g.y, append: false, s: s, tag: 'eat' });
            continue;
          }

          /* ---------- 将的移动：单独算，不跟其他子混在一起 ----------
             只问一个问题：落到这一格，最快多少毫秒后会被吃到？
             分数直接由 eta 决定，冷却中的敌人自动计入（见 etaAt 的注释）。
             以前用"离最近敌人几格"打分，结果是落点看起来安全、实则挨着冷却中的车。 */
          if (isKing) {
            const e = etaAt(g.x, g.y);
            const shot = incoming[k] ? incoming[k] - t : 1e9;
            const eta = Math.min(e.eta, shot);

            /* eta 封顶 30 秒：超过这个数，再远也没有意义，
               否则将为了"再远一格"一路跑到宫角，把自己的退路走没了。 */
            let ks = Math.min(eta, W.kEtaCap) * W.kEta
                   - e.n * W.kCnt
                   /* 九宫中心保留最多退路；但权重不能压过 eta，
                      否则将宁可站在中心挨打也不肯挪到角落活命。 */
                   - (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * W.kCenter;
            if (incoming[curK]) ks += W.kShot;   // 现在就在挨炮，必须挪

            /* 退路：落点还剩几个"安全邻格"。
               eta 只回答"这一格多久会被吃"，不回答"落地之后还能不能跑"。
               将每挪一格要 6.5s 行军 + 6.4s 冷却，这 13 秒它完全动不了；
               落进一个下一轮无处可去的格子，等于给自己判了个死缓。
               实测 s1385：将贴在底线，两侧被两个过河兵封死，只剩一格可退，
               eta 打分对这种"还有一步就绝路"的局面一分不扣。 */
            let mob = 0;
            const nd = [[1, 0], [-1, 0], [0, 1], [0, -1]];
            for (let q = 0; q < 4; q++) {
              const nx = g.x + nd[q][0], ny = g.y + nd[q][1];
              if (!inPalace(nx, ny, SIDE)) continue;
              if (board[idx(nx, ny)]) continue;
              const nk = idx(nx, ny);
              if (danger[nk] || reach[nk]) continue;
              mob++;
            }
            ks += mob * W.kMob;

            /* 己方火力覆盖：有几个我的子能吃掉"站到这一格上的敌人"？
               将的活路不是"跑到敌人够不着的地方"——跑不掉的：将每格 6.5 秒，
               车 2.75、马 4.25、炮 4，冷却还是最长的 6.4 秒，任何追兵都能跟上。
               真正的活路是站在自己的火力网里：谁敢走过来吃将，它落地就被反吃。
               实测败局里，将死的时候身边常常一个能还手的子都没有。
               这里用 canHit 按"有敌人站在这格"去判，而不是查 legal() 的空格 move——
               炮的空格走位（0 阻挡）和吃子（恰好 1 阻挡）根本不是一个集合，
               拿 move 当"能保护"会把炮的防守能力算错。 */
            let covered = 0;
            for (let q = 0; q < mine.length; q++) {
              const d = mine[q];
              if (d.id === p.id || d.moving || d.busy || t < d.cdEnd) continue;
              if (d.type === 'K') continue;
              if (canHit(d.type, d.x, d.y, { x: g.x, y: g.y }, board, SIDE)) covered++;
            }
            ks += covered * W.kCover;


            acts.push({ id: p.id, x: g.x, y: g.y, append: false, s: ks, tag: 'king' });
            continue;
          }

          /* ---------- 合并（象升星） ----------
             象只值 200。原来给 900 分，结果象为了升星一路跑出九宫，
             实测一局死 5 次象 —— 换来的星级还不够赔的。
             现在：只在安全时合并（象守九宫才能触发"象·疾行"羁绊）。 */
          if (g.kind === 'merge') {
            s = W.mergeW - (threatNear ? W.mergeThreat : 0);
            acts.push({ id: p.id, x: g.x, y: g.y, append: false, s: s, tag: 'merge' });
            continue;
          }

          /* ---------- 纯移动 ---------- */
          /* 离开危险格 = 保命（对非将子；将走单独分支） */
          if (curThreat) s += base * 0.55;
          if (threatNear) {
            /* 站到敌人当下就能吃到、或者下一步就能走进来的格子上，等于白送。 */
            s -= base * W.threatPen;
          } else {
            /* 落地后有 4 秒左右不能动。这期间谁能赶到，就是谁能吃我。 */
            let racers2 = 0;
            for (let q = 0; q < foeInfo.length; q++) {
              const f = foeInfo[q];
              if (foeEtaPre(f, g.x, g.y, t) < myCd) racers2++;
            }
            if (!racers2) s += base * W.racersGood;
            else s -= base * W.racersBad * racers2;

            /* 已经站在别人嘴里了：这一回合不挪，下一回合就是尸体。
               引擎里"移动中的子不可被吃"，所以唯一的活路就是在对方落刀前起身。
               给加分，但只给到"比多数软权重高一点"的量级——
               给太猛会让所有子一被瞄准就集体乱窜，实测 34/40 比不给还差。 */
            if (curThreat) s += base * W.flee;
          }

          /* 有人正冲着我这个落点来：我落地时它刚好到我脸上，等于自己送进去。
             danger[] 只统计静止敌子，移动中的敌人整条腿都不占格，
             所以它是威胁图上的一个盲区——实测 s1273 的马就是这么走进去被吃的：
             红车已经在往 (4,1) 走，马还欢快地落在 (4,1)。 */
          for (let q = 0; q < foeInfo.length; q++) {
            const f = foeInfo[q];
            if (f.moving && f.tx === g.x && f.ty === g.y) { s -= base * W.rushPen; break; }
          }

          /* 位置价值：站到能打到敌将的那条线上。
             这是"离得近"和"打得着"的区别——贴到将脸上但不构成威胁，
             只是白白送给对面一个靶子。 */
          if (foeKing && !isGuard && canHit(p.type, g.x, g.y, foeKing, board, SIDE)) {
            s += W.hitKing;
            /* 能打到将 + 落点又安全 = 真正的杀着 */
            if (!threatNear) s += W.hitKingSafe;
          }
          /* 能打到敌方的士（杀将前的必经之路）也值钱 */
          if (!isGuard && foeGuardList.length) {
            for (let q = 0; q < foeGuardList.length; q++) {
              if (canHit(p.type, g.x, g.y, foeGuardList[q], board, SIDE)) { s += W.hitGuard; break; }
            }
          }

          /* 驻防子：按**覆盖面**选位置，不是按"离九宫多近"。
             九宫只有九个格子，敌子要杀将必须进这九格（马/象/炮从外面打是另一回事）。
             所以守卫该站的地方不是"离宫近"，而是"从这一格能打到的宫格最多"。
             实测站在九宫外围一圈却朝外看的守卫，一格都盖不到，等于没留。 */
          if (isGuard) {
            const cov = coverage(p.type, g.x, g.y);
            s += cov * W.cover;
            const dAfter = palaceDist(g.x, g.y, SIDE);
            if (dAfter === 1 || dAfter === 2) s += W.ringGood;   // 九宫外围一圈
            else if (dAfter === 0) s -= W.ringGood * 0.8;         // 别挡着将的路
            else s -= W.ringBad + (dAfter - 2) * 80;
          } else if (foeKing && pushW > 0) {
            /* 进攻端：越近越有压迫。权重压到 3 —— 原来给 7 的时候，
               车马一路狂奔进敌宫，落地的瞬间就被吃掉。 */
            const d0 = Math.abs(p.x - foeKing.x) + Math.abs(p.y - foeKing.y);
            const d1 = Math.abs(g.x - foeKing.x) + Math.abs(g.y - foeKing.y);
            s += (d0 - d1) * pushW;
            const nearFoe = Math.abs(g.x - foeKing.x) + Math.abs(g.y - foeKing.y);
            if (nearFoe <= 2) s += 40 * (pushW / 3);
          }

          if (protect) {
            /* 收工模式：往自家九宫方向退，离得越远越不好 */
            s += (palaceDist(p.x, p.y, SIDE) - palaceDist(g.x, g.y, SIDE)) * 130;
          }

          /* （试过"士耗光后让车马炮贴身站在将周围"（bodyguard=900 + 靠拢引力）：
             动机是"将只剩一条命，必须有人贴身还手"。base 1000 上 heuristic 从 98 掉到 93，
             子力确实保住了（2660/2100 对 2150/3050），但将照样被吃掉——
             说明把子拉回来并不能解决"将每 13 秒有 6.4 秒动不了"这个结构问题。
             没有证据的改动不留，已回退。） */

          /* 塞屏幕：站到正在瞄将的那门炮和将之间的线上，用身体把这条线废掉 */
          if (screen[k]) s += W.screen;

          /* 象不该过河：它的价值在九宫里触发"象·疾行"，出去就是送 */
          if (p.type === 'E') {
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) s -= W.elephantCross;
          }

          /* 驻防配额：家里只剩 2 个子时，谁都不许再走。
             这是硬约束（大额扣分），因为"进攻"的分数永远能盖过软权重。 */
          const pInHome = SIDE === 'r' ? p.y >= 5 : p.y <= 4;
          const gInHome = SIDE === 'r' ? g.y >= 5 : g.y <= 4;
          if (pInHome && !gInHome && homeCount <= W.homeFloor) s -= 4000;
          if (!pInHome && gInHome && homeCount < W.homeFloor + 1) s += W.homeBack;

          /* 护驾：敌子贴到九宫边上，就近的强子优先回防。
             defcon 2（敌人已经到宫门）时不再看距离，全方回防。 */
          if (guardW > 0 && intruder) {
            const d0 = Math.abs(p.x - intruder.x) + Math.abs(p.y - intruder.y);
            if (defcon === 2 || d0 <= 7) {
              const d1 = Math.abs(g.x - intruder.x) + Math.abs(g.y - intruder.y);
              s += (d0 - d1) * guardW;
            }
          }

          /* 炮：没弹药就回炮位（装填快 3 倍）；有弹药就守株待兔 */
          if (p.type === 'C') {
            if (!p.ammo) {
              const pads = api.pads(SIDE);
              let dNow = 99, dNew = 99;
              for (let q = 0; q < pads.length; q++) {
                dNow = Math.min(dNow, Math.abs(p.x - pads[q].x) + Math.abs(p.y - pads[q].y));
                dNew = Math.min(dNew, Math.abs(g.x - pads[q].x) + Math.abs(g.y - pads[q].y));
              }
              s += (dNow - dNew) * 45;
            } else {
              /* 有弹药时炮不该乱走：乱走会丢掉炮位装填的机会 */
              s -= 25;
            }
          }

          /* 士：守九宫是它的工作。
             更要紧的是**站在哪一格**：将被吃时会转生到"最近的士"的位置，
             所以士站在九宫底线两角，等于把将的复活点设在最远处。 */
          if (p.type === 'A') {
            const baseY = SIDE === 'r' ? 9 : 0;
            const corner = (g.y === baseY && (g.x === 3 || g.x === 5));
            s += corner ? 320 : -60;
          }

          /* 兵：过河后价值上升，鼓励推进 */
          if (p.type === 'S') {
            const crossed = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            s += crossed ? 35 : 12;
          }

          /* 车：优先离开拥堵的底线（开局车被自己的子困住） */
          if (p.type === 'R') {
            const homeY = SIDE === 'r' ? 9 : 0;
            if (g.y !== homeY) s += 45;
          }

          acts.push({ id: p.id, x: g.x, y: g.y, append: false, s: s, tag: 'move' });
        }
      }

      if (!acts.length) return [];

      /* ================= 5. 宫门口的敌人：硬性优先 =================
         这一条必须是"硬优先级"而不是"高分"。
         实测：把"吃掉贴到将身边的敌子"做成软权重，永远会输给
         "吃这个子不划算（落地会被反吃）"的交换计算，结果就是敌人
         安静地待在宫门口，一个子都不去动它。 */
      const urgent = [];
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (a.tag !== 'eat') continue;
        const v = api.at(a.x, a.y);
        if (v && palaceDist(v.x, v.y, SIDE) <= 1) urgent.push(a);
      }

      /* 紧急动作先占名额，剩下的名额再按常规分数补。
         但有三个层级，顺序不能乱：

           1. 将的让位——将只要能动，就必须排在最前面。
              s1035：红车贴着将，将想跑，可三个并发名额全被进攻子占着，
              再过 300ms 子弹都打不出来，将原地被吃。将死了，别的都是白搭。
           2. 吃掉已经贴到宫门口的敌子（硬优先级，理由见上）。
           3. 其余按分数从高到低补满。

         另外，危险时（defcon>=1）主动少用一个名额，给将留一条随时能跑的路。 */
      const out = [];
      const used = {};
      let count = 0;
      let lim = slots;
      /* 将在危险里、而且还剩不止一个名额：留一个给它。
         试过"无条件硬留"（slots-1 一直扣），结果 heuristic 85/100——
         三个进攻子在路上时名额本就是 0，硬扣等于把进攻端整个掐掉。
         现实一点：最坏情况是漏掉一局；掐掉进攻是每局都输。 */
      if (kingAtRisk && slots > 1) lim = slots - 1;
      function take(a) {
        if (count >= lim || used[a.id]) return;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        count++;
      }

      /* 1. 将 */
      let bestKing = null;
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (a.tag !== 'king') continue;
        if (!bestKing || a.s > bestKing.s) bestKing = a;
      }
      if (bestKing) take(bestKing);

      /* 2. 宫门口的敌人 */
      urgent.sort((a, b) => b.s - a.s);
      for (let i = 0; i < urgent.length; i++) take(urgent[i]);

      /* 3. 其余（危险时留一个名额给将） */
      if (count >= slots) return out;
      acts.sort((a, b) => b.s - a.s);
      for (let i = 0; i < acts.length; i++) take(acts[i]);

      return out;
    }
  };
}

/* ============================ 两种加载方式 ============================
   hunter 原本只写 `module.exports = ...`，所以只能被 Node 侧（bench / seeds /
   沙箱裁判）加载——浏览器里的 arena/index.html 是另一套加载方式，它拿不到这个文件，
   于是界面的机器人下拉框里永远只有 random / greedy / heuristic 三个旧的。

   这里补一条 UMD 尾巴，让它两边都能跑：
     · Node    → module.exports
     · 浏览器  → 挂到 globalThis.XQ_BOTS，由 ui/app.js 在启动时注册进引擎
   两个分支的接口完全一样（`({side}) => ({interval, onTurn(api)})`），
   因为引擎给进程内机器人的 api 与沙箱视图的 api 形状是刻意对齐的。 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = hunterBot;
} else {
  (globalThis.XQ_BOTS = globalThis.XQ_BOTS || {}).hunter = hunterBot;
}
