/* ============================================================================
   wbds —— 即时象棋 bot
   ----------------------------------------------------------------------------
   一切都换算成**毫秒**，不用"离敌人几格"这种静态几何：

   1. 唯一破绽是冷却。移动中的子不可被吃，所以"能不能吃"是时间问题：
      我的到达时刻落在对方落地之后、解冻之前 ⇒ 这一口必中。
   2. 两张威胁表，分工不同（关键：两者都不能少）
      · dang [格]  —— 敌子从**现在的位置**直接杀到这一格要多久。
                      用来判断"我把子落到这里，落地后撑不撑得过自己的冷却"。
      · dangK[格]  —— 敌子**走**到这一格要多久（含中途冷却、绕过阻挡的估算）。
                      用来判断将的安全：牌面上的"先走一步再吃"只有这张表看得见。
      两张表都不含真实时间源，全是 api.cfg / api.rate 推出来的，换种子自动跟着变。
   3. 将一动就是 6.5s 行军 + 6.4s 冷却，等于把自己钉在靶子上 13 秒。
      所以本程序**不提前挪将**：只在下一次动作就会被吃到时（dangK < 900ms）
      才起步逃，平时就静静待在九宫中心，让对手来撞。腾一个名额给它。
   4. 士在九宫里 = 将的一条命（替死），价值远高于面值 200；拆掉对手两个士，
      它的将就只剩一条命。所以打士的权重按"三分之一条将命"给。
   5. 名额（maxMov 2~5）是最硬的资源：将危险时永远先扣一个留给它，
      历届复盘里最常见的死法不是选错落点，而是将想跑时名额满了。
   ========================================================================== */

module.exports = function wbdsBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const FWD = SIDE === 'r' ? -1 : 1;
  const MY_Y0 = SIDE === 'r' ? 7 : 0, MY_Y1 = SIDE === 'r' ? 9 : 2;
  const FY0 = SIDE === 'r' ? 0 : 7, FY1 = SIDE === 'r' ? 2 : 9;
  const INF = 1e9;
  const ESPD = [0.70, 0.70, 0.58, 0.46];
  const DIR4 = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const JMP = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];

  /* 权重：所有可调项集中在这里 */
  const W = {
    push: 22,            // 每靠近敌宫一格
    cover: 52,           // 站到能打敌宫一格的位置
    hitKing: 420,        // 站到能直接打到敌将的位置
    capSure: 1.0,        // 确定命中：按目标身价
    capForce: 0.10,      // 逼对方挪窝
    predLand: 1.15,      // 踩敌子落地窗口
    clashWin: 1.0,       // 对撞反杀
    riskMul: 2.2,       // 落地后撑不过冷却的扣分
    killKing: 260000,    // 敌将没人替死时
    kingHit: 6000,       // 敌将还有士：打掉一条命
    advBonus: 1400,      // 九宫里的士：将的一条命
    cannonBonus: 260,    // 炮是唯一隔空杀将的东西
    homePull: 55,        // 回防引力（每个更靠近入侵者的格）
    shelter: 0.004
  };

  /* 每回合复用的临时缓冲 */
  const occ = new Array(90).fill(null);
  const dang = new Float64Array(90);
  const dangK = new Float64Array(90);
  const landFoe = new Array(90).fill(null);
  let T = 0, MM = 5000, CDR = 0.8, MAXMOV = 3, SHOT = 2.5, RELOAD = 3000;
  let myPer, myCd, fPer, fCd;
  let myK = null, foeK = null;

  const ix = (x, y) => y * 9 + x;
  const inB = (x, y) => x >= 0 && x <= 8 && y >= 0 && y <= 9;
  const inPal = (x, y, y0, y1) => x >= 3 && x <= 5 && y >= y0 && y <= y1;
  const md = (ax, ay, bx, by) => Math.abs(ax - bx) + Math.abs(ay - by);

  function palDist(x, y, y0, y1) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  }

  function screens(fx, fy, tx, ty) {
    if (fx !== tx && fy !== ty) return -1;
    const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
    const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
    let x = fx + dx, y = fy + dy, n = 0, g = 0;
    while ((x !== tx || y !== ty) && g++ < 12) {
      if (occ[ix(x, y)]) n++;
      x += dx; y += dy;
    }
    return n;
  }

  function canHit(tp, fx, fy, tx, ty, direct) {
    const dx = tx - fx, dy = ty - fy;
    if (!dx && !dy) return false;
    const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
    if (tp === 'R') return (dx === 0 || dy === 0) && screens(fx, fy, tx, ty) === 0;
    if (tp === 'C') return (dx === 0 || dy === 0) && screens(fx, fy, tx, ty) === (direct ? 0 : 1);
    if (tp === 'H') {
      if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
      const lx = fx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
      const ly = fy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
      return !occ[ix(lx, ly)];
    }
    if (tp === 'E') {
      if (adx !== ady || adx < 2 || adx > 4) return false;
      for (let k = 1; k < adx; k++) if (occ[ix(fx + Math.sign(dx) * k, fy + Math.sign(dy) * k)]) return false;
      return true;
    }
    if (tp === 'S') {
      if (dx === 0 && dy === FWD) return true;
      const crossed = SIDE === 'r' ? fy <= 4 : fy >= 5;
      return crossed && ady === 0 && adx === 1;
    }
    if (tp === 'A') return adx === 1 && ady === 1 && inPal(tx, ty, MY_Y0, MY_Y1);
    if (tp === 'K') return adx + ady === 1 && inPal(tx, ty, MY_Y0, MY_Y1);
    return false;
  }

  /** 敌方 tp 兵种从 (fx,fy) 走到 (tx,ty) 的行军毫秒数（含中途冷却，近似） */
  function travel(tp, fx, fy, tx, ty, per, cd) {
    const dx = Math.abs(tx - fx), dy = Math.abs(ty - fy);
    if (!dx && !dy) return 0;
    if (tp === 'R' || tp === 'C') return (dx + dy) * per;          // 车炮拐一个角就到
    if (tp === 'H') {
      const j = Math.max(Math.ceil(dx / 2), Math.ceil(dy / 2), Math.ceil((dx + dy) / 3));
      return j * 2 * per + Math.max(0, j - 1) * cd;
    }
    if (tp === 'E') {
      const n = Math.max(1, Math.ceil(Math.max(dx, dy) / 2));
      return n * 2 * per + (n - 1) * cd;
    }
    if (tp === 'S') {
      const fwd = FOE === 'r' ? -1 : 1;
      if ((ty - fy) * fwd < 0) return INF;                        // 兵不后退
      return (Math.abs(ty - fy) + Math.abs(tx - fx)) * per;
    }
    if (tp === 'A' || tp === 'K') {
      if (!inPal(tx, ty, FY0, FY1)) return INF;
      return (dx + dy) * per + cd;
    }
    return (dx + dy) * per;
  }

  function spread(tp, fx, fy, base, ammo, direct) {
    if (tp === 'R') {
      for (let d = 0; d < 4; d++) {
        const dx = DIR4[d][0], dy = DIR4[d][1];
        let x = fx + dx, y = fy + dy, n = 1;
        while (inB(x, y)) {
          const k = ix(x, y);
          if (base + n * fPer.R < dang[k]) dang[k] = base + n * fPer.R;
          if (occ[k]) break;
          x += dx; y += dy; n++;
        }
      }
    } else if (tp === 'C') {
      const need = direct ? 0 : 1;
      const rw = ammo ? 0 : RELOAD * 0.85;
      for (let d = 0; d < 4; d++) {
        const dx = DIR4[d][0], dy = DIR4[d][1];
        let x = fx + dx, y = fy + dy, n = 1, cnt = 0;
        while (inB(x, y)) {
          const k = ix(x, y);
          if (cnt === need) {
            const tt = base + rw + n * fPer.C / SHOT;
            if (tt < dang[k]) dang[k] = tt;
          }
          if (occ[k]) cnt++;
          x += dx; y += dy; n++;
        }
      }
    } else if (tp === 'H') {
      for (let j = 0; j < 8; j++) {
        const dx = JMP[j][0], dy = JMP[j][1];
        const nx = fx + dx, ny = fy + dy;
        if (!inB(nx, ny)) continue;
        const lx = fx + (dx === 2 ? 1 : dx === -2 ? -1 : 0);
        const ly = fy + (dy === 2 ? 1 : dy === -2 ? -1 : 0);
        if (occ[ix(lx, ly)]) continue;
        const tt = base + 2 * fPer.H, k = ix(nx, ny);
        if (tt < dang[k]) dang[k] = tt;
      }
    } else if (tp === 'E') {
      for (let j = 0; j < 4; j++) {
        const dx = DIAG[j][0], dy = DIAG[j][1];
        for (let n = 2; n <= 4; n++) {
          const nx = fx + dx * n, ny = fy + dy * n;
          if (!inB(nx, ny)) break;
          let ok = true;
          for (let k = 1; k < n; k++) if (occ[ix(fx + dx * k, fy + dy * k)]) { ok = false; break; }
          if (!ok) break;
          const tt = base + n * fPer.E, kk = ix(nx, ny);
          if (tt < dang[kk]) dang[kk] = tt;
        }
      }
    } else if (tp === 'S') {
      const d = FOE === 'r' ? -1 : 1;
      const cand = [[0, d]];
      const crossed = FOE === 'r' ? fy <= 4 : fy >= 5;
      if (crossed) { cand.push([1, 0]); cand.push([-1, 0]); }
      for (let j = 0; j < cand.length; j++) {
        const nx = fx + cand[j][0], ny = fy + cand[j][1];
        if (!inB(nx, ny)) continue;
        const tt = base + fPer.S, kk = ix(nx, ny);
        if (tt < dang[kk]) dang[kk] = tt;
      }
    } else if (tp === 'A') {
      for (let j = 0; j < 4; j++) {
        const nx = fx + DIAG[j][0], ny = fy + DIAG[j][1];
        if (!inPal(nx, ny, FY0, FY1)) continue;
        const tt = base + fPer.A, kk = ix(nx, ny);
        if (tt < dang[kk]) dang[kk] = tt;
      }
    } else if (tp === 'K') {
      for (let j = 0; j < 4; j++) {
        const nx = fx + DIR4[j][0], ny = fy + DIR4[j][1];
        if (!inPal(nx, ny, FY0, FY1)) continue;
        const tt = base + fPer.K, kk = ix(nx, ny);
        if (tt < dang[kk]) dang[kk] = tt;
      }
    }
  }

  function myArr(p, g) {
    const tp = p.type;
    const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
    if (tp === 'C' && (g.kind === 'fire' || g.kind === 'shoot')) return (dx + dy) * myPer.C / SHOT;
    if (tp === 'R' || tp === 'C') return (dx + dy) * myPer[tp];
    if (tp === 'H') return 2 * myPer.H;
    if (tp === 'E') return dx * myPer.E;
    return myPer[tp];
  }

  function foeFree(e) {
    if (e.moving) return e.moving.t1 + fCd[e.type];
    return e.cdEnd > T ? e.cdEnd : T;
  }

  function wv(p) {
    const t = p.type;
    if (t === 'K') return 1e6;
    if (t === 'R') return 1000;
    if (t === 'C') return 520;
    if (t === 'H') return 460;
    if (t === 'A') return 1800;      // 士 = 将的一条命
    if (t === 'E') return p.star > 1 ? 400 : 160;
    return 120;
  }

  function coverCount(tp, x, y, direct) {
    let n = 0;
    for (let yy = FY0; yy <= FY1; yy++) {
      for (let xx = 3; xx <= 5; xx++) {
        if (xx === x && yy === y) continue;
        if (canHit(tp, x, y, xx, yy, direct)) n++;
      }
    }
    return n;
  }

  /** 宫里还剩几个安全邻格 */
  function mobility(x, y, cool) {
    let n = 0;
    for (let j = 0; j < 4; j++) {
      const nx = x + DIR4[j][0], ny = y + DIR4[j][1];
      if (!inPal(nx, ny, MY_Y0, MY_Y1)) continue;
      if (occ[ix(nx, ny)]) continue;
      if (dang[ix(nx, ny)] < cool + 600) continue;
      n++;
    }
    return n;
  }

  function onTurn(api) {
    T = api.t;
    const cfg = api.cfg;
    MM = cfg.moveMs;
    CDR = cfg.cdRatio;
    MAXMOV = cfg.maxMov || 3;
    SHOT = cfg.shotSpeed || 2.5;
    RELOAD = cfg.reloadMs || 3000;

    const mine = api.mine();
    const foes = api.foes();
    myK = null; foeK = null;
    for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
    for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foes[i];
    if (!myK) return [];

    myPer = {}; myCd = {};
    for (let i = 0; i < TYPES.length; i++) {
      const ty = TYPES[i];
      const r = api.rate(ty);
      myPer[ty] = MM * r.spd;
      myCd[ty] = MM * CDR * r.cd;
    }
    const fb = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      if (f.moving) continue;
      if (!inPal(f.x, f.y, FY0, FY1)) continue;
      if (f.type in fb) {
        fb[f.type] = 1;
        if (f.type === 'E' && f.star > fb.EStar) fb.EStar = f.star;
      }
    }
    fPer = {}; fCd = {};
    for (let i = 0; i < TYPES.length; i++) {
      const ty = TYPES[i], b = cfg.types[ty];
      fPer[ty] = MM * b.spd;
      fCd[ty] = MM * CDR * b.cd;
    }
    if (fb.H) {
      const a = fPer.R, b2 = fCd.R;
      fPer.R = fPer.H; fCd.R = fCd.H;
      fPer.H = a; fCd.H = b2;
    }
    if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.EStar || 1))];

    occ.fill(null);
    landFoe.fill(null);
    const all = mine.concat(foes);
    for (let i = 0; i < all.length; i++) {
      const p = all[i];
      if (p.moving) {
        if (p.side === FOE) landFoe[ix(p.moving.x, p.moving.y)] = p;
      } else {
        occ[ix(p.x, p.y)] = p;
      }
    }

    dang.fill(INF);
    dangK.fill(INF);
    const REACT = 110;
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      let fromX, fromY, base;
      if (f.moving) {
        const land = f.moving.t1 > T ? f.moving.t1 - T : 0;
        const k = ix(f.moving.x, f.moving.y);
        if (land < dang[k]) dang[k] = land;
        if (land < dangK[k]) dangK[k] = land;
        fromX = f.moving.x; fromY = f.moving.y;
        base = land + fCd[f.type] + REACT;
      } else {
        fromX = f.x; fromY = f.y;
        base = (f.cdEnd > T ? f.cdEnd - T : 0) + REACT;
        if (f.busy) base += 1400;
      }
      /* 走到每一格要多久 —— 这一张表覆盖"先走一步再吃"，比只看当前杀着的图安全得多 */
      const per = fPer[f.type], cd = fCd[f.type];
      for (let s = 0; s < 90; s++) {
        const tt = base + travel(f.type, fromX, fromY, s % 9, (s / 9) | 0, per, cd) * 1.06;
        if (tt < dangK[s]) dangK[s] = tt;
      }
      /* 炮不用走：同线 + 炮架数对了就是远程威胁 */
      spread(f.type, fromX, fromY, base, f.type === 'C' ? true : false, fb.C);
    }
    const shots = api.shots || [];
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      if (s.side !== FOE) continue;
      const e = s.t1 - T;
      if (e > 0) { const k = ix(s.x, s.y); if (e < dang[k]) dang[k] = e; if (e < dangK[k]) dangK[k] = e; }
    }

    const myKsq = ix(myK.x, myK.y);
    const kingDanger = dangK[myKsq];
    let movingNow = 0;
    for (let i = 0; i < mine.length; i++) if (mine[i].moving) movingNow++;
    const slots = MAXMOV - movingNow;

    let foeGuard = 0;
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      if (f.type === 'A' && !f.moving && inPal(f.x, f.y, FY0, FY1)) foeGuard++;
    }
    let myGuard = 0;
    for (let i = 0; i < mine.length; i++) {
      const p = mine[i];
      if (p.type === 'A' && !p.moving && inPal(p.x, p.y, MY_Y0, MY_Y1)) myGuard++;
    }

    /* 家门口被压：敌重子离我九宫多远 */
    let homeThreat = 0;
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      const px = f.moving ? f.moving.x : f.x, py = f.moving ? f.moving.y : f.y;
      if (palDist(px, py, MY_Y0, MY_Y1) <= 4 && (f.type === 'R' || f.type === 'C' || f.type === 'H')) homeThreat++;
    }
    /* 常备驻防：家里至少留两只能打的子，敌人一进宫就在冷却里被打死 */
    let defenders = 0;
    for (let i = 0; i < mine.length; i++) {
      const p = mine[i];
      if (p.type !== 'R' && p.type !== 'H' && p.type !== 'C') continue;
      const px = p.moving ? p.moving.x : p.x, py = p.moving ? p.moving.y : p.y;
      if (palDist(px, py, MY_Y0, MY_Y1) <= 3) defenders++;
    }
    const needHome = Math.max(0, 2 - defenders);

    let myMat = 0, foeMat = 0;
    for (let i = 0; i < mine.length; i++) if (mine[i].type !== 'K') myMat += wv(mine[i]);
    for (let i = 0; i < foes.length; i++) if (foes[i].type !== 'K') foeMat += wv(foes[i]);
    const frac = T / ((cfg.maxMs || 600000) || 600000);
    const lead = myMat - foeMat;
    const protect = lead > 900 && frac > 0.72;

    const acts = [];
    const idle = [];
    for (let i = 0; i < mine.length; i++) {
      const p = mine[i];
      if (p.moving || p.busy) continue;
      idle.push(p);
    }

    for (let i = 0; i < idle.length; i++) {
      const p = idle[i];
      const tp = p.type;
      const isK = tp === 'K';
      const myV = wv(p);
      const cool = myCd[tp];
      const curK = ix(p.x, p.y);
      const curD = dang[curK];
      const ls = api.legal(p.id);
      if (!ls.length) continue;

      /* ================= 将：只问"还能安全多久"，不进攻 =================
         将一动就是 6.5s 行军 + 6.4s 冷却，等于把自己钉在靶子上 13 秒。
         所以能不动就不动——什么时候动是这里唯一重要的事。 */
      if (isK) {
        const kdNow = dangK[curK];
        /* 将的生存法则：闲着就能在最后一刻起步逃走，一落地反而钉在冷却里 6.4 秒。
           所以只在"下一拍就要被打到"时才动，别提前挪窝。 */
        if (kdNow > 900) continue;
        let best = null, bestS = 0;
        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const gk = ix(g.x, g.y);
          const margin = dangK[gk] - myPer.K;
          if (margin < cool + 1200) continue;          // 落地即在冷却里挨打，不去
          let ks = Math.min(Math.max(margin, 0), 42000) * 1.0;
          ks += mobility(g.x, g.y, cool) * 2400;
          ks += myGuard * 400;
          let cov = 0;
          for (let q = 0; q < mine.length; q++) {
            const d2 = mine[q];
            if (d2.id === p.id || d2.moving || d2.busy || d2.type === 'K') continue;
            if (canHit(d2.type, d2.x, d2.y, g.x, g.y, fb.C)) cov++;
          }
          ks += cov * 2000;
          /* 落点上有几个敌人能在我冷却内赶到 —— 这才是"这个格子能不能待"的真问题 */
          let arrivers = 0;
          for (let q = 0; q < foes.length; q++) {
            const f = foes[q];
            const fx2 = f.moving ? f.moving.x : f.x, fy2 = f.moving ? f.moving.y : f.y;
            const bs = (f.moving ? Math.max(0, f.moving.t1 - T) + fCd[f.type] : Math.max(0, f.cdEnd - T)) + 110;
            const tt = bs + travel(f.type, fx2, fy2, g.x, g.y, fPer[f.type], fCd[f.type]);
            if (tt < cool + 1200) arrivers++;
            if (md(fx2, fy2, g.x, g.y) <= 1) arrivers++;
          }
          ks -= arrivers * 5200;
          ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 240;
          if (ks > bestS) { bestS = ks; best = g; }
        }
        /* 没有安全落点：原地不动也是死，挑一个最不坏的 */
        if (!best) {
          for (let j = 0; j < ls.length; j++) {
            const g = ls[j];
            const margin = dangK[ix(g.x, g.y)] - myPer.K;
            if (margin > bestS - 1e9) { bestS = margin; best = g; }
          }
        }
        if (best) acts.push({ id: p.id, x: best.x, y: best.y, s: 900000 + bestS });
        continue;
      }

      /* ================= 士：就是将的命，只在挨打时挪 ================= */
      if (tp === 'A') {
        if (curD > 2400) continue;
        let best = null, bestS = Math.min(curD, 9000) * 0.6 - 1200;
        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const margin = dang[ix(g.x, g.y)] - myPer.A;
          let as = Math.min(Math.max(margin, 0), 9000) * 0.6;
          if (margin < cool + 600) as -= 6000;
          const baseY = SIDE === 'r' ? 9 : 0;
          as += (g.y === baseY && (g.x === 3 || g.x === 5)) ? 260 : -80;
          if (as > bestS) { bestS = as; best = g; }
        }
        if (best) acts.push({ id: p.id, x: best.x, y: best.y, s: 2600 + bestS });
        continue;
      }

      for (let j = 0; j < ls.length; j++) {
        const g = ls[j];
        const gk = ix(g.x, g.y);
        const arr = myArr(p, g);
        const landT = T + arr;
        const dangerAfter = dang[gk];
        const margin = dangerAfter - arr;
        const isFire = (g.kind === 'fire' || g.kind === 'shoot');
        const vic = (g.kind === 'cap' || isFire) ? occ[gk] : null;

        let risk = margin >= 0 ? (margin < cool ? 1 - margin / cool : 0) : 0.30;

        let s = 0;

        /* ---- 吃子 ---- */
        if (vic && vic.side === FOE) {
          const vv = wv(vic);
          const ffree = foeFree(vic);
          const sure = !vic.moving && landT <= ffree - 40;
          if (sure) {
            s += vv * W.capSure + 240;
            if (vic.type === 'K') s = foeGuard > 0 ? W.kingHit : W.killKing;
            else if (vic.type === 'A' && inPal(vic.x, vic.y, FY0, FY1)) {
              s += W.advBonus + (foeGuard <= 1 ? 1100 : 0);
            }
            if (vic.type === 'C') s += W.cannonBonus;
            if (palDist(vic.x, vic.y, MY_Y0, MY_Y1) <= 2) s += 2600;
          } else {
            s += vv * W.capForce;
            if (vic.type === 'K') s = foeGuard > 0 ? 1200 : 2200;
            else if (vic.type === 'A') s += 140;
            if (risk > 0.35 && vv < myV * 0.9) s -= myV * risk * W.riskMul * 2;
          }
          if (isFire) s += 40;
        }

        /* ---- 踩敌子落地窗口 ---- */
        const lf = landFoe[gk];
        if (lf && !vic) {
          const L = lf.moving.t1;
          const win = L + fCd[lf.type];
          if (landT > L + 30 && landT < win - 40) {
            const fv = wv(lf);
            let ps = fv * W.predLand + 300;
            if (lf.type === 'K') ps = foeGuard > 0 ? W.kingHit : W.killKing;
            else if (lf.type === 'A') ps += W.advBonus;
            s += ps;
          } else if (landT <= L + 30) {
            s -= myV * 2.2;
          }
        }

        /* ---- 对撞反杀（later：后起步者赢） ---- */
        for (let m = 0; m < foes.length; m++) {
          const f = foes[m];
          if (!f.moving) continue;
          if (f.moving.x !== p.x || f.moving.y !== p.y) continue;
          if (f.x !== g.x || f.y !== g.y) continue;
          if (Math.abs(f.moving.x - f.x) + Math.abs(f.moving.y - f.y) !== 1) continue;
          s += wv(f) * W.clashWin + 320;
          break;
        }

        /* ---- 位置价值 ---- */
        const dNow = palDist(p.x, p.y, FY0, FY1);
        const dNew = palDist(g.x, g.y, FY0, FY1);
        let ps = 0;
        if (protect) {
          ps += (palDist(p.x, p.y, MY_Y0, MY_Y1) - palDist(g.x, g.y, MY_Y0, MY_Y1)) * 45;
        } else {
          /* 敌将一个士都不剩 = 一次命中就结束，全员压上 */
          const allin = foeGuard === 0 && (tp === 'R' || tp === 'C' || tp === 'H') ? 1.9 : 1;
          ps += (dNow - dNew) * W.push * allin;
          ps += coverCount(tp, g.x, g.y, fb.C) * W.cover * allin;
          if (foeK && canHit(tp, g.x, g.y, foeK.x, foeK.y, fb.C)) ps += W.hitKing;
        }
        if (tp === 'S') {
          const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
          ps += cross ? 46 : 24;
          if (!cross && g.y > p.y) ps -= 60;
        }
        if (tp === 'R') {
          if (inPal(g.x, g.y, MY_Y0, MY_Y1) && kingDanger < 26000) ps += 150;
        }
        if (tp === 'E') {
          ps -= 30;
          const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
          if (cross) ps -= 260;
          if (inPal(g.x, g.y, MY_Y0, MY_Y1)) ps += 90;
        }
        if (tp === 'C' && !p.ammo && !isFire) {
          const pads = api.pads(SIDE);
          let d0 = 99, d1 = 99;
          for (let q = 0; q < pads.length; q++) {
            d0 = Math.min(d0, md(p.x, p.y, pads[q].x, pads[q].y));
            d1 = Math.min(d1, md(g.x, g.y, pads[q].x, pads[q].y));
          }
          ps += (d0 - d1) * 95;
          if (d1 === 0) ps += 220;
        }
        /* 回防引力：家门口有敌重子时，近者优先 */
        if (homeThreat > 0 && (tp === 'R' || tp === 'H' || tp === 'C')) {
          const hNow = palDist(p.x, p.y, MY_Y0, MY_Y1);
          const hNew = palDist(g.x, g.y, MY_Y0, MY_Y1);
          if (hNow <= 4 || hNew <= 4) ps += (hNow - hNew) * W.homePull * Math.min(homeThreat, 2);
        }
        /* 常备驻防：家里不够两只就先把人叫回来 */
        if (needHome > 0 && (tp === 'R' || tp === 'H' || tp === 'C')) {
          const hNow = palDist(p.x, p.y, MY_Y0, MY_Y1);
          const hNew = palDist(g.x, g.y, MY_Y0, MY_Y1);
          if (hNow <= 7) ps += (hNow - hNew) * 90 * needHome;
        }
        ps += Math.min(Math.max(margin, 0), 9000) * W.shelter;

        /* 闲着能随时起步躲开，所以"逃"的权重远低于"落地后的冷却风险" */
        if (curD < cool + 1500) {
          const gain = Math.min(Math.max(margin, 0), cool + 2500) - Math.min(curD, cool + 2500);
          ps += gain * myV / 4200;
        }

        s += ps;
        s -= myV * risk * W.riskMul;
        if (risk > 0.75 && !vic) continue;
        if (foeK && g.x === foeK.x && g.y === foeK.y) s += 260;
        if (s > 6) acts.push({ id: p.id, x: g.x, y: g.y, s: s });
      }
    }

    if (!acts.length) return [];
    acts.sort((a, b) => b.s - a.s);

    /* ---- 名额分配：将危险时先保它 ---- */
    const critical = kingDanger < 20000;
    let lim = slots;
    if (critical) lim = Math.max(1, slots - 1);
    if (lim <= 0) return [];

    const out = [];
    const used = {};
    for (let i = 0; i < acts.length && out.length < lim; i++) {
      const a = acts[i];
      if (used[a.id]) continue;
      used[a.id] = 1;
      out.push({ id: a.id, x: a.x, y: a.y, append: false });
    }
    return out;
  }

  return { interval: 100, onTurn: onTurn };
};
