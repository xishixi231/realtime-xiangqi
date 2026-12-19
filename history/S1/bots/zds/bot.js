/* ============================================================================
   zds —— 即时象棋 bot
   ----------------------------------------------------------------------------
   核心机制：「静止即破绽、移动即无敌」。所有判断都折算成**毫秒**：

   1. **威胁表 = 几何可达性**，不是 api.legal 的 cap 列表。
      cap 列表只覆盖"现在有子占着"的格子；空格在敌人眼里是 move。
      我落在空格上，敌人下一手就能走进来吃——只查 cap 会以为安全。
      所以按兵种几何 + 阻挡自己算：车走直线通不通、马腿、炮架、兵的朝向。
      一命令能到的按行军时间算；到不了的多算一次冷却（它得先落脚）。

   2. **落地安全门槛**：我落地后要冷却 cdMs，这段时间是活靶。
      只有"最快威胁到达"晚于"我冷却结束"的落点才允许停。不安全就不去。

   3. **偷袭**：敌人（和 hunter 一样）只看得见静止且就绪的子，
      看不见正在飞行的子。所以从两格外起步的吃子几乎没有预警。

   4. **将的命**：士静止在九宫 = 将死一次能替死。所以士常驻九宫，
      但收到炮击预警要立刻让开（对面不会躲炮，我会）。

   5. 领先且过半 → 收工模式：不换子、不压上，把子力领先带到终局裁决。
   ========================================================================== */

module.exports = function zdsBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const FWD = SIDE === 'r' ? -1 : 1;

  const BASE = {
    R: { spd: 0.55, cd: 1.00 }, H: { spd: 0.85, cd: 0.45 },
    C: { spd: 0.80, cd: 1.00 }, E: { spd: 1.00, cd: 1.20 },
    A: { spd: 1.05, cd: 1.00 }, K: { spd: 1.30, cd: 1.60 },
    S: { spd: 1.40, cd: 0.85 }
  };
  const VAL = { R: 900, H: 400, C: 450, E: 200, A: 200, K: 100000, S: 100 };

  const idx = (x, y) => y * 9 + x;
  const inPal = (x, y, s) => x >= 3 && x <= 5 && (s === 'r' ? (y >= 7 && y <= 9) : (y >= 0 && y <= 2));
  const man = (a, b, c, d) => Math.abs(a - c) + Math.abs(b - d);
  const palDist = (x, y, s) => {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const y0 = s === 'r' ? 7 : 0, y1 = s === 'r' ? 9 : 2;
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  };

  return {
    interval: 200,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg || {};
      const moveMs = cfg.moveMs || 5000;
      const cdRatio = cfg.cdRatio == null ? 0.8 : cfg.cdRatio;
      const maxMov = cfg.maxMov || 3;
      const shotSpeed = cfg.shotSpeed || 2.5;
      const maxMs = cfg.maxMs || 600000;

      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];
      const myKing = mine.find(p => p.type === 'K') || null;
      const foeKing = foes.find(p => p.type === 'K') || null;
      if (!myKing) return [];

      const myBond = api.bonds() || {};

      /* ---------------- 倍率 ---------------- */
      const rate = {};
      for (const ty in BASE) rate[ty] = api.rate(ty) || BASE[ty];

      /* 敌方羁绊（api.bonds 只给我方，这里由"静止在敌宫内的子"自行推断） */
      let fH = false, fE = false, fEStar = 0, fC = false;
      for (const f of foes) {
        if (f.moving || !inPal(f.x, f.y, FOE)) continue;
        if (f.type === 'H') fH = true;
        else if (f.type === 'E') { fE = true; if (f.star > fEStar) fEStar = f.star; }
        else if (f.type === 'C') fC = true;
      }
      const fSpd = ty => {
        if (ty === 'R') return fH ? BASE.H.spd : BASE.R.spd;
        if (ty === 'H') return fH ? BASE.R.spd : BASE.H.spd;
        if (ty === 'E' && fE) return [0, 0.70, 0.58, 0.46][Math.max(1, Math.min(3, fEStar))];
        return BASE[ty].spd;
      };
      const fCd = ty => {
        if (ty === 'R') return fH ? BASE.H.cd : BASE.R.cd;
        if (ty === 'H') return fH ? BASE.R.cd : BASE.H.cd;
        return BASE[ty].cd;
      };
      const myPer = ty => moveMs * rate[ty].spd;
      const myCdOf = ty => moveMs * cdRatio * rate[ty].cd;
      const val = p => {
        const b = VAL[p.type] || 100;
        if (p.type === 'E' && p.star > 1) return Math.round(b * (p.star === 2 ? 2.6 : 6));
        return b;
      };

      /* ---------------- 占用表（只含静止子） ---------------- */
      const occ = new Array(90).fill(null);
      for (const p of mine) if (!p.moving) occ[idx(p.x, p.y)] = p;
      for (const f of foes) if (!f.moving) occ[idx(f.x, f.y)] = f;

      function nBlock(fx, fy, tx, ty) {
        let n = 0, g = 0;
        const dx = Math.sign(tx - fx), dy = Math.sign(ty - fy);
        let x = fx + dx, y = fy + dy;
        while ((x !== tx || y !== ty) && g++ < 10) {
          if (occ[idx(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      }

      /* 某个兵种从 (gx,gy) 出发，能不能吃到 (tx,ty) 上的子（用于"我能不能打它"） */
      function canHit(type, gx, gy, tx, ty) {
        const dx = tx - gx, dy = ty - gy;
        const adx = Math.abs(dx), ady = Math.abs(dy);
        if (!dx && !dy) return false;
        if (type === 'R') return !(dx && dy) && nBlock(gx, gy, tx, ty) === 0;
        if (type === 'C') {
          if (dx && dy) return false;
          const b = nBlock(gx, gy, tx, ty);
          return b === 1 || (b === 0 && !!myBond.C);
        }
        if (type === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[idx(lx, ly)];
        }
        if (type === 'S') {
          if (dx === 0 && dy === FWD) return true;
          const crossed = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return crossed && ady === 0 && adx === 1;
        }
        if (type === 'E') return adx === ady && adx >= 1;
        return false;
      }

      /* 敌子一命令能不能走到 (tx,ty)（用于威胁判断：走得到，下一步就能吃我） */
      function foeReachOne(o, tx, ty) {
        const f = o.f;
        const dx = tx - f.x, dy = ty - f.y;
        const adx = Math.abs(dx), ady = Math.abs(dy);
        if (!dx && !dy) return false;
        if (f.type === 'R' || f.type === 'C') return !(dx && dy) && nBlock(f.x, f.y, tx, ty) === 0;
        if (f.type === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = f.x + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = f.y + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[idx(lx, ly)];
        }
        if (f.type === 'S') {
          const d = f.side === 'r' ? -1 : 1;
          if (dx === 0 && dy === d) return true;
          const crossed = f.side === 'r' ? f.y <= 4 : f.y >= 5;
          return crossed && ady === 0 && adx === 1;
        }
        if (f.type === 'E') {
          if (adx !== ady || adx < 2) return false;
          for (let k = 1; k < adx; k++) {
            if (occ[idx(f.x + Math.sign(dx) * k, f.y + Math.sign(dy) * k)]) return false;
          }
          return true;
        }
        return false;
      }

      const foeInfo = [];
      for (const f of foes) {
        foeInfo.push({ f, per: moveMs * fSpd(f.type), cdMs: moveMs * cdRatio * fCd(f.type) });
      }

      function travel(ty, fx, fy, tx, ty2, per) {
        const adx = Math.abs(tx - fx), ady = Math.abs(ty2 - fy);
        if (ty === 'H') return ((adx === 1 && ady === 2) || (adx === 2 && ady === 1)) ? 2 * per : 4 * per;
        if (ty === 'E') return Math.max(adx, ady) * per;
        return (adx + ady) * per;
      }

      /* 敌子 o 最快多少毫秒后能吃掉站在 (tx,ty) 的子。
         · 飞行中的敌人：落地就能接着吃（同一指令内换腿不冷却）→ 只加行军
         · 一命令走得到的格子：只加行军
         · 走不到的格子：它得先落一次地 → 加一个冷却 */
      function foeEta(o, tx, ty) {
        const f = o.f;
        const cdLeft = f.cdEnd > t ? f.cdEnd - t : 0;
        if (f.moving) {
          const land = f.moving.t1 > t ? f.moving.t1 - t : 0;
          if (f.moving.x === tx && f.moving.y === ty) return land;
          return land + travel(f.type, f.moving.x, f.moving.y, tx, ty, o.per);
        }
        let e = cdLeft + travel(f.type, f.x, f.y, tx, ty, o.per);
        if (!foeReachOne(o, tx, ty)) e += o.cdMs;
        /* 炮的远程：同线 + 正好一个炮架（或直射羁绊 + 空线） */
        if (f.type === 'C' && f.ammo) {
          const dx = Math.abs(tx - f.x), dy = Math.abs(ty - f.y);
          if ((!dx || !dy) && (dx + dy) > 0) {
            const b = nBlock(f.x, f.y, tx, ty);
            if (b === 1 || (b === 0 && fC)) {
              const fl = cdLeft + (dx + dy) * o.per / shotSpeed;
              if (fl < e) e = fl;
            }
          }
        }
        return e;
      }

      function etaAt(tx, ty, skipId) {
        let best = 1e9, n = 0;
        for (let i = 0; i < foeInfo.length; i++) {
          if (skipId && foeInfo[i].f.id === skipId) continue;
          const e = foeEta(foeInfo[i], tx, ty);
          if (e < best) best = e;
          if (e < 14000) n++;
        }
        return { eta: best, n };
      }

      function shotAt(gx, gy) {
        let best = 1e9;
        const shs = api.shots || [];
        for (let i = 0; i < shs.length; i++) {
          const s = shs[i];
          if (s.side === FOE && s.x === gx && s.y === gy) {
            const d = s.t1 - t;
            if (d < best) best = d;
          }
        }
        return best;
      }

      /* ---------------- 局面统计 ---------------- */
      let myMat = 0, foeMat = 0;
      for (const p of mine) if (p.type !== 'K') myMat += val(p);
      for (const f of foes) if (f.type !== 'K') foeMat += val(f);
      const frac = t / maxMs;
      const lead = myMat - foeMat;
      const protect = lead > 0 &&
        (frac > 0.9 || (frac > 0.75 && lead >= 300) || (frac > 0.55 && lead >= 700));

      let foeGuard = 0;
      for (const f of foes) if (f.type === 'A') foeGuard++;

      let intruder = null, minPD = 99;
      for (const f of foes) {
        if (f.moving) continue;
        const d = palDist(f.x, f.y, SIDE);
        if (d < minPD) minPD = d;
        if (d <= 2 && (!intruder || d < palDist(intruder.x, intruder.y, SIDE))) intruder = f;
      }
      const defcon = minPD <= 1 ? 2 : (minPD <= 3 ? 1 : 0);

      /* 覆盖九宫几格：驻防位置该按"能打进去几格"选，不是按"离宫近"选 */
      function coverage(type, gx, gy) {
        let n = 0;
        const ys = SIDE === 'r' ? [7, 8, 9] : [0, 1, 2];
        for (const y of ys) for (let x = 3; x <= 5; x++) {
          if (x === gx && y === gy) continue;
          if (canHit(type, gx, gy, x, y)) n++;
        }
        return n;
      }

      /* 驻防子：离九宫最近的 2 个强子；敌人压过来时加到 3 个。
         它们的作用是把"落进九宫的敌子"当场吃掉——将每 13 秒有 6.4 秒动不了，
         唯一活路是活在己方火力网里。 */
      const guardIds = {};
      {
        const cand = [];
        for (const p of mine) {
          if (p.type === 'K' || p.type === 'S' || p.type === 'E') continue;
          cand.push(p);
        }
        cand.sort((a, b) => palDist(a.x, a.y, SIDE) - palDist(b.x, b.y, SIDE));
        const need = defcon >= 1 ? 3 : 2;
        for (let i = 0; i < cand.length && i < need; i++) guardIds[cand[i].id] = 1;
      }

      /* ---------------- 将 ---------------- */
      const kingS = Math.min(etaAt(myKing.x, myKing.y).eta, shotAt(myKing.x, myKing.y));
      const kingMustMove = kingS < 16000;

      function kingScore(gx, gy) {
        const a = etaAt(gx, gy);
        const sh = shotAt(gx, gy);
        const eta = Math.min(a.eta, sh);
        let s = Math.min(eta, 32000) * 12 - a.n * 2600
              - (Math.abs(gx - 4) + Math.abs(gy - (SIDE === 'r' ? 8 : 1))) * 600;
        let mob = 0;
        for (const dd of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = gx + dd[0], ny = gy + dd[1];
          if (!inPal(nx, ny, SIDE) || occ[idx(nx, ny)]) continue;
          if (etaAt(nx, ny).eta > 10000 && shotAt(nx, ny) > 10000) mob++;
        }
        s += mob * 7000;
        let cov = 0;
        for (const d of mine) {
          if (d.id === myKing.id || d.moving || d.busy || t < d.cdEnd || d.type === 'K') continue;
          if (canHit(d.type, d.x, d.y, gx, gy)) cov++;
        }
        s += cov * 6000;
        return s;
      }

      /* ---------------- 候选 ---------------- */
      const acts = [];
      let kingAct = null;

      for (const p of mine) {
        if (p.moving || p.busy) continue;
        const isKing = p.type === 'K';

        if (isKing) {
          if (!kingMustMove) continue;
          let best = null;
          for (const g of api.legal(p.id)) {
            const s = kingScore(g.x, g.y);
            if (!best || s > best.s) best = { x: g.x, y: g.y, s };
          }
          if (best && best.s > kingScore(p.x, p.y) + 200) {
            kingAct = { id: p.id, x: best.x, y: best.y, append: false, s: best.s };
          }
          continue;
        }

        /* 冷却中的子：只有在"醒来那一刻就会被吃"且落点明显更安全时才排一条令 */
        if (t < p.cdEnd) {
          const mv = val(p);
          if (mv < 200) continue;
          const cur = Math.min(etaAt(p.x, p.y).eta, shotAt(p.x, p.y));
          if (cur > 4000) continue;
          let best = null;
          for (const g of api.legal(p.id)) {
            if (g.kind === 'merge') continue;
            const a = etaAt(g.x, g.y);
            const sc = Math.min(a.eta, shotAt(g.x, g.y)) - a.n * 800;
            if (!best || sc > best.s) best = { x: g.x, y: g.y, s: sc };
          }
          if (best && best.s > cur) acts.push({ id: p.id, x: best.x, y: best.y, append: false, s: mv * 0.6, tag: 'pre' });
          continue;
        }

        const legal = api.legal(p.id);
        if (!legal.length) continue;

        const mv = val(p);
        const per = myPer(p.type);
        const cdMs = myCdOf(p.type);
        const curA = etaAt(p.x, p.y);
        const curShot = shotAt(p.x, p.y);
        const curDeadIn = Math.min(curA.eta, curShot);
        const curFoeD = foeKing ? man(p.x, p.y, foeKing.x, foeKing.y) : 0;

        for (const g of legal) {
          const isFire = g.kind === 'fire' || g.kind === 'shoot';
          if (isFire && !p.ammo) continue;
          if (g.kind === 'merge') continue;

          const victim = api.at(g.x, g.y);
          if ((g.kind === 'cap' || isFire) && !victim) continue;

          /* 落地时刻 / 冷却结束时刻 / 落点最快威胁 */
          const tv = travel(p.type, p.x, p.y, g.x, g.y, per);
          const coolEnd = tv + cdMs;                     /* 相对现在 */
          let landEta, landN = 0;
          if (g.kind === 'cap' || g.kind === 'move') {
            /* 吃子时目标本身会被吃掉，不能再把它算成威胁 */
            const a = etaAt(g.x, g.y, g.kind === 'cap' ? victim.id : 0);
            landEta = a.eta; landN = a.n;
          } else {
            landEta = 1e9;
          }
          const shotEta = shotAt(g.x, g.y);
          const safe = Math.min(landEta, shotEta) > coolEnd + 600;

          /* ================= 吃子 ================= */
          if (g.kind === 'cap') {
            /* 将绝不吃子：将与子互换位 = 对撞同归于尽（policy=later，同 t0 两败），
               换任何子都是巨亏；而且将落地要冷却 6.4 秒。 */
            if (isKing) continue;
            let worth;
            if (victim.type === 'K') worth = 200000;
            else {
              worth = val(victim);
              if (victim.type === 'A' && inPal(victim.x, victim.y, FOE)) worth += 600;
              if (victim.type === 'C') worth += 220;
              if (victim.type === 'S') {
                const inMyHalf = SIDE === 'r' ? victim.y >= 5 : victim.y <= 4;
                if (inMyHalf) worth += 120;
              }
            }
            let s = worth;
            if (!safe) s -= mv * 1.15;
            /* 吃掉正在威胁我的那个子：解围 */
            acts.push({ id: p.id, x: g.x, y: g.y, append: false, s, tag: 'eat', safe });
            continue;
          }

          /* ================= 炮击 ================= */
          if (isFire) {
            let worth = val(victim) + 130;
            if (victim.type === 'K') worth = foeGuard > 0 ? 9000 : 900000;
            else if (victim.type === 'A' && inPal(victim.x, victim.y, FOE)) worth += 700;
            else if (victim.type === 'C') worth += 220;
            else if (victim.type === 'S') worth = 130;
            acts.push({ id: p.id, x: g.x, y: g.y, append: false, s: worth, tag: 'fire', safe: true });
            continue;
          }

          /* ================= 纯移动 ================= */
          let s = 0;
          const newThreat = Math.min(landEta, shotEta);
          const fleeGain = curDeadIn - newThreat;
          /* 逃命：站在别人嘴里，或者有炮弹正飞向这一格（我自己会躲，对面不会） */
          if (curDeadIn < 9500 && fleeGain > 1500) {
            s += mv * (curDeadIn < 5200 ? 2.2 : 0.8);
          }
          if (!safe) {
            s -= mv * 1.7;
            /* 只有"确实比原地安全"才允许落到不安全的格子 */
            if (!(curDeadIn < 6000 && fleeGain > 2500)) continue;
          } else {
            s += Math.min(landEta, 16000) * 0.008;
          }

          /* 站到能打到东西的位置 */
          for (const f of foes) {
            if (!canHit(p.type, g.x, g.y, f.x, f.y)) continue;
            if (f.type === 'K') s += 1500;
            else if (f.type === 'A' && inPal(f.x, f.y, FOE)) s += 430;
            else if (f.type === 'C') s += 300;
            else if (f.type === 'R') s += 260;
            else if (f.type === 'H') s += 210;
            else s += 50;
          }

          /* 压上 / 收工 */
          if (foeKing) {
            const d1 = man(g.x, g.y, foeKing.x, foeKing.y);
            const pushW = protect ? -1 : (frac > 0.6 ? 4 : 7);
            s += (curFoeD - d1) * pushW;
          }

          /* 回防 */
          if (intruder && defcon >= 1 && p.type !== 'S') {
            const d0 = man(p.x, p.y, intruder.x, intruder.y);
            const d1 = man(g.x, g.y, intruder.x, intruder.y);
            if (defcon === 2 || d0 <= 8) s += (d0 - d1) * (defcon === 2 ? 70 : 25);
          }

          /* 驻防子：站在能覆盖九宫的位置，别乱跑 */
          if (guardIds[p.id] && p.type !== 'S') {
            const pd1 = palDist(g.x, g.y, SIDE);
            s += coverage(p.type, g.x, g.y) * 150;
            if (pd1 <= 2) s += 260;
            else s -= 500 + pd1 * 60;
          }

          /* 炮：没弹药回炮位（装填 ×3）；有弹药别乱动 */
          if (p.type === 'C') {
            if (!p.ammo) {
              const pads = api.pads(SIDE);
              let d0 = 99, d1 = 99;
              for (const q of pads) {
                d0 = Math.min(d0, man(p.x, p.y, q.x, q.y));
                d1 = Math.min(d1, man(g.x, g.y, q.x, q.y));
              }
              s += (d0 - d1) * 55;
            } else s -= 40;
          }
          /* 士：九宫底线两角 = 将的复活点；有炮击预警时让开 */
          if (p.type === 'A') {
            const by = SIDE === 'r' ? 9 : 0;
            s += (g.y === by && (g.x === 3 || g.x === 5)) ? 240 : -60;
            if (curDeadIn < 9000 && fleeGain > 1500) s += mv * 0.5;
          }
          /* 兵：过河加价 */
          if (p.type === 'S') {
            const crossed = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            s += crossed ? 36 : 14;
            if (protect) s -= 100;
          }
          /* 车：离开拥堵的底线 */
          if (p.type === 'R') {
            const hy = SIDE === 'r' ? 9 : 0;
            if (g.y !== hy) s += 45;
          }
          /* 象：别过河 */
          if (p.type === 'E') {
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) s -= 600;
          }
          s -= 8;   /* 无谓移动的惩罚 */

          acts.push({ id: p.id, x: g.x, y: g.y, append: false, s, tag: 'move', safe });
        }
      }

      /* ---------------- 名额与出令 ---------------- */
      let movingNow = 0;
      for (const p of mine) if (p.moving) movingNow++;
      let slots = Math.max(0, maxMov - movingNow);

      const out = [];
      const used = {};

      if (kingAct) {
        out.push({ id: kingAct.id, x: kingAct.x, y: kingAct.y, append: false });
        used[kingAct.id] = 1;
      }
      /* 将随时可能要跑：给它留一个名额，但绝不因此把进攻端整个掐掉 */
      if (kingMustMove && !myKing.moving && slots > 1) slots -= 1;

      acts.sort((x, y) => y.s - x.s);

      let count = 0;
      for (const a of acts) {
        if (count >= slots) break;
        if (used[a.id]) continue;
        used[a.id] = 1;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        count++;
      }
      return out;
    }
  };
};
