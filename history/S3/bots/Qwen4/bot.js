/* Qwen4 —— 即时象棋 bot
 *
 * 设计主线：把整个局面折算成"毫秒"。唯一破绽是落地冷却，所以一切安全性都用
 * "敌子最快多少毫秒后能打到这一格"来量，而不是几何距离。在此之上做四件别人漏掉的事：
 *   1. 兵占 0.5 并发、九宫车免名额 —— 名额按小数权重精确规划，极端 maxMov 也不瘫。
 *   2. 兵掉头(turned)后的威胁几何与走法方向 —— 两个基准都还把掉头兵当成往前冲。
 *   3. 对撞反杀按 cfg.policy 现算（later/earlier/both），不写死"后到者胜"。
 *   4. 双象同时飞向同一空格升星：子力裁决按星级计价，升星是净赚 material + 更强羁绊。
 * 物理参数全部从 api.cfg 读，随种子浮动。
 */
module.exports = function qwen4(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const MP0 = SIDE === 'r' ? 7 : 0, MP1 = SIDE === 'r' ? 9 : 2;   // 我九宫 y 范围
  const FP0 = SIDE === 'r' ? 0 : 7, FP1 = SIDE === 'r' ? 2 : 9;   // 敌九宫
  const FWD = SIDE === 'r' ? -1 : 1;                              // 兵前进方向
  const ESPD = [0.70, 0.70, 0.58, 0.46];                          // 象羁绊按星级
  const TY = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const BIG = 1e9;
  const ORTH = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const JUMP = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];

  const ix = (x, y) => y * 9 + x;
  const onB = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
  const pal = (x, y, a, b) => x >= 3 && x <= 5 && y >= a && y <= b;

  /* 跨回合复用的缓冲，避免每回合 new 大数组把 GC 顶进 50ms 预算 */
  const occ = new Array(90).fill(null);
  const dang = new Array(90).fill(BIG);
  const screen = new Array(90).fill(0);
  const pawnLog = Object.create(null);   // id -> {side, revives, deadAt, delay, alive}

  function palDist(x, y, a, b) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < a ? a - y : (y > b ? y - b : 0);
    return dx + dy;
  }

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM = cfg.moveMs, CDR = cfg.cdRatio;
      const MAXMOV = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;
      const RELOAD = cfg.reloadMs || 3000;
      const POLICY = cfg.policy || 'later';
      const CLASH_ON = cfg.intercept !== false;

      const mine = api.mine(), foes = api.foes();
      let myK = null, foeK = null;
      for (const p of mine) if (p.type === 'K') myK = p;
      for (const f of foes) if (f.type === 'K') foeK = f;
      if (!myK) return [];

      /* ---- 双方实际倍率 ---- */
      const myPer = {}, myCd = {};
      for (const ty of TY) {
        const r = api.rate(ty);
        myPer[ty] = MM * r.spd;
        myCd[ty] = MM * CDR * r.cd;
      }
      const myBond = api.bonds() || {};
      // 敌方羁绊：从其静止站在九宫里的子推出
      const fb = { A: 0, E: 0, R: 0, H: 0, C: 0, ES: 0 };
      for (const f of foes) {
        if (f.moving || !pal(f.x, f.y, FP0, FP1)) continue;
        if (f.type in fb) { fb[f.type] = 1; if (f.type === 'E' && f.star > fb.ES) fb.ES = f.star; }
      }
      const fPer = {}, fCd = {};
      for (const ty of TY) {
        const b = cfg.types[ty];
        fPer[ty] = MM * b.spd; fCd[ty] = MM * CDR * b.cd;
      }
      if (fb.H) { // 车马对调
        const pr = fPer.R, cr = fCd.R;
        fPer.R = fPer.H; fCd.R = fCd.H; fPer.H = pr; fCd.H = cr;
      }
      if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.ES || 1))];

      /* ---- 占用表（只有静止子占格）---- */
      occ.fill(null);
      for (const p of mine) if (!p.moving) occ[ix(p.x, p.y)] = p;
      for (const f of foes) if (!f.moving) occ[ix(f.x, f.y)] = f;

      const blockers = (fx, fy, tx, ty) => {
        const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (occ[ix(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      };

      /* ---- 威胁场 dang[k]：站在 k 的子最快多少毫秒后被吃（从 t 起算）---- */
      dang.fill(BIG);
      const mark = (x, y, e) => {
        if (!onB(x, y)) return;
        const k = ix(x, y);
        if (e < dang[k]) dang[k] = e;
      };
      // 从 (fx,fy) 把某敌子的杀着按真实几何铺进 dang，base = 它多久后能行动
      function spread(f, fx, fy, base) {
        const ty = f.type, per = fPer[ty], st = f.star || 1;
        if (ty === 'R') {
          for (const [dx, dy] of ORTH) {
            let x = fx + dx, y = fy + dy, d = 0;
            while (onB(x, y) && d < 10) {
              d++; mark(x, y, base + d * per);
              if (occ[ix(x, y)]) break;
              x += dx; y += dy;
            }
          }
        } else if (ty === 'C') {
          if (!f.ammo) {
            // 无弹：先装填才能打。装填只在静止且冷却好后开始，炮位 ×3
            const onPad = api.pads(FOE).some(q => q.x === fx && q.y === fy);
            base += RELOAD / (onPad ? 3 : 1);
          }
          const need = fb.C ? 0 : 1;
          for (const [dx, dy] of ORTH) {
            let x = fx + dx, y = fy + dy, d = 0, cnt = 0;
            while (onB(x, y) && d < 10) {
              d++;
              if (cnt === need) mark(x, y, base + d * per / SHOT);
              if (occ[ix(x, y)]) cnt++;
              x += dx; y += dy;
            }
          }
        } else if (ty === 'H') {
          for (const [dx, dy] of JUMP) {
            const nx = fx + dx, ny = fy + dy;
            if (!onB(nx, ny)) continue;
            const lx = fx + (dx === 2 ? 1 : dx === -2 ? -1 : 0);
            const ly = fy + (dy === 2 ? 1 : dy === -2 ? -1 : 0);
            if (occ[ix(lx, ly)]) continue;   // 蹩马腿
            mark(nx, ny, base + 2 * per);
          }
        } else if (ty === 'E') {
          const n = st + 1;
          for (const [dx, dy] of DIAG) {
            const nx = fx + dx * n, ny = fy + dy * n;
            if (!onB(nx, ny)) continue;
            if (st < 2 && (FOE === 'b' ? ny >= 5 : ny <= 4)) continue; // 1 星不过河
            let ok = true;
            for (let k2 = 1; k2 < n; k2++) if (occ[ix(fx + dx * k2, fy + dy * k2)]) { ok = false; break; }
            if (ok) mark(nx, ny, base + n * per);
          }
        } else if (ty === 'S') {
          // 掉头兵朝自己底线走 —— 威胁方向随之反转
          const d = f.turned ? -FWD : FWD;
          mark(fx, fy + d, base + per);
          const crossed = FOE === 'r' ? fy <= 4 : fy >= 5;
          if (crossed) { mark(fx - 1, fy, base + per); mark(fx + 1, fy, base + per); }
        } else if (ty === 'A') {
          for (const [dx, dy] of DIAG) {
            const nx = fx + dx, ny = fy + dy;
            if (pal(nx, ny, FP0, FP1)) mark(nx, ny, base + per);
          }
        } else if (ty === 'K') {
          for (const [dx, dy] of ORTH) {
            const nx = fx + dx, ny = fy + dy;
            if (pal(nx, ny, FP0, FP1)) mark(nx, ny, base + per);
          }
        }
      }

      const movers = [];
      for (const f of foes) {
        if (f.moving) {
          movers.push(f);
          mark(f.moving.x, f.moving.y, Math.max(0, f.moving.t1 - t)); // 落地那一下就能吃
          spread(f, f.moving.x, f.moving.y, Math.max(0, f.moving.t1 - t) + fCd[f.type]);
        } else {
          spread(f, f.x, f.y, f.busy ? 2200 : Math.max(0, f.cdEnd - t));
        }
      }
      for (const sh of (api.shots || [])) {
        if (sh.side !== FOE) continue;
        const e = sh.t1 - t;
        if (e > 0) mark(sh.x, sh.y, e);
      }

      /* ---- 可动子 & 小数并发权重 ---- */
      const idle = [];
      let weightNow = 0;
      for (const p of mine) {
        if (p.moving) {
          // 九宫出发的车在 R 羁绊下免名额（出发那一刻定型，这里近似判）
          const free = p.type === 'R' && myBond.R && pal(p.x, p.y, MP0, MP1);
          if (!free) weightNow += p.type === 'S' ? 0.5 : 1;
          continue;
        }
        if (!p.busy && !p.q && t >= p.cdEnd) idle.push(p);
      }
      let avail = Math.max(0, MAXMOV - weightNow);

      /* ---- 子力（含复活倒计时中的兵，按满值）& 收工模式 ---- */
      const seen = Object.create(null);
      let myMat = 0, foeMat = 0;
      for (const p of mine) { myMat += api.value(p.type, p.star); if (p.type === 'S') seen[p.id] = p; }
      for (const f of foes) { foeMat += api.value(f.type, f.star); if (f.type === 'S') seen[f.id] = f; }
      for (const id in pawnLog) {
        const rec = pawnLog[id];
        if (seen[id]) { rec.alive = true; rec.deadAt = -1; rec.revives = seen[id].revives || 0; continue; }
        if (rec.alive) { rec.alive = false; rec.deadAt = t; rec.delay = Math.min(64000, 8000 * Math.pow(2, rec.revives || 0)); }
        if (!rec.alive && rec.deadAt >= 0 && t < rec.deadAt + rec.delay) {
          if (rec.side === SIDE) myMat += 100; else foeMat += 100;
        }
      }
      for (const id in seen) {
        const p = seen[id];
        if (!pawnLog[id]) pawnLog[id] = { side: p.side, revives: p.revives || 0, deadAt: -1, delay: 0, alive: true };
      }
      const frac = t / (cfg.maxMs || 600000);
      const lead = myMat - foeMat;
      const protect = lead > 0 && (frac > 0.85 || (frac > 0.7 && lead >= 400) || (frac > 0.55 && lead >= 900));

      /* ---- 家门口入侵者 & 士 ---- */
      let intruder = null, intruderD = 99;
      for (const f of foes) {
        const d = palDist(f.x, f.y, MP0, MP1);
        if (d < intruderD) { intruderD = d; intruder = f; }
      }
      const myGuards = [], foeGuards = [];
      for (const p of mine) if (p.type === 'A' && !p.moving && pal(p.x, p.y, MP0, MP1)) myGuards.push(p);
      for (const f of foes) if (f.type === 'A' && !f.moving && pal(f.x, f.y, FP0, FP1)) foeGuards.push(f);

      /* ---- 炮线屏幕：塞子挡住瞄我将的炮线 ---- */
      screen.fill(0);
      for (const f of foes) {
        if (f.type !== 'C' || !f.ammo || f.moving) continue;
        if (f.x !== myK.x && f.y !== myK.y) continue;
        if (blockers(f.x, f.y, myK.x, myK.y) > 1) continue;
        const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
        const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
        let x = f.x + dx, y = f.y + dy, g = 0;
        while ((x !== myK.x || y !== myK.y) && g++ < 12) { screen[ix(x, y)] = 1; x += dx; y += dy; }
      }

      /* ---- 工具：到达时刻 / 解冻时刻 / 站位能否打到目标 ---- */
      function arrTime(p, g) {
        const ty = p.type;
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (ty === 'C' && (g.kind === 'fire' || g.kind === 'shoot')) return (dx + dy) * myPer.C / SHOT;
        if (ty === 'R' || ty === 'C') return (dx + dy) * myPer[ty];
        if (ty === 'H') return 2 * myPer.H;
        if (ty === 'E') return dx * myPer.E;
        return myPer[ty];
      }
      function freeAt(v) {
        if (v.moving) return v.moving.t1 + fCd[v.type];
        return Math.max(t, v.cdEnd);
      }
      function canHit(ty, gx, gy, tx, ty2) {
        const dx = tx - gx, dy = ty2 - gy;
        if (!dx && !dy) return false;
        const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
        if (ty === 'R') return !(dx && dy) && blockers(gx, gy, tx, ty2) === 0;
        if (ty === 'C') return !(dx && dy) && blockers(gx, gy, tx, ty2) === (myBond.C ? 0 : 1);
        if (ty === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[ix(lx, ly)];
        }
        if (ty === 'S') {
          const d = FWD;
          if (dx === 0 && dy === d) return true;
          const crossed = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return crossed && ady === 0 && adx === 1;
        }
        return false;
      }
      // 从 (gx,gy) 站一个 ty 子能打到敌九宫几格
      function palaceHits(ty, gx, gy) {
        let n = 0;
        for (let y = FP0; y <= FP1; y++) for (let x = 3; x <= 5; x++) {
          if (x === gx && y === gy) continue;
          if (canHit(ty, gx, gy, x, y)) n++;
        }
        return n;
      }

      const kingSq = ix(myK.x, myK.y);
      const kingD = dang[kingSq];
      const kingReact = myCd.K + 2000;

      /* ---- 对撞反杀目标：敌子正沿相邻腿吃向我某静止子，我互换后起步 ---- */
      const clash = Object.create(null);
      if (CLASH_ON && POLICY !== 'earlier') {
        for (const f of movers) {
          const tx = f.moving.x, ty = f.moving.y;
          const v = occ[ix(tx, ty)];
          if (!v || v.side !== SIDE || v.type === 'K') continue;
          const ax = f.x, ay = f.y;
          if (Math.abs(tx - ax) + Math.abs(ty - ay) !== 1) continue;
          clash[ix(tx, ty)] = { ax, ay, foe: f };
        }
      }

      /* ---- 候选动作 ---- */
      const acts = [];
      const V = p => api.value(p.type, p.star);

      for (const p of idle) {
        const ty = p.type, base = V(p), isK = ty === 'K';
        const cool = myCd[ty];
        const curK = ix(p.x, p.y), curD = dang[curK];
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        for (const g of ls) {
          const gk = ix(g.x, g.y);
          const arr = arrTime(p, g);
          const landT = t + arr;
          const margin = dang[gk] - arr;     // 落地后还能安全多久
          const expose = cool + 1100;

          /* 对撞反杀 */
          const sw = clash[curK];
          if (sw && sw.ax === g.x && sw.ay === g.y && ty !== 'A' && ty !== 'H' && ty !== 'E') {
            const fv = V(sw.foe);
            let cs;
            if (POLICY === 'both') cs = (fv - base) * 0.9 + (fv >= base ? 250 : -400);
            else cs = fv * 0.95 + 300;       // later：我后起步，我赢它死
            if (margin < expose) cs -= base * 0.9;
            if (cs > 0) acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'clash', cost: ty === 'S' ? 0.5 : 1 });
            continue;
          }

          /* 吃子 / 炮击 */
          const victim = (g.kind === 'cap' || g.kind === 'fire' || g.kind === 'shoot') ? occ[gk] : null;
          if (victim && victim.side === FOE) {
            const vv = V(victim);
            const sure = landT < freeAt(victim) - 40;
            const isFire = g.kind === 'fire' || g.kind === 'shoot';
            const shield = victim.type === 'A' && !victim.moving && pal(victim.x, victim.y, FP0, FP1);
            if (isK && (margin < 12000 || !sure)) continue;   // 将亲自吃子要极安全

            let sc;
            if (victim.type === 'K') {
              sc = foeGuards.length ? 32000 : 1e8;
              if (!sure) sc = isFire ? 6000 : 2600;
            } else {
              const eff = vv + (shield ? 1500 : 0);
              sc = eff * (sure ? 1.05 : (isFire ? 0.5 : 0.3));
              if (sure) sc += 240;
              if (shield) sc += 900 + (foeGuards.length <= 1 ? 1400 : 0);
              if (victim.type === 'C') sc += 340;
              if (palDist(victim.x, victim.y, MP0, MP1) <= 2) sc += 1400;
              if (intruder && victim.id === intruder.id) sc += 800;
              // 走过去吃会暴露自己；炮击不移动，无落地风险
              if (!isFire && margin < expose) {
                const rk = 1 - Math.max(0, margin) / expose;
                sc -= base * rk * 1.3;
                if (!sure && sc < base * 0.2) continue;       // 不确定又换不过，不去
              }
              if (!sure && !isFire && !shield && victim.type !== 'K' && eff < base * 0.85) continue;
            }
            if (protect && !isFire && margin < expose) continue; // 收工：不做有风险的交换
            acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'eat', cost: ty === 'S' ? 0.5 : 1 });
            continue;
          }

          /* 预判落地：敌子正飞向这格，我踩进它的冷却窗口 */
          if (!isK) {
            let pred = null;
            for (const f of movers) {
              if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
              const win = f.moving.t1 + fCd[f.type];
              if (landT > f.moving.t1 + 40 && landT < win - 40) {
                const fv = V(f);
                if (!pred || fv > pred.v) pred = { v: fv, f };
              }
            }
            if (pred) {
              let sc = pred.v * 1.05 + 260;
              if (pred.f.type === 'K') sc = foeGuards.length ? 30000 : 1e8;
              if (margin < expose) sc -= base * 0.7;
              if (sc > 0) acts.push({ id: p.id, x: g.x, y: g.y, s: sc, tag: 'predict', cost: ty === 'S' ? 0.5 : 1 });
              continue;
            }
          }

          /* 将走位：只在当前格真要挨打时动 */
          if (isK) {
            if (curD > kingReact) continue;
            let ks = Math.min(Math.max(margin, 0), 45000) * 0.62;
            if (margin < cool + 900) ks -= 1e6;
            let mob = 0;
            for (const [dx, dy] of ORTH) {
              const nx = g.x + dx, ny = g.y + dy;
              if (!pal(nx, ny, MP0, MP1) || occ[ix(nx, ny)]) continue;
              if (dang[ix(nx, ny)] < cool) continue;
              mob++;
            }
            ks += mob * 2600;
            ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 800;
            let cov = 0;
            for (const d of mine) {
              if (d.id === p.id || d.moving || d.busy || t < d.cdEnd || d.type === 'K') continue;
              if (canHit(d.type, d.x, d.y, g.x, g.y)) cov++;
            }
            ks += cov * 5200;
            if (myGuards.length) ks += 300;
            if (curD < cool + 1200) ks += 60000;
            acts.push({ id: p.id, x: g.x, y: g.y, s: ks, tag: 'king', cost: 1 });
            continue;
          }

          /* 士：守九宫角（将的转生点），非必要不动 */
          if (ty === 'A') {
            const baseY = SIDE === 'r' ? 9 : 0;
            const corner = g.y === baseY && (g.x === 3 || g.x === 5);
            const curCorner = p.y === baseY && (p.x === 3 || p.x === 5);
            if (curD > 2600 && !(!curCorner && frac < 0.15)) continue;
            let as = pal(g.x, g.y, MP0, MP1) ? (corner ? 600 : -400) : -30000;
            if (curD < 2600) as += 2600;
            if (margin < expose) as -= 1500;
            acts.push({ id: p.id, x: g.x, y: g.y, s: as, tag: 'type', cost: 1 });
            continue;
          }

          /* 象：留家触发疾行羁绊；安全时参与升星（升星在专门 pass 处理）*/
          if (ty === 'E') {
            let es = -3;
            if (pal(g.x, g.y, MP0, MP1)) es += 70;
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) es -= 400;
            if (margin < expose) es -= base * 0.8;
            if (curD < 2600) es += 900;
            acts.push({ id: p.id, x: g.x, y: g.y, s: es, tag: 'type', cost: 1 });
            continue;
          }

          /* 炮：无弹回炮位装填，有弹找线 */
          if (ty === 'C') {
            let cs = -6;
            if (!p.ammo) {
              const pads = api.pads(SIDE);
              let dNow = 99, dNew = 99;
              for (const q of pads) {
                dNow = Math.min(dNow, Math.abs(p.x - q.x) + Math.abs(p.y - q.y));
                dNew = Math.min(dNew, Math.abs(g.x - q.x) + Math.abs(g.y - q.y));
              }
              cs += (dNow - dNew) * 90;
              if (dNew === 0) cs += 260;
            }
            cs += Math.min(palaceHits('C', g.x, g.y), 2) * 80;
            if (margin < expose) cs -= base * 0.7;
            acts.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'type', cost: 1 });
            continue;
          }

          /* 车 / 马 / 兵：位置价值 */
          let ps = -6;
          if (margin < expose) ps -= base * (1 - Math.max(0, margin) / expose) * 1.7;
          else ps += 26;
          const fleeing = curD < cool + 2500;
          if (fleeing) ps += base * 0.5 * (1 - curD / (cool + 2500));
          if (!fleeing && ps < -20 && margin < expose) continue;
          const hits = palaceHits(ty, g.x, g.y);
          ps += Math.min(hits, 3) * (ty === 'R' ? 78 : 62);
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y)) ps += 300;
          const dNow = palDist(p.x, p.y, FP0, FP1), dNew = palDist(g.x, g.y, FP0, FP1);
          if (protect) ps += 30 + (palDist(p.x, p.y, MP0, MP1) - palDist(g.x, g.y, MP0, MP1)) * 120;
          else ps += (dNow - dNew) * 22;
          if (screen[gk]) ps += 130;
          if (ty === 'S') {
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            ps += cross ? 60 : 26;
            // 掉头兵往回走是回防，不额外罚；未掉头兵别后退
            if (!p.turned && !cross && (g.y - p.y) * FWD < 0) ps -= 40;
          }
          if (ty === 'R') {
            const homeY = SIDE === 'r' ? 9 : 0;
            if (p.y === homeY && g.y !== homeY) ps += 40;
          }
          for (const f of movers) if (f.moving.x === g.x && f.moving.y === g.y) { ps -= base * 1.5; break; }
          acts.push({ id: p.id, x: g.x, y: g.y, s: ps, tag: 'move', cost: ty === 'S' ? 0.5 : 1 });
        }
      }

      /* ---- 双象升星：同星两象同回合飞向同一空格，同时落地即合成 ---- */
      let mergePair = null;
      {
        const eles = idle.filter(p => p.type === 'E' && p.star < 3);
        for (let i = 0; i < eles.length && !mergePair; i++) {
          for (let j = i + 1; j < eles.length && !mergePair; j++) {
            const a = eles[i], b = eles[j];
            if (a.star !== b.star) continue;
            const la = api.legal(a.id), lb = api.legal(b.id);
            const setB = new Set(lb.filter(g => g.kind === 'move').map(g => ix(g.x, g.y)));
            for (const g of la) {
              if (g.kind !== 'move' || !setB.has(ix(g.x, g.y))) continue;
              const arr = (a.star + 1) * myPer.E;
              // 合成后冷却翻倍，落点必须撑得住
              if (dang[ix(g.x, g.y)] < arr + 2 * myCd.E + 600) continue;
              const gain = api.value('E', a.star + 1) - 2 * api.value('E', a.star);
              let ms = 700 + gain + (pal(g.x, g.y, MP0, MP1) ? 300 : 0);
              mergePair = { a: a.id, b: b.id, x: g.x, y: g.y, s: ms };
              break;
            }
          }
        }
      }

      if (!acts.length && !mergePair) return [];

      /* ---- 名额分配：将危险时预留一个名额 ---- */
      // 将冷却时也要预留名额：它一解冻就得能跑，不能等名额被进攻子占满
      const kingNeedsSlot = kingD < myCd.K + 4500 && !myK.moving;
      let budget = avail;
      let reserve = 0;
      // 多名额时只在还有富余时留一个给将（免得掐死进攻）；
      // 单名额(maxMov=1)时只要将需要就死死留住——那是将唯一的活路
      if (kingNeedsSlot && (avail > 1 || MAXMOV === 1)) reserve = 1;
      const out = [];
      const used = Object.create(null);
      let spent = 0;

      function take(a) {
        if (used[a.id]) return false;
        if (spent + a.cost > budget + 1e-9) return false;
        used[a.id] = 1; spent += a.cost;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        return true;
      }

      // 1. 将的逃命优先
      let bestKing = null;
      for (const a of acts) if (a.tag === 'king' && (!bestKing || a.s > bestKing.s)) bestKing = a;
      if (bestKing && bestKing.s > -1e5) {
        budget = avail;           // 将可以用满名额
        take(bestKing);
        budget = avail - spent;   // 其余子用剩下的
        reserve = 0;
      } else {
        budget = avail - reserve;
      }

      // 2. 升星（要两个名额，且不与将逃命冲突）
      if (mergePair && !used[mergePair.a] && !used[mergePair.b] &&
          spent + 2 <= budget + 1e-9 && mergePair.s > 0) {
        used[mergePair.a] = 1; used[mergePair.b] = 1; spent += 2;
        out.push({ id: mergePair.a, x: mergePair.x, y: mergePair.y, append: false });
        out.push({ id: mergePair.b, x: mergePair.x, y: mergePair.y, append: false });
      }

      // 3. 其余按分补满
      acts.sort((a, b) => b.s - a.s);
      for (const a of acts) {
        if (spent >= budget - 1e-9) break;
        if (a.tag === 'move' && a.s < 12) continue;
        if (a.tag === 'type' && a.s < 10) continue;
        if (a.tag === 'king') continue;
        take(a);
      }
      return out;
    }
  };
};