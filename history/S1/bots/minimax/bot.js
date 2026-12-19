/**
 * minimax —— 为「即时象棋」写的对局 bot
 *
 * 核心思想：**把局面算成时间，而不是格数。**
 *
 *   · 移动中的棋子不可被吃，冷却期是唯一破绽 → 所以"这一格多久会被吃到"才是
 *     唯一有意义的安全指标；敌子还有几秒冷却，这件事必须体现在分数里。
 *   · 兵种节奏差别极大（马一走两段、车能连走好几格、象斜着滑），行军时间必须
 *     按兵种算，而且必须从 api.cfg / api.rate 现算，不能写死 5000ms —— 每颗种子
 *     的物理参数都不同，写死的程序换颗种子就崩。
 *   · 将只能动一次：移动中不可被吃、落地冷却期最脆弱，所以将的安全要用毫秒算，
 *     而且必须给将留出并发名额，否则判断再对也发不出指令。
 *   · 敌方也有九宫羁绊（车马对调 / 象疾行 / 炮直射），它们改写敌方的真实速度，
 *     所以敌方倍率要按公开信息（敌方九宫里有马/象/炮）自己推一遍。
 *
 * 进攻思路：不追求"离敌将近"，而追求"站到能打到敌将的那条线 / 那个日字上"，
 * 并优先在敌将**刚落地、还冻在冷却里**的时候去摸它 —— 那几秒它是活靶子。
 */

module.exports = function minimaxBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const FWD = SIDE === 'r' ? -1 : 1;              // 我方前进方向
  const MY_PAL = SIDE === 'r' ? [7, 9] : [0, 2]; // 己方九宫 y 范围
  const FO_PAL = SIDE === 'r' ? [0, 2] : [7, 9]; // 敌方九宫 y 范围
  const MY_BACK = SIDE === 'r' ? 9 : 0;          // 己方底线
  const IDX = (x, y) => y * 9 + x;
  const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];

  /* 象·疾行：引擎里 bondESpd 固定 0.70，不参与每局的参数抖动 */
  const BOND_E_SPD = 0.70;

  function inPal(x, y, pal) {
    return x >= 3 && x <= 5 && y >= pal[0] && y <= pal[1];
  }
  function palDist(x, y, pal) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < pal[0] ? pal[0] - y : (y > pal[1] ? y - pal[1] : 0);
    return dx + dy;
  }

  return {
    interval: 300,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];

      /* ============ 1. 时间模型：全部现算 ============ */
      const per = {}, cdm = {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const r = api.rate(ty) || cfg.types[ty];
        per[ty] = cfg.moveMs * r.spd;                       // 每格耗时
        cdm[ty] = cfg.moveMs * cfg.cdRatio * r.cd;          // 落地冷却
      }

      /* 敌方倍率：羁绊条件是"该兵种静止在己方九宫内"，这是公开信息，自己推 */
      let fBondH = false, fBondE = false;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || !inPal(f.x, f.y, FO_PAL)) continue;
        if (f.type === 'H') fBondH = true;
        else if (f.type === 'E') fBondE = true;
      }
      const fper = {}, fcdm = {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        let s = cfg.types[ty].spd, c = cfg.types[ty].cd;
        if (fBondH) {
          if (ty === 'R') { s = cfg.types.H.spd; c = cfg.types.H.cd; }
          else if (ty === 'H') { s = cfg.types.R.spd; c = cfg.types.R.cd; }
        }
        if (ty === 'E' && fBondE) s = BOND_E_SPD;
        fper[ty] = cfg.moveMs * s;
        fcdm[ty] = cfg.moveMs * cfg.cdRatio * c;
      }

      /* ============ 2. 敌方棋子的时间画像 ============ */
      const fi = [];
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const mv = !!f.moving;
        fi.push({
          f: f, id: f.id, type: f.type, star: f.star,
          x: f.x, y: f.y,
          px: mv ? f.moving.x : f.x,
          py: mv ? f.moving.y : f.y,
          dx: mv ? Math.sign(f.moving.x - f.x) : 0,
          dy: mv ? Math.sign(f.moving.y - f.y) : 0,
          land: mv ? Math.max(0, f.moving.t1 - t) : 0,
          cdLeft: Math.max(0, f.cdEnd - t),
          per: fper[f.type], cdm: fcdm[f.type],
          moving: mv, busy: !!f.busy, ammo: !!f.ammo,
          cap: null
        });
      }
      /* 「现在就能打到哪几格」交给引擎的 legal：马腿、炮架这些几何一律不问自己 */
      for (let i = 0; i < fi.length; i++) {
        const e = fi[i];
        const set = {};
        if (!e.moving && !e.busy && e.cdLeft <= 0) {
          const ls = api.legal(e.id);
          for (let j = 0; j < ls.length; j++) {
            const g = ls[j];
            if (g.kind !== 'cap' && g.kind !== 'fire' && g.kind !== 'shoot') continue;
            if (e.type === 'C' && !e.ammo) continue;   // 没弹药的炮打不了
            set[IDX(g.x, g.y)] = e.type === 'C' ? 2 : 1; // 2 = 炮击（不走路）
          }
        }
        e.cap = set;
      }

      /* ============ 3. 工具 ============ */
      const board = new Array(90).fill(null);
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) board[IDX(p.x, p.y)] = 1;
      }
      for (let i = 0; i < foes.length; i++) {
        const p = foes[i];
        if (!p.moving) board[IDX(p.x, p.y)] = 2;
      }

      function countBetween(fx, fy, tx, ty) {
        const sx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        const sy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + sx, y = fy + sy, n = 0;
        while ((x !== tx || y !== ty) && x >= 0 && x < 9 && y >= 0 && y < 10) {
          if (board[IDX(x, y)]) n++;
          x += sx; y += sy;
        }
        return n;
      }

      /* 站在 (gx,gy) 的 type 能不能打到 (tx,ty) */
      function canHit(type, gx, gy, tx, ty) {
        const ddx = tx - gx, ddy = ty - gy;
        const ax = ddx < 0 ? -ddx : ddx, ay = ddy < 0 ? -ddy : ddy;
        if (!ddx && !ddy) return false;
        if (type === 'R') {
          if (ddx && ddy) return false;
          return countBetween(gx, gy, tx, ty) === 0;
        }
        if (type === 'C') {
          if (ddx && ddy) return false;
          return countBetween(gx, gy, tx, ty) === 1;
        }
        if (type === 'H') {
          if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
          const lx = ax === 2 ? gx + (ddx > 0 ? 1 : -1) : gx;
          const ly = ay === 2 ? gy + (ddy > 0 ? 1 : -1) : gy;
          return !board[IDX(lx, ly)];
        }
        if (type === 'S') {
          if (ddx === 0 && ddy === FWD) return true;
          const crossed = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return crossed && ay === 0 && ax === 1;
        }
        return false;
      }

      /* 敌子从它的"下一格"走到 (tx,ty) 要多久（按兵种的分段语义） */
      function walkMs(e, tx, ty) {
        const ax = tx < e.px ? e.px - tx : tx - e.px;
        const ay = ty < e.py ? e.py - ty : ty - e.py;
        if (e.type === 'R' || e.type === 'C') return (ax + ay) * e.per;
        if (e.type === 'H') {
          if ((ax === 1 && ay === 2) || (ax === 2 && ay === 1)) return 2 * e.per;
          const hops = Math.max(1, Math.ceil(Math.max(ax, ay) / 2));
          return 2 * hops * e.per;
        }
        if (e.type === 'E') return Math.max(1, ax > ay ? ax : ay) * e.per;
        return e.per;
      }

      /* 敌子最早多久能吃到站在 (tx,ty) 的一个子 */
      function foeEta(e, tx, ty) {
        const k = IDX(tx, ty);
        if (e.moving) {
          if (e.px === tx && e.py === ty) return e.land;   // 下一格就是这儿，落地即吃
          /* 车/炮沿直线续走时不用落地再冷却 */
          if (e.type === 'R' || e.type === 'C') {
            let ahead = false;
            if (e.dy === 0 && e.py === ty && (tx - e.px) * e.dx > 0) ahead = true;
            if (e.dx === 0 && e.px === tx && (ty - e.py) * e.dy > 0) ahead = true;
            if (ahead) {
              const d = Math.abs(tx - e.px) + Math.abs(ty - e.py);
              return e.land + d * e.per;
            }
          }
          return e.land + e.cdm + walkMs(e, tx, ty);
        }
        /* 炮不会走着吃子：只有开火才够得着 */
        if (e.type === 'C') {
          if (e.cap[k]) return e.cdLeft;
          return Infinity;
        }
        return e.cdLeft + walkMs(e, tx, ty);
      }

      function etaAt(x, y) {
        let best = Infinity;
        for (let i = 0; i < fi.length; i++) {
          const v = foeEta(fi[i], x, y);
          if (v < best) best = v;
        }
        return best;
      }

      /* 有几个敌人能在"我的冷却期"内赶到这一格 */
      function racersAt(x, y, myCd) {
        let n = 0;
        for (let i = 0; i < fi.length; i++) {
          if (foeEta(fi[i], x, y) < myCd) n++;
        }
        return n;
      }

      /* 吃掉这个格子要多久（走过去吃的行军时间；炮击是弹道飞行时间） */
      function capTimeMs(type, fx, fy, tx, ty, isShot) {
        const d = Math.abs(tx - fx) + Math.abs(ty - fy);
        if (isShot) return d * per.C / (cfg.shotSpeed || 2.5);
        if (type === 'R' || type === 'C') return d * per[type];
        if (type === 'H') return 2 * per[type];
        if (type === 'E') return Math.max(1, Math.abs(tx - fx)) * per[type];
        return per[type];
      }

      /* ============ 4. 局面信息 ============ */
      let foeKing = null, myKing = null;
      let myMat = 0, foeMat = 0;
      let myGuard = 0, foeGuard = 0;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type === 'K') foeKing = f;
        if (f.type === 'A') foeGuard++;
        foeMat += api.value(f.type, f.star);
      }
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'K') myKing = p;
        if (p.type === 'A') myGuard++;
        myMat += api.value(p.type, p.star);
      }
      const lead = myMat - foeMat;
      const frac = t / (cfg.maxMs || 600000);
      /* 子力领先 + 时间过半 → 收工：别再换子，把领先带到终局 */
      const protect = lead > 0 &&
        (frac > 0.82 || (frac > 0.64 && lead >= 500) || (frac > 0.46 && lead >= 1200));

      /* 敌方还有几个子在家门口 */
      let intruder = null, intruderD = 99;
      for (let i = 0; i < foes.length; i++) {
        const d = palDist(foes[i].x, foes[i].y, MY_PAL);
        if (d <= 2 && d < intruderD) { intruderD = d; intruder = foes[i]; }
      }

      /* 飞行中的炮弹：唯一"不走过来也能杀你"的东西 */
      const incoming = {};
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side !== FOE) continue;
        const k = IDX(sh.x, sh.y);
        if (!incoming[k] || sh.t1 < incoming[k]) incoming[k] = sh.t1;
      }

      /* 并发名额：占名额的只有"正在移动"的子 */
      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].moving) movingNow++;
      const maxMov = cfg.maxMov || 3;
      const slots = Math.max(0, maxMov - movingNow);

      /* ============ 5. 给每个动作打分 ============ */
      const acts = [];
      const KREACT = 0.78 * (per.K + cdm.K);   // 将的"该跑了"阈值，随物理参数缩放

      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || p.q || t < p.cdEnd) continue;
        const base = api.value(p.type, p.star);
        const ls = api.legal(p.id);
        if (!ls.length) continue;
        const myCd = cdm[p.type];
        const isKing = p.type === 'K';
        const curK = IDX(p.x, p.y);

        /* 将：只有"跑起来能活"才动，跑不掉就不浪费名额 */
        if (isKing) {
          let rushing = false;
          for (let j = 0; j < fi.length; j++) {
            const e = fi[j];
            if (e.moving && e.px === p.x && e.py === p.y) { rushing = true; break; }
          }
          const shotEta = incoming[curK] ? incoming[curK] - t : Infinity;
          const curEta = Math.min(etaAt(p.x, p.y), shotEta);
          const must = rushing || curEta < KREACT;
          if (!must) continue;
        }
        /* 士：守九宫才有替死的价值，别乱跑 */
        if (p.type === 'A' && !inPal(p.x, p.y, MY_PAL)) continue;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const victim = api.at(g.x, g.y);
          const isShot = (g.kind === 'fire' || g.kind === 'shoot');
          let s = 0;
          let tag = 'move';

          if (g.kind === 'cap' || isShot) {
            if (!victim) continue;
            const vv = api.value(victim.type, victim.star);
            tag = 'eat';
            if (victim.type === 'K') {
              /* 摸到将 = 直接赢。但要算清楚**能不能摸到**：
                 将落地后有全兵种最长的冷却（cd 倍率 1.6），那段时间它一步都动不了，
                 是全场唯一真正的活靶子。只要我的子能在它解冻前落到它格子上，就是必杀。
                 反过来，如果它马上就能动，它会瞬间挪走，这一手多半打空。 */
              const capT = capTimeMs(p.type, p.x, p.y, g.x, g.y, isShot);
              const thaw = victim.moving ? 0 : victim.cdEnd - t;
              if (!victim.moving && thaw > capT + 300) s += 400000;   // 冻着 → 稳赢
              else if (!victim.moving && thaw > 0) s += 90000;        // 抢时间，不一定成
              else s += 40000;                                       // 它能跑，可能打空
            } else if (victim.type === 'A') {
              s += 2600 + (foeGuard <= 1 ? 2500 : 0);  // 士是将的备用命
            } else if (victim.type === 'C') {
              s += vv * 1.5 + 700;                      // 炮是最阴的凶器
            } else {
              s += vv * 1.45;
            }
            if (victim.type === 'S' && (SIDE === 'r' ? victim.y >= 5 : victim.y <= 4)) s += 260;
            /* 落点会不会被反吃 */
            const eta = etaAt(g.x, g.y);
            const rc = racersAt(g.x, g.y, myCd);
            if (isShot) {
              /* 炮击：弹道飞行期间目标会跑；敌方非将不会躲炮，所以这一炮基本稳 */
              if (victim.type === 'K') s += 120000;
              s += 200;
            } else if (rc > 0) {
              s -= base * (0.75 + 0.35 * rc);
              s += (vv - base) * 0.5;
            } else {
              s += 90 + (vv - base) * 0.4;
            }
            if (protect) s -= 120;    // 收工模式下不做有风险的交换
            acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: tag, piece: p });
            continue;
          }

          if (g.kind === 'merge') {
            /* 象合并升星：不计入阵亡，2 星值 2.6 倍 */
            const eta = etaAt(g.x, g.y);
            s += 520 - (eta < cdm.E * 1.2 ? 420 : 0);
            acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: 'merge', piece: p });
            continue;
          }

          /* ---------- 纯移动 ---------- */
          const eta = etaAt(g.x, g.y);
          const rc = racersAt(g.x, g.y, myCd);
          const curEta = etaAt(p.x, p.y);
          if (rc > 0) {
            s -= base * (0.55 + 0.3 * rc);
          } else {
            s += base * 0.16;
            if (eta > 25000) s += 90;                 // 没人能赶到 → 好落点
          }
          /* 现在站在别人嘴里 → 跑 */
          if (!isKing && curEta < myCd * 0.9 && curEta < 12000) s += base * 0.7;
          /* 敌子正往这个落点冲 */
          for (let q = 0; q < fi.length; q++) {
            const e = fi[q];
            if (e.moving && e.px === g.x && e.py === g.y) { s -= base * 0.9; break; }
          }

          if (isKing) {
            /* 将的落点：这一格要能撑过"移动耗时 + 落地冷却"，还要有退路 */
            const cycle = per.K + cdm.K;
            s += Math.min(eta, 40000) * 0.02;
            if (eta < cycle) s -= 4000;
            let mob = 0;
            const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]];
            for (let q = 0; q < 4; q++) {
              const nx = g.x + nb[q][0], ny = g.y + nb[q][1];
              if (!inPal(nx, ny, MY_PAL)) continue;
              if (board[IDX(nx, ny)]) continue;
              if (etaAt(nx, ny) < cycle * 0.8) continue;
              mob++;
            }
            s += mob * 700;
            /* 己方火力覆盖：谁敢走过来吃将，它落地就被反吃 */
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d = mine[q];
              if (d.id === p.id || d.moving || d.busy || t < d.cdEnd) continue;
              if (d.type === 'K') continue;
              if (canHit(d.type, d.x, d.y, g.x, g.y)) cov++;
            }
            s += cov * 380;
            tag = 'king';
            acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: tag, piece: p });
            continue;
          }

          /* 位置价值：能打到敌将 > 离得近 */
          if (foeKing && canHit(p.type, g.x, g.y, foeKing.x, foeKing.y)) {
            s += 1500;
            if (eta > myCd * 1.5) s += 600;
          }
          if (foeKing) {
            const d0 = Math.abs(p.x - foeKing.x) + Math.abs(p.y - foeKing.y);
            const d1 = Math.abs(g.x - foeKing.x) + Math.abs(g.y - foeKing.y);
            s += (d0 - d1) * (protect ? 0 : 5);
            if (d1 <= 2) s += 60;
          }
          /* 守家：家里别被掏空 */
          const pHome = SIDE === 'r' ? p.y >= 5 : p.y <= 4;
          const gHome = SIDE === 'r' ? g.y >= 5 : g.y <= 4;
          if (pHome && !gHome) {
            let home = 0;
            for (let q = 0; q < mine.length; q++) {
              const d = mine[q];
              if (d.type === 'K') continue;
              if (SIDE === 'r' ? d.y >= 5 : d.y <= 4) home++;
            }
            if (home <= 3) s -= 3000;
            else if (home <= 5) s -= 900;
          }
          if (!pHome && gHome) s += 220;

          /* 炮：没弹药就回炮位（那里装填 ×3），有弹药就别乱动 */
          if (p.type === 'C') {
            const pads = api.pads(SIDE);
            let dNow = 99, dNew = 99;
            for (let q = 0; q < pads.length; q++) {
              dNow = Math.min(dNow, Math.abs(p.x - pads[q].x) + Math.abs(p.y - pads[q].y));
              dNew = Math.min(dNew, Math.abs(g.x - pads[q].x) + Math.abs(g.y - pads[q].y));
            }
            if (!p.ammo) s += (dNow - dNew) * 70;
            else s -= 40;
          }
          /* 象：留在九宫能给全方象开疾行；过河要慎重 */
          if (p.type === 'E') {
            if (inPal(g.x, g.y, MY_PAL)) s += 260;
            else {
              const crossed = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
              if (crossed) s -= 320;
            }
          }
          /* 士：待在九宫角上 = 将的转生点设得最远 */
          if (p.type === 'A') {
            const corner = (g.y === MY_BACK && (g.x === 3 || g.x === 5));
            s += corner ? 420 : 40;
          }
          /* 兵：过河后价值上升，能横着走 */
          if (p.type === 'S') {
            const crossed = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            s += crossed ? 120 : 45;
            if (foeKing) {
              const dk = Math.abs(g.x - foeKing.x) + Math.abs(g.y - foeKing.y);
              if (dk <= 3) s += 260;
            }
          }
          /* 车：别堵在底线 */
          if (p.type === 'R') {
            if (g.y !== MY_BACK) s += 70;
            if (foeKing && (g.x === foeKing.x || g.y === foeKing.y)) s += 260;
          }
          /* 马：能跳到敌将附近就跳 */
          if (p.type === 'H' && foeKing) {
            const dk = Math.abs(g.x - foeKing.x) + Math.abs(g.y - foeKing.y);
            if (dk <= 4) s += 220;
          }
          if (protect) {
            s += (palDist(p.x, p.y, MY_PAL) - palDist(g.x, g.y, MY_PAL)) * 150;
          }
          acts.push({ id: p.id, x: g.x, y: g.y, s: s, tag: 'move', piece: p });
        }
      }

      if (!acts.length) return [];

      /* ============ 6. 选单 ============ */
      acts.sort(function (a, b) { return b.s - a.s; });

      /* 硬优先级：把将排到最前面 —— 再好的判断，发不出指令等于没有 */
      const out = [];
      const used = {};
      let count = 0;    // 普通并发名额已用
      let extra = 0;   // 优先名额已用（不受并发名额限制：引擎会把指令排队，
                       // 槽位一空就执行，所以"发出去"比"发得准"更重要）

      function take(a) {
        if (count >= slots || used[a.id]) return;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        count++;
      }
      function takeUrgent(a) {
        if (used[a.id] || extra >= 2) return;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        extra++;
      }

      /* 6.1 将先走（名额全满也得发：引擎会排队，槽位一空就动） */
      for (let i = 0; i < acts.length; i++) {
        if (acts[i].tag === 'king') { take(acts[i]); break; }
      }
      /* 6.2 摸敌将（直接赢） */
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (a.tag !== 'eat') continue;
        const v = api.at(a.x, a.y);
        if (v && v.type === 'K') takeUrgent(a);
      }
      /* 6.3 摸敌将的士（把命的条数削掉） */
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (a.tag !== 'eat') continue;
        const v = api.at(a.x, a.y);
        if (v && v.type === 'A') take(a);
      }
      /* 6.4 常规按分数 */
      for (let i = 0; i < acts.length; i++) take(acts[i]);

      return out;
    }
  };
};
