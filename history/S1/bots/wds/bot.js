/* ============================================================================
   即时象棋 bot · wds
   ----------------------------------------------------------------------------
   一句话：**把局面换算成时间，只打"跑不掉"的子，永远给将留一条命。**

   六条主线：

   1. 到达时间模型
      任何一格都问两个问题：我最快何时能落到这里、敌人最快何时能落到这里。
      车炮直线按格算、马按"日"字步数、象按斜滑格数、士/将只在九宫内、兵按格数。
      拐弯要额外付一次冷却（引擎里一条指令只能走直线，第二段得等落地冷却）。

   2. 冷却窗口 = 唯一破绽
      棋子落地后整个冷却期动不了。所以"目标在冷却里 + 我在它冷却结束前落地"
      = 白吃。反过来，自己的落点若在冷却期内会被敌人够到，就要扣自己的身价。
      这一条同时是进攻和防守的判据，只是方向相反。
      **还能动的子不要贴脸去吃**：对方一步换位就是"对撞"，后出发者胜，
      我把子送进它的格子的同时它走进我的格子，死的是我。

   3. 拦落点
      敌人在途时落点是公开信息。它落地那一刻起就进冷却，所以在
      (落地时刻, 落地时刻+冷却) 之间落到那一格 = 白吃。这条比追击更稳。

   4. 炮弹是例外：不用走过去也能杀
      飞行时间 = 距离 × 每格耗时 ÷ 弹速。目标是静止的（冷却中）且弹到之前不会
      起身，这一炮必中。反过来，api.shots 里有敌人瞄着我这一格，就得起身。

   5. 将最贵，也最脆
      将每格 6.5s、冷却 6.4s，一动就是十几秒活靶。所以：
        · 能不挪就不挪，只在"真的会挨打"时挪；
        · **并发名额必须给将留一个**——判断再对，发不出指令等于没有；
        · 落点必须满足"冷却期内没人够得到"，而且不在敌炮的 0/1 阻挡射界上；
        · 九宫四个正邻格尽量留空（那是将的退路），别的子不许占。

   6. 位置分用"增量"
      只有"比现在更好"的移动才值得花掉一次冷却，所以位置分是
      posVal(落点) - posVal(现格)，而不是落点的绝对分——否则全方会不停原地打转。
   ========================================================================== */

module.exports = function wdsBot(ctx) {
  'use strict';

  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const FWD = SIDE === 'r' ? -1 : 1;
  const HOMEY = SIDE === 'r' ? 9 : 0;
  const PALY = SIDE === 'r' ? 7 : 0;

  const TY = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const HJ = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const ORTH = [[0, -1], [0, 1], [-1, 0], [1, 0]];

  function IDX(x, y) { return y * 9 + x; }
  function inB(x, y) { return x >= 0 && x < 9 && y >= 0 && y < 10; }
  function inPal(s, x, y) { return x >= 3 && x <= 5 && (s === 'r' ? (y >= 7 && y <= 9) : (y >= 0 && y <= 2)); }
  function md(ax, ay, bx, by) { return Math.abs(ax - bx) + Math.abs(ay - by); }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function palDist(s, x, y) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const y0 = s === 'r' ? 7 : 0, y1 = s === 'r' ? 9 : 2;
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  }

  let BSE = null;

  function effOf(type, bd) {
    const base = BSE[type];
    if (type === 'R') return bd.H ? BSE.H : base;
    if (type === 'H') return bd.H ? BSE.R : base;
    if (type === 'E' && bd.E) {
      const st = bd.EStar < 1 ? 1 : (bd.EStar > 3 ? 3 : bd.EStar);
      return { spd: [0.70, 0.70, 0.58, 0.46][st], cd: base.cd, nm: base.nm };
    }
    return base;
  }

  function bondsOf(side, list) {
    const b = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (p.side !== side || p.moving) continue;
      if (p.type !== 'A' && p.type !== 'E' && p.type !== 'R' && p.type !== 'H' && p.type !== 'C') continue;
      if (!inPal(side, p.x, p.y)) continue;
      b[p.type] = 1;
      if (p.type === 'E' && p.star > b.EStar) b.EStar = p.star;
    }
    return b;
  }

  const H_CACHE = new Int8Array(90 * 90);
  function horseSteps(fx, fy, tx, ty) {
    const key = IDX(fx, fy) * 90 + IDX(tx, ty);
    let v = H_CACHE[key];
    if (v) return v;
    let res = 99;
    if (fx === tx && fy === ty) res = 0;
    else {
      const seen = new Uint8Array(90);
      seen[IDX(fx, fy)] = 1;
      let cur = [[fx, fy]], d = 0;
      while (cur.length && d < 3 && res === 99) {
        d++;
        const nxt = [];
        for (let i = 0; i < cur.length && res === 99; i++) {
          const cx = cur[i][0], cy = cur[i][1];
          for (let j = 0; j < 8; j++) {
            const nx = cx + HJ[j][0], ny = cy + HJ[j][1];
            if (!inB(nx, ny) || seen[IDX(nx, ny)]) continue;
            if (nx === tx && ny === ty) { res = d; break; }
            seen[IDX(nx, ny)] = 1;
            nxt.push([nx, ny]);
          }
        }
        cur = nxt;
      }
    }
    H_CACHE[key] = res;
    return res;
  }

  return {
    interval: 220,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const moveMs = cfg.moveMs, cdR = cfg.cdRatio, shotSpd = cfg.shotSpeed;
      BSE = cfg.types;

      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];

      let myK = null, foeK = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') { myK = mine[i]; break; }
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') { foeK = foes[i]; break; }
      if (!myK || !foeK) return [];

      /* ---------- 倍率 ---------- */
      const perM = {}, cdM = {};
      for (let i = 0; i < TY.length; i++) {
        const ty = TY[i], r = api.rate(ty);
        perM[ty] = moveMs * r.spd;
        cdM[ty] = moveMs * cdR * r.cd;
      }
      const bdMe = api.bonds();
      const bdF = bondsOf(FOE, foes);
      const perF = {}, cdF = {};
      for (let i = 0; i < TY.length; i++) {
        const ty = TY[i], e = effOf(ty, bdF);
        perF[ty] = moveMs * e.spd;
        cdF[ty] = moveMs * cdR * e.cd;
      }

      /* ---------- 占用 ---------- */
      const occ = new Array(90).fill(null);
      for (let i = 0; i < mine.length; i++) { const p = mine[i]; if (!p.moving) occ[IDX(p.x, p.y)] = p; }
      for (let i = 0; i < foes.length; i++) { const p = foes[i]; if (!p.moving) occ[IDX(p.x, p.y)] = p; }

      function blockers(fx, fy, tx, ty) {
        if (fx !== tx && fy !== ty) return -1;
        const dx = tx === fx ? 0 : (tx > fx ? 1 : -1);
        const dy = ty === fy ? 0 : (ty > fy ? 1 : -1);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (occ[IDX(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      }

      /* 敌人正在飞向哪一格：用来抓「对撞」。
         引擎的裁决是**后出发者胜**：它从 A 飞向我的格子 B，我从 B 走进 A，
         两条路径互换、相遇在同一点，先出发的它阵亡。所以"敌人要落在我头上"
         不是威胁，反而是一次白送——只要我在它落地前起步。 */
      const incomingTo = new Array(90).fill(null);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) continue;
        const k = IDX(f.moving.x, f.moving.y);
        if (!incomingTo[k]) incomingTo[k] = f;
      }

      /* ---------- 在途炮弹 ---------- */
      const shellAt = new Array(90).fill(Infinity);
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side === SIDE) continue;
        const k = IDX(sh.x, sh.y);
        if (sh.t1 < shellAt[k]) shellAt[k] = sh.t1;
      }

      /* ---------- 敌方到达时间 ---------- */
      const foeArrCache = new Array(90).fill(null);

      function arriveOne(f, gx, gy) {
        const ty = f.type, pf = perF[ty], cf = cdF[ty];
        let x = f.x, y = f.y, dep;
        if (f.moving) { x = f.moving.x; y = f.moving.y; dep = f.moving.t1; }
        else dep = f.cdEnd > t ? f.cdEnd : t;

        if (ty === 'R' || ty === 'C') {
          if (x === gx) return dep + Math.abs(y - gy) * pf;
          if (y === gy) return dep + Math.abs(x - gx) * pf;
          return dep + (Math.abs(x - gx) + Math.abs(y - gy)) * pf + cf;
        }
        if (ty === 'H') {
          const j = horseSteps(x, y, gx, gy);
          if (j > 5) return Infinity;
          return dep + j * 2 * pf + (j - 1) * cf;
        }
        if (ty === 'E') {
          const n = (f.star || 1) + 1;
          const ax = Math.abs(gx - x), ay = Math.abs(gy - y);
          if (ax === ay && ax === n) return dep + pf * n;
          if (ax === ay && ax === 2 * n) return dep + 2 * pf * n + cf;
          return Infinity;
        }
        if (ty === 'A') {
          if (Math.abs(gx - x) === 1 && Math.abs(gy - y) === 1 && inPal(f.side, gx, gy)) return dep + pf;
          return Infinity;
        }
        if (ty === 'K') {
          if (md(x, y, gx, gy) === 1 && inPal(f.side, gx, gy)) return dep + pf;
          return Infinity;
        }
        const d = md(x, y, gx, gy);
        if (d === 0) return dep;
        return dep + d * pf + (Math.abs(gx - x) > 0 ? cf : 0);
      }

      function arrivals(gx, gy) {
        const k = IDX(gx, gy);
        let v = foeArrCache[k];
        if (v) return v;
        v = [];
        for (let i = 0; i < foes.length; i++) {
          const a = arriveOne(foes[i], gx, gy);
          if (a < t + 100000) v.push(a);
        }
        v.sort(function (a, b) { return a - b; });
        foeArrCache[k] = v;
        return v;
      }

      /* 敌炮打这一格最早命中时刻；skipK = 这一格上的我不算阻挡（将评估落点时用） */
      function shotEta(gx, gy, skipK) {
        let best = Infinity;
        for (let i = 0; i < foes.length; i++) {
          const f = foes[i];
          if (f.type !== 'C' || !f.ammo || f.moving || f.busy) continue;
          if (f.x !== gx && f.y !== gy) continue;
          const b = (function () {
            const dx = gx === f.x ? 0 : (gx > f.x ? 1 : -1);
            const dy = gy === f.y ? 0 : (gy > f.y ? 1 : -1);
            let x = f.x + dx, y = f.y + dy, n = 0, g = 0;
            while ((x !== gx || y !== gy) && g++ < 12) {
              if (!(skipK !== undefined && IDX(x, y) === skipK) && occ[IDX(x, y)]) n++;
              x += dx; y += dy;
            }
            return n;
          })();
          if (!(b === 1 || (bdF.C && b === 0))) continue;
          const d = md(f.x, f.y, gx, gy);
          const fl = Math.max(1, d) * perF.C / shotSpd;
          const r = (f.cdEnd > t ? f.cdEnd : t) + fl;
          if (r < best) best = r;
        }
        return best;
      }

      function exposure(gx, gy, ta, myCd, skipK) {
        let best = Infinity, n = 0;
        const lim = ta + myCd;
        const ar = arrivals(gx, gy);
        for (let i = 0; i < ar.length; i++) {
          const a = ar[i];
          if (a < ta - 50) continue;
          if (a > lim) break;
          n++;
          if (a < best) best = a;
          if (n > 8) break;
        }
        const se = shotEta(gx, gy, skipK);
        if (se > ta - 50 && se <= lim) { n++; if (se < best) best = se; }
        const sh = shellAt[IDX(gx, gy)];
        if (sh > ta - 50 && sh <= lim) { n++; if (sh < best) best = sh; }
        return { eta: best - ta, n: n };
      }

      /* ---------- 局势 ---------- */
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) myMat += api.value(mine[i].type, mine[i].star);
      for (let i = 0; i < foes.length; i++) foeMat += api.value(foes[i].type, foes[i].star);
      const lead = myMat - foeMat;
      const maxMs = cfg.maxMs || 600000;
      const frac = t / maxMs;
      const protect = lead > 0 && (frac > 0.87 || (frac > 0.74 && lead >= 300) || (frac > 0.6 && lead >= 700));
      /* 落后到时间快没了：子力裁决必输，唯一的赢法是摸掉对方的将。
         这时候"保子"没有意义，全部压上——反正站着不动也是输。 */
      const desperado = frac > 0.72 && lead < -150;

      /* 对方还剩几个士：士是将的替死护盾，也是"吃将能不能一击致命"的唯一判据 */
      let foeShield = 0;
      for (let i = 0; i < foes.length; i++) {
        const p = foes[i];
        if (p.type === 'A' && !p.moving && inPal(FOE, p.x, p.y)) foeShield++;
      }

      /* 敌子最近贴到九宫多远：决定防守/进攻的档位 */
      let minPD = 99;
      for (let i = 0; i < foes.length; i++) {
        const d = palDist(SIDE, foes[i].x, foes[i].y);
        if (d < minPD) minPD = d;
      }
      const defcon = minPD <= 1 ? 2 : (minPD <= 3 ? 1 : 0);

      /* ---------- 名额 ---------- */
      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].moving) movingNow++;
      const maxMov = cfg.maxMov || 3;
      const slots = Math.max(0, maxMov - movingNow);

      /* ---------- 几何 ---------- */
      const isCrossed = function (fy) { return SIDE === 'r' ? fy <= 4 : fy >= 5; };

      function canHit(type, fx, fy, gx, gy) {
        const dx = gx - fx, dy = gy - fy;
        if (!dx && !dy) return false;
        if (type === 'R') {
          if (dx && dy) return false;
          return blockers(fx, fy, gx, gy) === 0;
        }
        if (type === 'C') {
          if (dx && dy) return false;
          const b = blockers(fx, fy, gx, gy);
          return b === 1 || (bdMe.C && b === 0);
        }
        if (type === 'H') {
          const ax = Math.abs(dx), ay = Math.abs(dy);
          if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
          const lx = fx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = fy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[IDX(lx, ly)];
        }
        if (type === 'E') {
          const n = (1) + 1;
          if (Math.abs(dx) !== Math.abs(dy)) return false;
          const ax = Math.abs(dx);
          if (ax !== n && ax !== 2 * n) return false;
          const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1;
          for (let k = 1; k < ax; k++) if (occ[IDX(fx + sx * k, fy + sy * k)]) return false;
          return true;
        }
        if (type === 'A') {
          return Math.abs(dx) === 1 && Math.abs(dy) === 1 && inPal(SIDE, gx, gy);
        }
        if (type === 'S') {
          if (dy === FWD && dx === 0) return true;
          return isCrossed(fy) && dy === 0 && Math.abs(dx) === 1;
        }
        return false;
      }

      /* ---------- 将 ---------- */
      const kx = myK.x, ky = myK.y;
      const kAnchor = myK.moving ? { x: myK.moving.x, y: myK.moving.y } : { x: kx, y: ky };
      const skipK = IDX(kx, ky);

      function kingRisk(gx, gy, ta) {
        let eta = Infinity, n = 0;
        /* 窗口必须比"冷却"更长：将的落点是 6.5 秒前定的，敌人在这 6.5 秒里
           还会往前走。只按冷却算，等于假设敌人站着不动——实测将就是这么死的：
           落点看着安全，飞到那儿的路上敌人已经到了。 */
        const lim = ta + cdM.K * 1.05 + perM.K * 1.1;
        const ar = arrivals(gx, gy);
        for (let i = 0; i < ar.length; i++) {
          const a = ar[i];
          if (a < ta - 50) continue;
          if (a > lim) break;
          n++;
          if (a < eta) eta = a;
          if (n > 6) break;
        }
        const se = shotEta(gx, gy, skipK);
        if (se > ta - 50 && se <= lim) { n++; if (se < eta) eta = se; }
        const sh = shellAt[IDX(gx, gy)];
        if (sh > ta - 50) { n++; if (sh < eta) eta = sh; }
        return { eta: eta - ta, n: n };
      }

      function kingMobility(gx, gy, ta) {
        let n = 0;
        for (let i = 0; i < 4; i++) {
          const nx = gx + ORTH[i][0], ny = gy + ORTH[i][1];
          if (!inPal(SIDE, nx, ny)) continue;
          const o = occ[IDX(nx, ny)];
          if (o && o.side === SIDE) continue;
          if (o && o.side === FOE) { n += 0.4; continue; }
          let d = Infinity;
          const ar = arrivals(nx, ny);
          for (let j = 0; j < ar.length; j++) { if (ar[j] > ta + 500) { d = ar[j] - ta; break; } }
          if (d < cdM.K * 0.7) continue;
          n++;
        }
        return n;
      }

      function coverCount(gx, gy, skipId) {
        let n = 0;
        for (let i = 0; i < mine.length; i++) {
          const p = mine[i];
          if (p.id === skipId || p.type === 'K') continue;
          if (p.moving) continue;
          if (p.cdEnd > t) continue;
          if (canHit(p.type, p.x, p.y, gx, gy)) n++;
        }
        return n;
      }

      const kCur = (function () {
        let eta = Infinity, n = 0;
        const lim = t + cdM.K * 1.05;
        const ar = arrivals(kx, ky);
        for (let i = 0; i < ar.length; i++) {
          const a = ar[i];
          if (a < t - 50) continue;
          if (a > lim) break;
          n++;
          if (a < eta) eta = a;
          if (n > 6) break;
        }
        const se = shotEta(kx, ky, undefined);
        if (se > t - 50 && se <= lim) { n++; if (se < eta) eta = se; }
        const sh = shellAt[skipK];
        if (sh > t - 50) { n++; if (sh < eta) eta = sh; }
        return { eta: eta - t, n: n };
      })();

      /* q>0 只说明上一条指令还卡在队列里（被己方占位挡住），不是"不能下令"：
         append=false 会清掉队列重来，所以这里只认 moving / busy / 冷却。 */
      const kIdle = !myK.moving && !myK.busy && t >= myK.cdEnd;
      const kWait = Math.max(0, myK.cdEnd - t);
      /* 敌人落刀前我要能动：把"还要等冷却"算进去。
         有炮弹已经在飞向将的格子 → 必须挪（弹是按格判定的，起身就落空）。 */
      const kShellIn = shellAt[skipK] > t - 50 && shellAt[skipK] < t + 30000;
      const kMustGo = kShellIn || kCur.eta < kWait + 2200;
      /* 将的正邻格：别的子不许占（那是退路） */
      const nbSq = new Array(90).fill(0);
      for (let i = 0; i < 4; i++) {
        const nx = kAnchor.x + ORTH[i][0], ny = kAnchor.y + ORTH[i][1];
        if (inPal(SIDE, nx, ny)) nbSq[IDX(nx, ny)] = 1;
      }

      const acts = [];
      const kingActs = [];
      const claimed = new Array(90).fill(0);
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving) claimed[IDX(p.moving.x, p.moving.y)] = 1;
      }

      if (kIdle) {
        const ls = api.legal(myK.id);
        for (let i = 0; i < ls.length; i++) {
          const g = ls[i];
          const victim = g.kind === 'cap' ? api.at(g.x, g.y) : null;
          const ta = t + perM.K;
          const kr = kingRisk(g.x, g.y, ta);
          let s = 0;
          /* 先分"安全 / 不安全"：冷却窗口里有人够得到的格子直接重罚，
             安全格之间才比较位置好坏——否则"再远一点"会把将一路赶到宫角。 */
          if (kr.n > 0) s -= 6000 + kr.n * 1600 + Math.max(0, 6000 - kr.eta) * 1.2;
          else s += Math.min(kr.eta, 12000) * 0.05;
          s += kingMobility(g.x, g.y, ta) * 1500;
          s += coverCount(g.x, g.y, myK.id) * 800;
          s -= (Math.abs(g.x - 4) + Math.abs(g.y - (PALY + 1))) * 170;
          /* 九宫中心（红 (4,8) / 黑 (4,1)）有四个正邻格，是唯一"不是死胡同"的位置；
             底线中格只剩一两个出口，进去容易被堵死。 */
          if (g.x === 4 && g.y === PALY + 1) s += 1600;
          if (g.x === 4 && (g.y === PALY || g.y === PALY + 2)) s -= 1200;
          if ((g.x === 3 || g.x === 5) && (g.y === PALY || g.y === PALY + 2)) s -= 1800;
          const inc = incomingTo[skipK];
          const isSwap = inc && g.kind === 'move' && g.x === inc.x && g.y === inc.y && !victim;
          if (isSwap) {
            /* 敌人正飞向将所在的格子：将走进它原来的格子 → 对撞，它死，将活着。
               这一步比任何"躲开"都好，因为它同时解掉威胁和吃掉一个子。 */
            const vv = api.value(inc.type, inc.star);
            s += vv * 1.4 + 9000;
            if (kr.n > 0) s -= 4000;
          } else if (victim) {
            const vv = api.value(victim.type, victim.star);
            /* 将吃子：目标必须还在冷却里。能动的子一步换位（对撞判后出发者胜）就把将换掉了。 */
            if (victim.cdEnd > ta + 400 && kr.eta > 16000 && kr.n === 0) s += vv * 2.6 + 3000;
            else s += vv * 0.15;
          } else if (kr.eta > 16000) s -= 3000;
          kingActs.push({ id: myK.id, x: g.x, y: g.y, s: s, tag: 'king' });
        }
      }

      /* ---------- 驻防配额 ---------- */
      const guardNeed = protect ? 4 : (defcon >= 1 ? 3 : 2);
      const guardIds = {};
      {
        const cand = [];
        for (let i = 0; i < mine.length; i++) {
          const p = mine[i];
          if (p.type === 'K' || p.type === 'S') continue;
          cand.push(p);
        }
        cand.sort(function (a, b) { return palDist(SIDE, a.x, a.y) - palDist(SIDE, b.x, b.y) || a.id - b.id; });
        for (let i = 0; i < cand.length && i < guardNeed; i++) guardIds[cand[i].id] = 1;
      }
      const iHoldBond = !!bdMe.C;

      /* ---------- 位置分（绝对值；移动按增量取） ---------- */
      function posVal(p, x, y, isGuard) {
        let s = 0;
        const base = api.value(p.type, p.star);
        const gk = IDX(x, y);
        /* 九宫是將的笼子：非士的子站进去，等于把将的退路一格一格焊死。
           实测败局里将常常只剩一个出口、甚至零出口，然后被一发炮弹收走。 */
        if (nbSq[gk] && p.type !== 'A' && p.type !== 'K') s -= 2600;
        else if (inPal(SIDE, x, y) && p.type !== 'A') s -= 700;

        if (p.type === 'A') {
          const corner = y === HOMEY && (x === 3 || x === 5);
          s += corner ? 430 : -170;
          if (!inPal(SIDE, x, y)) s -= 1800;
        }
        if (p.type === 'C') {
          if (!p.ammo) {
            const pads = api.pads(SIDE);
            let dn = 99;
            for (let q = 0; q < pads.length; q++) dn = Math.min(dn, md(x, y, pads[q].x, pads[q].y));
            s -= dn * 70;
          } else {
            let lines = 0;
            for (let q = 0; q < foes.length; q++) {
              const f = foes[q];
              if (f.moving) continue;
              if (f.x !== x && f.y !== y) continue;
              const b = blockers(x, y, f.x, f.y);
              if (b === 1 || (bdMe.C && b === 0)) lines++;
            }
            s += lines * 90;
            /* 炮的落点如果正好有一条 0/1 阻挡的线直通敌将，那是"下一发就能收人"的位 */
            if (foeK && foes.length && (function () {
              const dx = foeK.x - x, dy = foeK.y - y;
              if (dx && dy) return false;
              const b = blockers(x, y, foeK.x, foeK.y);
              return b === 1 || (bdMe.C && b === 0);
            })()) s += 420;
          }
          if (!iHoldBond && inPal(SIDE, x, y) && !protect) s += 240;
        }
        if (p.type === 'E') {
          if (isCrossed(y)) s -= 600;
        }
        if (p.type === 'S') {
          s += isCrossed(y) ? 70 : 40;
        }
        if (p.type === 'R') {
          if (y !== HOMEY) s += 40;
          let lines = 0;
          for (let q = 0; q < 4; q++) {
            let cx = x + ORTH[q][0], cy = y + ORTH[q][1], m2 = 0;
            while (inB(cx, cy) && m2 < 9) {
              if (occ[IDX(cx, cy)]) break;
              m2++; cx += ORTH[q][0]; cy += ORTH[q][1];
            }
            lines += m2;
          }
          s += lines * 4;
        }
        if (isGuard) {
          let cov = 0;
          for (let yy = PALY; yy <= PALY + 2; yy++) for (let xx = 3; xx <= 5; xx++) {
            if (xx === x && yy === y) continue;
            if (canHit(p.type, x, y, xx, yy)) cov++;
          }
          s += cov * 160;
          const pd = palDist(SIDE, x, y);
          if (pd === 1 || pd === 2) s += 250;
          else if (pd === 0) s -= 120;
          else s -= 280 + (pd - 2) * 140;
        }
        if (foeK && (!protect || desperado)) {
          /* 对方士光了 → 将只剩一条命，这时候压上比保子值钱 */
          const huntKing = foeShield === 0;
          let pushW = defcon === 2 ? 0 : (defcon === 1 ? 3 : 6);
          if (huntKing) pushW = Math.max(pushW, 9);
          if (desperado) pushW = Math.max(pushW, 13);
          s -= md(x, y, foeK.x, foeK.y) * pushW;
          if (canHit(p.type, x, y, foeK.x, foeK.y)) s += huntKing ? 900 : 260;
        }
        if (protect) s -= palDist(SIDE, x, y) * 180;
        return s;
      }

      /* ---------- 逐子枚举 ---------- */
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'K') continue;
        if (p.moving || p.busy || t < p.cdEnd) continue;
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        const base = api.value(p.type, p.star);
        const myCd = cdM[p.type];
        const isGuard = !!guardIds[p.id];
        const curVal = posVal(p, p.x, p.y, isGuard);

        /* 现在这一格的危险程度（能立刻吃我的敌人） */
        let curEta = Infinity;
        const ar0 = arrivals(p.x, p.y);
        for (let q = 0; q < ar0.length; q++) { if (ar0[q] >= t - 50) { curEta = ar0[q] - t; break; } }
        const curShell = shellAt[IDX(p.x, p.y)];

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const kind = g.kind;
          const gk = IDX(g.x, g.y);

          /* ---- 炮击 ---- */
          if (kind === 'fire' || kind === 'shoot') {
            if (!p.ammo) continue;
            const v = api.at(g.x, g.y);
            if (!v) continue;
            const d = md(p.x, p.y, g.x, g.y);
            const fl = Math.max(1, d) * perM.C / shotSpd;
            const ta = t + fl;
            const vv = api.value(v.type, v.star);
            /* 弹道是"按格结算"的：命中时刻 = 现在 + 距离×每格/弹速。目标只要在那之前
               起步，这一炮就白打。所以判据只有一条——目标剩下的冷却比我飞过去的时间长。
               之前按"概率"打折（0.2/0.55）去赌，实测 44 发 0 中：远程炮的飞行时间
               动辄 8-11 秒，比任何冷却都长，赌注全输。改成一票否决，只在真冻住时开火。 */
            const remainCd = v.cdEnd - t;
            /* "跑不掉"有两种：冷却中；或者根本没有合法落点（士被自己的将堵死、
               象被象眼挡住、将困在宫角）。后者是敌宫里的士最典型的状态——
               打掉它等于拆掉将的一条命，所以按必中计价。 */
            let frozen = remainCd > fl + 200;
            if (!frozen && v.type !== 'K') frozen = api.legal(v.id).length === 0;
            let hit;
            if (frozen) hit = 1;
            else if (v.type === 'K') hit = 0.1;
            else if (remainCd > 0) hit = 0.45;
            else hit = 0.22;
            let s = vv * hit * 1.45;
            if (hit === 1) s += 120;
            if (v.type === 'C') s += 300;
            if (v.type === 'A' && inPal(FOE, v.x, v.y)) s += 900;
            if (v.type === 'K') s += foeShield > 0 ? 4000 : 300000;
            /* 炮自己开火后会进入冷却，若本人正被瞄着就得掂量 */
            if (curEta < 2500) s -= base * 0.6;
            acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: 'fire' });
            continue;
          }

          if (kind === 'merge') {
            const ta = t + perM.E * Math.abs(g.x - p.x);
            const ex = exposure(g.x, g.y, ta, cdM.E, undefined);
            if (ex.n === 0 && !protect) acts.push({ id: p.id, x: g.x, y: g.y, s: 120, tag: 'merge' });
            continue;
          }

          /* ---- 走 / 吃 ---- */
          let legs = 1;
          if (p.type === 'R' || p.type === 'C') legs = Math.abs(g.x - p.x) + Math.abs(g.y - p.y);
          else if (p.type === 'H') legs = 2;
          else if (p.type === 'E') legs = Math.abs(g.x - p.x);
          const ta = t + legs * perM[p.type];

          if (p.type === 'R' || p.type === 'C') {
            let blocked = false;
            const sx = g.x === p.x ? 0 : (g.x > p.x ? 1 : -1);
            const sy = g.y === p.y ? 0 : (g.y > p.y ? 1 : -1);
            let cx = p.x + sx, cy = p.y + sy;
            while (cx !== g.x || cy !== g.y) {
              const o = occ[IDX(cx, cy)];
              if (o && o.side === SIDE) { blocked = true; break; }
              cx += sx; cy += sy;
            }
            if (blocked) continue;
          }
          if (claimed[gk]) continue;

          /* 落点：要么有静止的敌子可吃，要么正好是某个在途敌人的落点（落地即进冷却） */
          let victim = kind === 'cap' ? api.at(g.x, g.y) : null;
          let victimCd = victim ? victim.cdEnd : 0;
          let intercept = false;
          if (!victim) {
            for (let q = 0; q < foes.length; q++) {
              const f = foes[q];
              if (!f.moving || f.moving.x !== g.x || f.moving.y !== g.y) continue;
              const t1 = f.moving.t1;
              if (ta > t1 + 60 && ta < t1 + cdF[f.type] - 60) {
                victim = f; victimCd = t1 + cdF[f.type]; intercept = true;
                break;
              }
            }
          }

          const ex = exposure(g.x, g.y, ta, myCd + 1600, undefined);
          const dv = posVal(p, g.x, g.y, isGuard) - curVal;
          let s = dv;

          /* 对撞反杀：它正飞向我现在这一格，我走进它原来的格子 → 先出发的它阵亡。
             只要我现在还站着、而且能在它落地前起步，这一换就是净赚一个子。 */
          const incMe = incomingTo[IDX(p.x, p.y)];
          const swapVictim = (incMe && !victim && kind === 'move' && g.x === incMe.x && g.y === incMe.y) ? incMe : null;
          if (swapVictim) {
            const vv2 = api.value(swapVictim.type, swapVictim.star);
            const worth2 = swapVictim.type === 'S' ? 0.25 : (swapVictim.type === 'E' ? 0.5 : 1);
            s += vv2 * worth2 * 1.5 + 700;
            if (ex.n > 0) s -= base * 0.5;
          }

          if (victim) {
            const vv = api.value(victim.type, victim.star);
            const frozen = intercept || victimCd > ta + 80;
            /* 兵会无限复活、象会被将补出来，所以吃它们基本不产生"子力"，
               只有"它正在我家里捣乱"这一层战术价值。真正算钱的是车马炮兵之外的
               车/马/炮/士——士还是将的替死护盾，最值。 */
            const worth = victim.type === 'S' ? 0.10 : (victim.type === 'E' ? 0.30 : 1);
            s += vv * worth * (frozen ? 1 : 0.45) * 1.3;
            if (frozen) s += 240 * worth;
            if (victim.type === 'C') s += 240;
            if (victim.type === 'A' && inPal(FOE, victim.x, victim.y)) s += 760;
            if (victim.type === 'S') {
              const nearHome = palDist(SIDE, victim.x, victim.y) <= 3;
              s += nearHome ? 130 : -120;
            }
            if (victim.type === 'K') s += foeShield > 0 ? 12000 : 400000;
            if (ex.n > 0) {
              const fr = clamp((myCd - ex.eta) / myCd, 0, 1);
              s -= base * (0.6 + 0.8 * fr);
              if (vv > base) s += (vv - base) * 0.55;
            } else s += 110;
            /* 对撞风险：目标还能动，且它能走进我现在这一格 → 它一步换位，后出发者胜 */
            if (!frozen && !victim.moving) {
              let swapOk = false;
              const vt = victim.type;
              if (vt === 'R' || vt === 'C') {
                swapOk = (victim.x === p.x || victim.y === p.y) && blockers(victim.x, victim.y, p.x, p.y) === 0;
              } else if (vt === 'H') {
                const ax = Math.abs(victim.x - p.x), ay = Math.abs(victim.y - p.y);
                swapOk = (ax === 1 && ay === 2) || (ax === 2 && ay === 1);
              } else if (vt === 'S') swapOk = md(victim.x, victim.y, p.x, p.y) === 1;
              if (swapOk) s -= base * 0.8;
            }
          } else {
            if (ex.n > 0) {
              const fr = clamp((myCd - ex.eta) / myCd, 0, 1);
              s -= base * (0.35 + 0.95 * fr);
            } else s += 90;
            if (curEta < 2400) s += base * 0.95;
            if (curShell < t + 5000) s += base * 1.2;
            if (curShell < t + 1200) s += base * 0.8;
          }

          acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: victim ? 'eat' : 'move' });
        }
      }

      /* ---------- 名额分配 ----------
         两条纪律：
           · 开炮不占并发名额（炮是 busyShot，不是 moving），所以炮击免费，优先拿走；
           · 走子占名额。将在危险里时，**最后那个名额不许给别人**——
             否则"看见危险"和"能跑"是两件事。 */
      const out = [];
      const used = {};
      let slotsLeft = slots;
      const kingAtRisk = kCur.eta < 20000 && !myK.moving;

      function push(a) {
        if (used[a.id]) return false;
        const k = IDX(a.x, a.y);
        if (claimed[k] && a.tag !== 'king') return false;
        claimed[k] = 1;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        return true;
      }

      /* 1. 将：必须走的时候排第一，且它要名额 */
      if (kingActs.length && kMustGo) {
        kingActs.sort(function (a, b) { return b.s - a.s; });
        if (slotsLeft > 0 && push(kingActs[0])) slotsLeft--;
        else if (slotsLeft <= 0) {
          /* 名额全被自己的子占着：这是最坏情况，只能寄希望于下一个落地 */
          kingActs.length = 0;
        }
      }

      /* 2. 炮击：不占名额，先全部收进来（同一门炮一回合只发一发） */
      const fires = [];
      for (let i = 0; i < acts.length; i++) if (acts[i].tag === 'fire' && acts[i].s > 40) fires.push(acts[i]);
      fires.sort(function (a, b) { return b.s - a.s; });
      for (let i = 0; i < fires.length; i++) push(fires[i]);

      /* 3. 宫门口的威胁：硬优先级 */
      const urgent = [];
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (a.tag !== 'eat') continue;
        const v = api.at(a.x, a.y);
        if (v && palDist(SIDE, v.x, v.y) <= 1 && a.s > 40) urgent.push(a);
      }
      urgent.sort(function (a, b) { return b.s - a.s; });
      for (let i = 0; i < urgent.length; i++) {
        if (slotsLeft <= 0) break;
        if (push(urgent[i])) slotsLeft--;
      }

      /* 4. 其余按分数；最后一个名额留给将 */
      if (slotsLeft > 0) {
        acts.sort(function (a, b) { return b.s - a.s; });
        for (let i = 0; i < acts.length; i++) {
          const a = acts[i];
          if (a.s <= 40 || a.tag === 'fire') continue;
          if (slotsLeft <= 0) break;
          if (kingAtRisk && slotsLeft <= 1) break;
          if (push(a)) slotsLeft--;
        }
      }

      return out;
    }
  };
};
