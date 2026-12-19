/* ============================================================================
   codexds · 即时象棋 bot
   设计要点：
   1) 所有时间量都由 api.cfg / api.rate 现算，不写死 5000、3 之类的常数。
   2) 落点安全用敌人最早能到达该格的时间图判断；移动中的子不可吃，
      所以真正的风险是落地后冷却期里被赶到。
   3) 炮：先取得「炮·直射」羁绊，再在冷却中预排炮击。hunter 的威胁图只统计
      当下可动的敌子，冷却中的炮在它眼里不存在；弹道超过 9 秒时它的将也不会躲。
   4) 将/士优先保命，士还是将的替死护盾，不能随便送。
   ========================================================================== */
module.exports = function codexdsBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';

  return {
    interval: 140,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const T = cfg.types;
      const MOVE = cfg.moveMs;
      const CDR = cfg.cdRatio;
      const SHOT = cfg.shotSpeed || 2.5;

      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length) return [];

      const idx = (x, y) => y * 9 + x;
      const inB = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
      const md = (ax, ay, bx, by) => Math.abs(ax - bx) + Math.abs(ay - by);
      const inPalace = (x, y, side) => x >= 3 && x <= 5 && (side === 'r' ? y >= 7 : y <= 2);
      const palaceDist = (x, y, side) => {
        const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
        const y0 = side === 'r' ? 7 : 0, y1 = side === 'r' ? 9 : 2;
        const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
        return dx + dy;
      };

      const myKing = mine.find(p => p.type === 'K') || null;
      const foeKing = foes.find(p => p.type === 'K') || null;
      if (!myKing) return [];

      const myBonds = api.bonds() || {};

      /* ---- 敌方的实际倍率（api.rate 只给本方，敌方按可见羁绊推断） ---- */
      let foeBondH = false, foeBondE = false, foeBondC = false, foeEStar = 0;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || !inPalace(f.x, f.y, FOE)) continue;
        if (f.type === 'H') foeBondH = true;
        if (f.type === 'C') foeBondC = true;
        if (f.type === 'E') { foeBondE = true; if (f.star > foeEStar) foeEStar = f.star; }
      }
      function foeRate(type) {
        const b = T[type] || { spd: 1, cd: 1 };
        let spd = b.spd, cd = b.cd;
        if (foeBondH) {
          if (type === 'R') { spd = 0.85; cd = 0.45; }
          else if (type === 'H') { spd = 0.55; cd = 1.00; }
        }
        if (type === 'E' && foeBondE) {
          spd *= (foeEStar >= 3 ? 0.46 : foeEStar === 2 ? 0.58 : 0.70);
        }
        return { spd, cd };
      }
      function myRate(type) {
        const r = api.rate(type);
        return r && r.spd ? r : { spd: (T[type] || {}).spd || 1, cd: (T[type] || {}).cd || 1 };
      }

      function travel(type, fx, fy, tx, ty, rate) {
        const per = MOVE * rate.spd;
        const dx = Math.abs(tx - fx), dy = Math.abs(ty - fy);
        if (type === 'R' || type === 'C') return (dx + dy) * per;
        if (type === 'H') return 2 * per;
        if (type === 'E') return Math.max(dx, dy) * per;
        return per;
      }

      const myRates = {};
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!myRates[p.type]) myRates[p.type] = myRate(p.type);
      }

      /* ---- 可见的静止占位 ---- */
      const occ = new Array(90).fill(null);
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) occ[idx(p.x, p.y)] = p;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) occ[idx(f.x, f.y)] = f;
      }

      /* ---- 敌人最早到达时间图 ----
         th[k] = 敌人最早能吃到我站在这一格的子的绝对时刻。 */
      const th = new Array(90).fill(Infinity);
      const mark = (x, y, v) => {
        if (!inB(x, y)) return;
        const k = idx(x, y);
        if (v < th[k]) th[k] = v;
      };

      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const er = foeRate(f.type);
        const per = MOVE * er.spd;
        const cdMs = MOVE * CDR * er.cd;

        if (f.moving) {
          const tx = f.moving.x, ty = f.moving.y;
          // 它落地那一下就能吃掉这一格上的我
          mark(tx, ty, f.moving.t1);
          const st = f.moving.t1 + cdMs;
          // 粗略估计它落地后的下一步威胁
          if (f.type === 'C') {
            const fly = md(tx, ty, myKing.x, myKing.y) * per / SHOT;
            // 炮的真实射界靠 legal 拿不到（移动中），只在同一线时保守估计
            for (let x = 0; x < 9; x++) {
              for (let y = 0; y < 10; y++) {
                if (x === tx && y === ty) continue;
                if (x === tx || y === ty) {
                  const d = md(tx, ty, x, y);
                  mark(x, y, st + d * per / SHOT);
                }
              }
            }
          } else {
            for (let x = 0; x < 9; x++) for (let y = 0; y < 10; y++) {
              const d = md(tx, ty, x, y);
              const dur = (f.type === 'H') ? 2 * per
                        : (f.type === 'E') ? Math.max(Math.abs(x - tx), Math.abs(y - ty)) * per
                        : d * per;
              mark(x, y, st + dur);
            }
          }
          continue;
        }
        if (f.busy) continue;   // 炮在弹道里，落地后会进冷却，先不当作即时威胁

        const st = Math.max(t, f.cdEnd);
        const ls = api.legal(f.id);
        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          let dur;
          if (g.kind === 'fire' || g.kind === 'shoot') {
            dur = md(f.x, f.y, g.x, g.y) * per / SHOT;
          } else {
            dur = travel(f.type, f.x, f.y, g.x, g.y, er);
          }
          mark(g.x, g.y, st + dur);
        }
      }

      /* 炮的特殊性：空落点也可能是下一拍的炮靶。当前 legal() 只列“已有敌子”
         的炮击目标，因此必须单独覆盖整条线上“恰好一个炮架”的空格；
         敌方若有「炮·直射」，零炮架的同线空格同样是威胁。 */
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'C' || f.moving || f.busy || !f.ammo) continue;
        const er = foeRate(f.type);
        const per = MOVE * er.spd;
        const st = Math.max(t, f.cdEnd);
        for (let x = 0; x < 9; x++) {
          for (let y = 0; y < 10; y++) {
            if (x !== f.x && y !== f.y) continue;
            if (x === f.x && y === f.y) continue;
            let n = 0, x0 = f.x, y0 = f.y;
            const sx = x > f.x ? 1 : (x < f.x ? -1 : 0);
            const sy = y > f.y ? 1 : (y < f.y ? -1 : 0);
            x0 += sx; y0 += sy;
            while (x0 !== x || y0 !== y) {
              if (occ[idx(x0, y0)]) n++;
              x0 += sx; y0 += sy;
            }
            if (n === 1 || (n === 0 && foeBondC)) {
              mark(x, y, st + md(f.x, f.y, x, y) * per / SHOT);
            }
          }
        }
      }

      /* ---- 正在直接威胁将的敌子：所有吃子/炮击都要优先处理 ---- */
      const urgentIds = {};
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || f.busy || t < f.cdEnd) continue;
        const fl = api.legal(f.id);
        for (let j = 0; j < fl.length; j++) {
          const gg = fl[j];
          if (gg.x === myKing.x && gg.y === myKing.y) { urgentIds[f.id] = 1; break; }
        }
      }

      /* ---- 将/士所在国的保护 ---- */
      let myAdvisors = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'A' && !p.moving && inPalace(p.x, p.y, SIDE)) myAdvisors++;
      }
      let foeAdvisors = 0;
      const foeAdvisorList = [];
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type === 'A' && !f.moving && inPalace(f.x, f.y, FOE)) {
          foeAdvisors++;
          foeAdvisorList.push(f);
        }
      }

      /* ---- 某兵种从某格能否打到目标（只用于位置价值） ---- */
      function canHit(type, gx, gy, target) {
        if (!target) return false;
        const dx = target.x - gx, dy = target.y - gy;
        const adx = Math.abs(dx), ady = Math.abs(dy);
        if (!dx && !dy) return false;
        const dir = SIDE === 'r' ? -1 : 1;
        if (type === 'R') {
          if (dx && dy) return false;
          let x = gx, y = gy;
          const sx = dx ? (dx > 0 ? 1 : -1) : 0, sy = dy ? (dy > 0 ? 1 : -1) : 0;
          x += sx; y += sy;
          while (x !== target.x || y !== target.y) {
            if (!inB(x, y) || occ[idx(x, y)]) return false;
            x += sx; y += sy;
          }
          return true;
        }
        if (type === 'C') {
          if (dx && dy) return false;
          let x = gx, y = gy, n = 0;
          const sx = dx ? (dx > 0 ? 1 : -1) : 0, sy = dy ? (dy > 0 ? 1 : -1) : 0;
          x += sx; y += sy;
          while (x !== target.x || y !== target.y) {
            if (!inB(x, y)) return false;
            if (occ[idx(x, y)]) n++;
            x += sx; y += sy;
          }
          return n === 1 || (n === 0 && myBonds.C);
        }
        if (type === 'H') {
          if (!((adx === 1 && ady === 2) || (adx === 2 && ady === 1))) return false;
          const lx = gx + (adx === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ady === 2 ? (dy > 0 ? 1 : -1) : 0);
          return !occ[idx(lx, ly)];
        }
        if (type === 'S') {
          if (dx === 0 && dy === dir) return true;
          const crossed = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return crossed && dy === 0 && adx === 1;
        }
        if (type === 'A' || type === 'K') return md(gx, gy, target.x, target.y) === 1;
        return false;
      }

      /* ---- 驻防：留 1–2 个车/马/炮在家附近，专门清渗透子 ---- */
      const guardIds = {};
      {
        const cand = [];
        for (let i = 0; i < mine.length; i++) {
          const p = mine[i];
          if (p.type === 'K' || p.type === 'S' || p.type === 'A') continue;
          cand.push(p);
        }
        cand.sort((a, b) => palaceDist(a.x, a.y, SIDE) - palaceDist(b.x, b.y, SIDE));
        let needGuard = 1;
        for (let i = 0; i < foes.length; i++) {
          if (palaceDist(foes[i].x, foes[i].y, SIDE) <= 5) { needGuard = 2; break; }
        }
        for (let i = 0; i < cand.length && i < needGuard; i++) guardIds[cand[i].id] = 1;
      }

      const maxMov = cfg.maxMov || 3;
      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].moving) movingNow++;
      const slots = Math.max(0, maxMov - movingNow);

      /* ---- 将的安全：先决定将要不要动 ---- */
      const kingIdx = idx(myKing.x, myKing.y);
      // 飞行中的炮弹如果正对着将，威胁时间就是命中时刻
      let kingShotT = Infinity;
      for (let i = 0; i < api.shots.length; i++) {
        const sh = api.shots[i];
        if (sh.side === FOE && sh.x === myKing.x && sh.y === myKing.y) {
          if (sh.t1 < kingShotT) kingShotT = sh.t1;
        }
      }
      const kingDanger = Math.min(th[kingIdx], kingShotT);
      const kingCd = MOVE * CDR * myRates.K.cd;
      const kingReady = !myKing.moving && !myKing.busy && !myKing.q && t >= myKing.cdEnd;

      // 任何已经指向将的威胁，只要还来得及起步就必须处理；
      // 远程炮的弹道可能十几秒，但起步只需一瞬间，不能拿 5 秒阈值把它漏掉。
      const needKingMove = kingReady && kingDanger < t + Math.max(14000, kingCd + 7000);
      let kingAct = null;
      if (kingReady) {
        const ls = api.legal(myKing.id);
        let bestS = -Infinity, bestLife = -Infinity;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          // 将主动吃普通子会撞上对方的走进来指令，同速对撞时双方都死。
          // 只有吃对方将才是直接获胜，其余情况一律走空格。
          if (g.kind === 'cap') {
            const vv = api.at(g.x, g.y);
            if (!vv || vv.type !== 'K') continue;
          }
          const arrive = t + travel('K', myKing.x, myKing.y, g.x, g.y, myRates.K);
          const d = th[idx(g.x, g.y)];
          // 真实生存时间：移动途中不可被吃；落地后最多活到 d
          const life = Math.max(arrive, Math.min(d, arrive + kingCd + 12000)) - t;
          let s = life;
          if (d < arrive + 1200) s -= 8000;          // 落地即死
          else if (d < arrive + kingCd) s -= 2200;   // 冷却期里会被吃
          s -= Math.abs(g.x - 4) * 350;
          s -= Math.abs(g.y - (SIDE === 'r' ? 8 : 1)) * 300;

          let mob = 0;
          const nd = [[1, 0], [-1, 0], [0, 1], [0, -1]];
          for (let q = 0; q < 4; q++) {
            const nx = g.x + nd[q][0], ny = g.y + nd[q][1];
            if (!inPalace(nx, ny, SIDE)) continue;
            if (occ[idx(nx, ny)]) continue;
            if (th[idx(nx, ny)] < arrive + kingCd) continue;
            mob++;
          }
          s += mob * 2000;

          for (let q = 0; q < mine.length; q++) {
            const d2 = mine[q];
            if (d2.id === myKing.id || d2.moving || d2.busy || t < d2.cdEnd) continue;
            if (d2.type === 'K') continue;
            if (canHit(d2.type, d2.x, d2.y, { x: g.x, y: g.y })) s += 700;
          }
          if (s > bestS) {
            bestS = s;
            bestLife = life;
            kingAct = { id: myKing.id, x: g.x, y: g.y, append: false };
          }
        }

        // 原地还能活多久。将还没到非走不可时，不为了看起来更远白送冷却。
        const stayLife = kingDanger === Infinity ? 30000 : Math.max(0, kingDanger - t);
        if (!needKingMove || bestLife < stayLife + 300) kingAct = null;
      }
      /* ---- 预排炮击：冷却中的炮也能先把目标写进队列 ---- */
      const preShots = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type !== 'C' || p.moving || p.busy || p.q) continue;
        if (!p.ammo) continue;
        const ls = api.legal(p.id);
        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          if (g.kind !== 'fire' && g.kind !== 'shoot') continue;
          const v = api.at(g.x, g.y);
          if (!v) continue;
          const val = api.value(v.type, v.star);
          // 别把炮弹浪费在远处小兵上：留给定将/士/车/马/炮或已经杀到九宫边的兵。
          if (v.type === 'S' && !urgentIds[v.id] && palaceDist(v.x, v.y, SIDE) > 2) continue;
          const impact = t + md(p.x, p.y, g.x, g.y) * MOVE * myRates.C.spd / SHOT;
          // 目标在落地/冷却结束前跑不掉 = 几乎必中
          const locked = v.cdEnd > impact - 200;
          const blind = impact - t > 9000;   // hunter 的将只对 9 秒内的威胁做反应
          let s = val * 1.5;
          if (v.type === 'K') s += 1e8;
          if (v.type === 'A') s += 1600;     // 拆掉替死护盾
          if (v.type === 'R' || v.type === 'C') s += 500;
          if (urgentIds[v.id]) s += 4200;
          if (v.type === 'S' && palaceDist(v.x, v.y, SIDE) <= 3) s += 900;
          if (locked) s += val * 1.8;
          if (blind) s += 400;
          // 自己开炮期间是静止的
          const selfThreat = th[idx(p.x, p.y)];
          if (selfThreat < t + 2500) s -= 1400;
          if (s > 0) preShots.push({ id: p.id, x: g.x, y: g.y, append: false, s: s, kind: 'shot', victim: v });
        }
      }
      preShots.sort((a, b) => b.s - a.s);

      /* ---- 普通动作 ---- */
      const acts = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || p.q) continue;
        if (p.id === myKing.id) continue;
        if (t < p.cdEnd) continue;               // 普通子不预排，避免计划过期

        const base = api.value(p.type, p.star);
        const r = myRates[p.type] || myRate(p.type);
        const cdMs = MOVE * CDR * r.cd;
        const curK = idx(p.x, p.y);
        const curThreat = th[curK];
        const ls = api.legal(p.id);
        if (!ls.length) continue;
        const isAdvisor = p.type === 'A';
        const isGuard = isAdvisor || !!guardIds[p.id];

        /* 士是将的替死护盾，也是九宫里的占位。没有直接威胁就不动：
           士乱走会把将的逃生格堵死（1028 的败局就是这样，将在角上无路可走）。 */
        if (isAdvisor && curThreat > t + 1800) continue;
        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const k = idx(g.x, g.y);
          const victim = api.at(g.x, g.y);
          const arrive = t + travel(p.type, p.x, p.y, g.x, g.y, r);
          const landThreat = th[k];
          let s = 0;

          if (g.kind === 'cap') {
            if (!victim) continue;
            const val = api.value(victim.type, victim.star);
            s += val * 1.35;
            if (victim.type === 'K') s += 1e8;
            if (victim.type === 'A') s += 900;
            if (victim.type === 'C') s += 450;
            if (urgentIds[victim.id]) s += 3200;
            if (victim.type === 'S' && palaceDist(victim.x, victim.y, SIDE) <= 3) s += 700;
            if (isGuard && palaceDist(victim.x, victim.y, SIDE) <= 3) s += 900;
            // 目标在冷却里，赶得上就是白吃
            if (victim.cdEnd > arrive - 200) s += val * 1.6;
            // 反过来，自己落地要挨打就不值
            if (landThreat < arrive + cdMs * 0.9) s -= base * 2.6;
            else s += 120;
          } else if (g.kind === 'fire' || g.kind === 'shoot') {
            if (!victim) continue;
            const val = api.value(victim.type, victim.star);
            const impact = t + md(p.x, p.y, g.x, g.y) * MOVE * r.spd / SHOT;
            s += val * 1.4;
            if (victim.type === 'K') s += 1e8;
            if (victim.type === 'A') s += 700;
            if (victim.cdEnd > impact - 200) s += val * 1.2;
            // 开炮时炮自身静止
            if (th[curK] < t + 2500) s -= base * 1.5;
          } else if (g.kind === 'merge') {
            s += 300;
            if (landThreat < arrive + cdMs) s -= 500;
          } else {
            s += 4;
            // 逃离当前危险
            if (curThreat < t + 2200) {
              s += base * 1.4;
              if (landThreat > curThreat + 2000) s += base * 0.8;
            }
            if (landThreat < arrive + cdMs * 0.9) s -= base * 2.2;
            else s += base * 0.22;

            // 将/士的站位
            if (isAdvisor) {
              const cornerX = (g.x === 3 || g.x === 5);
              s += cornerX ? 260 : -80;
              if (palaceDist(p.x, p.y, SIDE) === 0) s += 100;
            }
            if (isGuard && !isAdvisor) {
              const pd = palaceDist(g.x, g.y, SIDE);
              if (pd <= 2) s += 260;
              else if (pd <= 3) s += 120;
              else s -= 260 + (pd - 3) * 120;
            }

            // 朝敌将压上，但权重小；真正的收益是站到打得着的地方
            if (foeKing) {
              s += (md(p.x, p.y, foeKing.x, foeKing.y) - md(g.x, g.y, foeKing.x, foeKing.y)) * 3;
              if (canHit(p.type, g.x, g.y, foeKing)) s += 420;
              if (foeAdvisorList.length && p.type !== 'A') {
                for (let q = 0; q < foeAdvisorList.length; q++) {
                  if (canHit(p.type, g.x, g.y, foeAdvisorList[q])) { s += 180; break; }
                }
              }
            }

            // 车：别堵在底线
            if (p.type === 'R') {
              const homeY = SIDE === 'r' ? 9 : 0;
              if (g.y !== homeY) s += 55;
            }
            // 兵：便宜、复活快、移动中不可吃。持续压进本身就是进攻和防守。
            if (p.type === 'S') {
              const crossed = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
              const fwd = SIDE === 'r' ? (p.y - g.y) : (g.y - p.y);
              s += crossed ? 90 : 60;
              s += fwd * 90;
              if (g.x === 4) s += 80;
            }
            // 象：不为了升星跑太远
            if (p.type === 'E' && !inPalace(g.x, g.y, SIDE)) s -= 70;
          }
          acts.push({ id: p.id, x: g.x, y: g.y, append: false, s: s, kind: g.kind, piece: p });
        }
      }

      /* ---- 炮位/羁绊维护：没弹药的炮回炮位装填；有弹但没直射就进宫 ---- */
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type !== 'C' || p.moving || p.busy || p.q) continue;
        if (t < p.cdEnd) continue;
        const ls = api.legal(p.id);
        if (!ls.length) continue;
        const curPadD = Math.min(
          ...api.pads(SIDE).map(q => md(p.x, p.y, q.x, q.y))
        );
        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          if (g.kind !== 'move') continue;
          const arrive = t + travel('C', p.x, p.y, g.x, g.y, myRates.C);
          const landThreat = th[idx(g.x, g.y)];
          let s = -60;
          if (!p.ammo) {
            const dNew = Math.min(...api.pads(SIDE).map(q => md(g.x, g.y, q.x, q.y)));
            s += (curPadD - dNew) * 95;
          } else if (!myBonds.C) {
            const pd = palaceDist(g.x, g.y, SIDE);
            s += (palaceDist(p.x, p.y, SIDE) - pd) * 180;
            if (inPalace(g.x, g.y, SIDE)) s += 850;
          }
          if (landThreat < arrive + MOVE * CDR * myRates.C.cd) s -= 1400;
          acts.push({ id: p.id, x: g.x, y: g.y, append: false, s: s, kind: 'move', piece: p });
        }
      }

      /* ---- 选动作 ---- */
      const out = [];
      const used = {};
      const take = o => {
        if (!o || used[o.id] || out.length >= slots) return false;
        used[o.id] = 1;
        out.push({ id: o.id, x: o.x, y: o.y, append: false });
        return true;
      };

      // 1) 将先占位
      if (kingAct) take(kingAct);

      // 2) 炮击，优先打将/士/车/炮
      preShots.sort((a, b) => b.s - a.s);
      for (let i = 0; i < preShots.length; i++) {
        if (out.length >= slots) break;
        const a = preShots[i];
        if (used[a.id]) continue;
        // 不要为了一个小兵把炮弹浪费掉：除非目标被锁死或收益已足够
        if (a.victim.type === 'S' && !(a.victim.cdEnd > t + 3000) && a.victim.type !== 'K') {
          // 低价值目标只在没有更好的时候再打
          if (a.s < 500) continue;
        }
        take(a);
      }

      // 3) 普通动作
      acts.sort((a, b) => b.s - a.s);
      for (let i = 0; i < acts.length; i++) {
        if (out.length >= slots) break;
        take(acts[i]);
      }

      return out;
    }
  };
};








