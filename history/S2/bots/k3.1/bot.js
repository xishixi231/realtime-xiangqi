/* k3.1 — deadline / window bot
 * 所有判断都落在同一条时间轴上：到达、解冻、弹着、受击。
 * 炮击不占行军并发；移动则按真实冷却暴露期估价。
 */
module.exports = function tempoBot(ctx) {
  const ME = ctx && ctx.side === 'b' ? 'b' : 'r';
  const FOE = ME === 'r' ? 'b' : 'r';
  const FWD = ME === 'r' ? -1 : 1;
  const MY0 = ME === 'r' ? 7 : 0;
  const MY1 = ME === 'r' ? 9 : 2;
  const OP0 = ME === 'r' ? 0 : 7;
  const OP1 = ME === 'r' ? 2 : 9;
  const INF = 1e12;
  const TYPES = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const occ = new Array(90);

  const key = (x, y) => y * 9 + x;
  const inside = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
  const palace = (x, y, side) => x >= 3 && x <= 5 &&
    (side === 'r' ? y >= 7 && y <= 9 : y >= 0 && y <= 2);
  const md = (a, b, c, d) => Math.abs(a - c) + Math.abs(b - d);
  const pdist = (x, y, side) => {
    const dx = x < 3 ? 3 - x : x > 5 ? x - 5 : 0;
    const lo = side === 'r' ? 7 : 0;
    const hi = side === 'r' ? 9 : 2;
    return dx + (y < lo ? lo - y : y > hi ? y - hi : 0);
  };

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const moveMs = cfg.moveMs;
      const cdRatio = cfg.cdRatio;
      const shotSpeed = cfg.shotSpeed || 2.5;
      const mine = api.mine();
      const foes = api.foes();
      let king = null;
      let enemyKing = null;
      let movingNow = 0;
      let myMaterial = 0;
      let foeMaterial = 0;

      occ.fill(null);
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type === 'K') king = p;
        if (p.moving) movingNow++;
        myMaterial += api.value(p.type, p.star);
        if (!p.moving) occ[key(p.x, p.y)] = p;
      }
      for (let i = 0; i < foes.length; i++) {
        const p = foes[i];
        if (p.type === 'K') enemyKing = p;
        foeMaterial += api.value(p.type, p.star);
        if (!p.moving) occ[key(p.x, p.y)] = p;
      }
      if (!king) return [];
      let anyReady = false;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving && !p.busy && t >= p.cdEnd) { anyReady = true; break; }
      }
      if (!anyReady) return [];
      const shots = api.shots || [];

      const myPer = {};
      const myCd = {};
      const foePer = {};
      const foeCd = {};
      const myBond = api.bonds() || {};
      const foeBond = { A: false, C: false, E: false, H: false, R: false, EStar: 0 };
      let foeGuards = 0;
      let myGuards = 0;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving && palace(f.x, f.y, FOE)) {
          if (f.type === 'A') foeGuards++;
          if (f.type in foeBond) {
            foeBond[f.type] = true;
            if (f.type === 'E') foeBond.EStar = Math.max(foeBond.EStar, f.star || 1);
          }
        }
      }
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving && p.type === 'A' && palace(p.x, p.y, ME)) myGuards++;
      }
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const r = api.rate(ty);
        const b = cfg.types[ty];
        myPer[ty] = moveMs * r.spd;
        myCd[ty] = moveMs * cdRatio * r.cd;
        foePer[ty] = moveMs * b.spd;
        foeCd[ty] = moveMs * cdRatio * b.cd;
      }
      if (foeBond.H) {
        let z = foePer.R; foePer.R = foePer.H; foePer.H = z;
        z = foeCd.R; foeCd.R = foeCd.H; foeCd.H = z;
      }
      if (foeBond.E) {
        const star = Math.max(1, Math.min(3, foeBond.EStar || 1));
        foePer.E = moveMs * [0, 0.70, 0.58, 0.46][star];
      }

      function blockers(fx, fy, tx, ty) {
        const sx = tx > fx ? 1 : tx < fx ? -1 : 0;
        const sy = ty > fy ? 1 : ty < fy ? -1 : 0;
        let x = fx + sx;
        let y = fy + sy;
        let n = 0;
        while (x !== tx || y !== ty) {
          if (occ[key(x, y)]) n++;
          x += sx;
          y += sy;
        }
        return n;
      }

      /* 只算“从这个格子直接吃到目标”的时间；不攻击时返回 INF。 */
      function strike(type, side, star, fx, fy, tx, ty, per, direct) {
        const dx = tx - fx;
        const dy = ty - fy;
        const ax = Math.abs(dx);
        const ay = Math.abs(dy);
        if (!dx && !dy) return INF;
        if (type === 'R') {
          if (dx && dy) return INF;
          return blockers(fx, fy, tx, ty) ? INF : (ax + ay) * per;
        }
        if (type === 'C') {
          if (dx && dy) return INF;
          const n = blockers(fx, fy, tx, ty);
          if (n !== 1 && !(direct && n === 0)) return INF;
          return (ax + ay) * per / shotSpeed;
        }
        if (type === 'H') {
          if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return INF;
          const lx = fx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = fy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
          return occ[key(lx, ly)] ? INF : 2 * per;
        }
        if (type === 'E') {
          const n = (star || 1) + 1;
          if (ax !== ay || ax !== n) return INF;
          if ((star || 1) < 2 && (side === 'r' ? ty < 5 : ty > 4)) return INF;
          const sx = dx > 0 ? 1 : -1;
          const sy = dy > 0 ? 1 : -1;
          for (let j = 1; j < n; j++) if (occ[key(fx + sx * j, fy + sy * j)]) return INF;
          return n * per;
        }
        if (type === 'S') {
          const d = side === 'r' ? -1 : 1;
          if (dx === 0 && dy === d) return per;
          const crossed = side === 'r' ? fy <= 4 : fy >= 5;
          return crossed && dy === 0 && ax === 1 ? per : INF;
        }
        if (type === 'A') {
          return ax === 1 && ay === 1 && palace(tx, ty, side) ? per : INF;
        }
        if (type === 'K') {
          return ax + ay === 1 && palace(tx, ty, side) ? per : INF;
        }
        return INF;
      }

      function hostileHit(x, y, skipId, landTime) {
        let best = INF;
        for (let i = 0; i < foes.length; i++) {
          const f = foes[i];
          if (f.id === skipId) continue;
          let fx = f.x;
          let fy = f.y;
          let ready = Math.max(t, f.cdEnd);
          if (f.busy) ready = Math.max(ready, t + foeCd[f.type]);
          if (f.moving) {
            fx = f.moving.x;
            fy = f.moving.y;
            if (fx === x && fy === y) {
              if (landTime == null || f.moving.t1 > landTime) {
                best = Math.min(best, f.moving.t1);
              }
              continue;
            }
            ready = Math.max(t, f.moving.t1 + foeCd[f.type]);
          }
          if (f.type === 'C' && !f.ammo) continue;
          const d = strike(f.type, FOE, f.star, fx, fy, x, y, foePer[f.type], foeBond.C);
          if (d < best - ready) best = ready + d;
        }
        for (let i = 0; i < shots.length; i++) {
          const s = shots[i];
          if (s.side !== FOE || s.x !== x || s.y !== y) continue;
          if (landTime == null || s.t1 >= landTime) best = Math.min(best, s.t1);
        }
        return best;
      }

      const currentHit = {};
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving && (p.type === 'K' || (!p.busy && t >= p.cdEnd))) {
          currentHit[p.id] = hostileHit(p.x, p.y, -1, null);
        }
      }

      function travel(p, g) {
        const d = md(p.x, p.y, g.x, g.y);
        if (g.kind === 'fire' || g.kind === 'shoot') return d * myPer.C / shotSpeed;
        if (p.type === 'H') return 2 * myPer.H;
        if (p.type === 'E') return Math.abs(g.x - p.x) * myPer.E;
        return d * myPer[p.type];
      }

      function canStrikeMine(p, x, y, target) {
        if (p.type === 'C' && !p.ammo) return false;
        return strike(p.type, ME, p.star, x, y, target.x, target.y, myPer[p.type], myBond.C) < INF;
      }

      /* 临时把走后的占格写入棋盘，能发现“自己让开车线/马腿”的隐性自杀。 */
      function inspect(p, g, arr) {
        const shooting = g.kind === 'fire' || g.kind === 'shoot';
        const victim = occ[key(g.x, g.y)];
        const victimId = victim && victim.side === FOE ? victim.id : -1;
        const land = t + arr;
        let predicted = null;
        if (!shooting && (!victim || victim.side !== FOE)) {
          for (let i = 0; i < foes.length; i++) {
            const f = foes[i];
            if (!f.moving || f.moving.x !== g.x || f.moving.y !== g.y) continue;
            if (f.moving.t1 <= land && land < f.moving.t1 + foeCd[f.type] - 30) {
              if (!predicted || api.value(f.type, f.star) > api.value(predicted.type, predicted.star)) predicted = f;
            }
          }
        }
        if (shooting) return { hit: currentHit[p.id], victim, predicted, land, threatK: false, threatA: 0 };
        const ok = key(p.x, p.y);
        const gk = key(g.x, g.y);
        const oldAt = occ[gk];
        occ[ok] = null;
        occ[gk] = p;
        const skip = predicted ? predicted.id : victimId;
        const hit = hostileHit(g.x, g.y, skip, land);
        const threatK = !!(enemyKing && canStrikeMine(p, g.x, g.y, enemyKing));
        let threatA = 0;
        for (let i = 0; i < foes.length; i++) {
          const f = foes[i];
          if (!f.moving && f.type === 'A' && palace(f.x, f.y, FOE) && canStrikeMine(p, g.x, g.y, f)) threatA++;
        }
        occ[ok] = p;
        occ[gk] = oldAt;
        return { hit, victim, predicted, land, threatK, threatA };
      }

      function cover(p, x, y) {
        let n = 0;
        for (let yy = MY0; yy <= MY1; yy++) {
          for (let xx = 3; xx <= 5; xx++) {
            if (xx === x && yy === y) continue;
            if (strike(p.type, ME, p.star, x, y, xx, yy, myPer[p.type], myBond.C) < INF) n++;
          }
        }
        return n;
      }

      const frac = t / (cfg.maxMs || 600000);
      const lead = myMaterial - foeMaterial;
      const protect = frac > 0.82 && lead > 0 || frac > 0.68 && lead >= 700;
      let intruder = null;
      let intrusion = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = pdist(f.moving ? f.moving.x : f.x, f.moving ? f.moving.y : f.y, ME);
        if (d < intrusion) { intrusion = d; intruder = f; }
      }

      const guardIds = {};
      const guards = mine.filter(p => p.type === 'R' || p.type === 'H' || p.type === 'C');
      guards.sort((a, b) => pdist(a.x, a.y, ME) - pdist(b.x, b.y, ME) || a.id - b.id);
      const guardNeed = intrusion <= 1 || myGuards === 0 ? 3 : 2;
      for (let i = 0; i < guards.length && i < guardNeed; i++) guardIds[guards[i].id] = true;

      const fires = [];
      const actions = [];
      const kingUrgency = currentHit[king.id] - t;
      const kingMustMove = kingUrgency < Math.max(6500, myCd.K * 1.15);
      const trapHelpers = {};
      if (api.legal(king.id).length === 0) {
        for (let d = 0; d < 4; d++) {
          const nx = king.x + ORTHO[d][0];
          const ny = king.y + ORTHO[d][1];
          if (!palace(nx, ny, ME)) continue;
          const q = occ[key(nx, ny)];
          if (q && q.side === ME && !q.moving && !q.busy && t >= q.cdEnd) trapHelpers[q.id] = true;
        }
      }

      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || t < p.cdEnd) continue;
        /* 普通排队子等待执行；危险中的将若命令被堵住，允许换令自救。 */
        if (p.q && (p.type !== 'K' || !kingMustMove)) continue;
        const legal = api.legal(p.id);
        if (!legal.length) continue;
        const base = api.value(p.type, p.star);
        const cool = myCd[p.type];
        const curHit = currentHit[p.id];
        const curUrgency = curHit - t;
        const oldCover = guardIds[p.id] ? cover(p, p.x, p.y) : 0;

        for (let j = 0; j < legal.length; j++) {
          const g = legal[j];
          let reserved = false;
          for (let m = 0; m < mine.length; m++) {
            const q = mine[m];
            if (q.id !== p.id && q.moving && q.moving.x === g.x && q.moving.y === g.y) {
              reserved = true;
              break;
            }
          }
          /* legal() 不含友军在途落点，但引擎 pump() 会因此卡住整条命令。 */
          if (reserved) continue;
          const arr = travel(p, g);
          const info = inspect(p, g, arr);
          const margin = info.hit - info.land;
          const shooting = g.kind === 'fire' || g.kind === 'shoot';
          const victim = info.victim && info.victim.side === FOE ? info.victim : null;

          /* 相邻互换时 later 规则奖励后起步的一方。 */
          if (!shooting && p.type !== 'K' && cfg.intercept && cfg.policy !== 'earlier') {
            for (let m = 0; m < foes.length; m++) {
              const f = foes[m];
              if (!f.moving || f.moving.x !== p.x || f.moving.y !== p.y) continue;
              if (f.x !== g.x || f.y !== g.y || md(f.x, f.y, f.moving.x, f.moving.y) !== 1) continue;
              const fv = api.value(f.type, f.star);
              let cs = cfg.policy === 'both' ? fv - base : fv + 350;
              if (margin < cool) cs -= base * 0.7;
              actions.push({ id: p.id, x: g.x, y: g.y, s: cs, tag: 'clash' });
            }
          }

          if (victim) {
            const vv = api.value(victim.type, victim.star);
            const sure = shooting ? info.land < victim.cdEnd - 25 : info.land < victim.cdEnd - 25;
            const shield = victim.type === 'A' && palace(victim.x, victim.y, FOE);
            let s = vv * (sure ? 1.35 : shooting ? 0.68 : 0.42) + (sure ? 180 : 0);
            if (shield) s += 1750 + (foeGuards <= 1 ? 1500 : 0);
            if (victim.type === 'C') s += 320;
            if (victim.type === 'K') s = foeGuards ? (sure ? 38000 : 7000) : 1000000;
            if (pdist(victim.x, victim.y, ME) <= 1) s += 1400;
            if (intruder && victim.id === intruder.id) s += 650;
            if (!shooting && margin < cool + 350) {
              const risk = 1 - Math.max(0, margin) / (cool + 350);
              s -= base * risk * (p.type === 'K' ? 8 : 1.45);
            }
            if (p.type === 'K' && (margin < Math.max(9000, cool * 1.7) || !sure)) continue;
            if (!sure && !shooting && victim.type !== 'K' && !shield && vv < base && margin < cool + 500) continue;
            const rec = { id: p.id, x: g.x, y: g.y, s, tag: victim.type === 'K' ? 'win' : 'eat' };
            if (shooting) fires.push(rec); else actions.push(rec);
            continue;
          }

          if (info.predicted && p.type !== 'K') {
            const f = info.predicted;
            const fv = api.value(f.type, f.star);
            let s = fv * 1.3 + 260;
            if (f.type === 'K') s = foeGuards ? 36000 : 1000000;
            if (f.type === 'A' && palace(f.moving.x, f.moving.y, FOE)) s += 1500;
            if (margin < cool + 300) s -= base * 0.9;
            actions.push({ id: p.id, x: g.x, y: g.y, s, tag: f.type === 'K' ? 'win' : 'predict' });
            continue;
          }

          if (p.type === 'K') {
            if (!kingMustMove) continue;
            let mobility = 0;
            for (let d = 0; d < 4; d++) {
              const nx = g.x + ORTHO[d][0];
              const ny = g.y + ORTHO[d][1];
              if (!palace(nx, ny, ME) || occ[key(nx, ny)]) continue;
              if (hostileHit(nx, ny, -1, null) - t > cool + 1200) mobility++;
            }
            let defenders = 0;
            for (let q = 0; q < mine.length; q++) {
              const d = mine[q];
              if (d.id === p.id || d.moving || d.busy || t < d.cdEnd || d.type === 'K') continue;
              if (canStrikeMine(d, d.x, d.y, g)) defenders++;
            }
            let s = Math.min(Math.max(info.hit - t, 0), 50000) * 0.075 + mobility * 2700 + defenders * 1500;
            s -= md(g.x, g.y, 4, ME === 'r' ? 8 : 1) * 420;
            if (margin < cool + 400) s -= 120000;
            for (let q = 0; q < foes.length; q++) {
              const f = foes[q];
              if (f.moving && f.moving.x === p.x && f.moving.y === p.y && f.x === g.x && f.y === g.y) {
                s -= 150000;
                break;
              }
            }
            if (curHit < INF) s += 40000;
            actions.push({ id: p.id, x: g.x, y: g.y, s, tag: 'king' });
            continue;
          }

          let s = 0;
          const exposure = cool + 450;
          if (margin < exposure) s -= base * 1.55 * (1 - Math.max(0, margin) / exposure);
          else s += 22;
          const fleeWindow = Math.max(2800, Math.min(5200, myPer[p.type] + 800));
          const fleeing = curUrgency < fleeWindow;
          if (fleeing) {
            s += base * 0.8 * (1 - Math.max(0, curUrgency) / fleeWindow);
            if (info.hit > curHit) s += Math.min(info.hit - curHit, 10000) / 10000 * base * 0.35;
          }

          if (p.type === 'A') {
            if (!fleeing && curUrgency > 2200 && !trapHelpers[p.id]) continue;
            s += palace(g.x, g.y, ME) ? 150 : -30000;
            const back = ME === 'r' ? 9 : 0;
            if (g.y === back && (g.x === 3 || g.x === 5)) s += 300;
          } else if (p.type === 'E') {
            if (!fleeing && palace(p.x, p.y, ME) && !trapHelpers[p.id]) continue;
            s += palace(g.x, g.y, ME) ? 180 : 0;
            if (ME === 'r' ? g.y < 5 : g.y > 4) s -= 500;
          } else if (p.type === 'C') {
            s -= 8;
            if (!p.ammo) {
              const pads = api.pads(ME);
              let d0 = 99;
              let d1 = 99;
              for (let q = 0; q < pads.length; q++) {
                d0 = Math.min(d0, md(p.x, p.y, pads[q].x, pads[q].y));
                d1 = Math.min(d1, md(g.x, g.y, pads[q].x, pads[q].y));
              }
              s += (d0 - d1) * 105 + (d1 === 0 ? 220 : 0);
            } else {
              if (palace(g.x, g.y, ME) && !palace(p.x, p.y, ME)) s += 360;
              if (info.threatK) s += 430;
              s += info.threatA * 150;
            }
          } else {
            s -= 7;
            if (info.threatK) s += 360;
            s += info.threatA * 135;
            const d0 = pdist(p.x, p.y, FOE);
            const d1 = pdist(g.x, g.y, FOE);
            s += (d0 - d1) * (protect ? -65 : p.type === 'S' ? 36 : 22);
            if (p.type === 'S') {
              const crossed = ME === 'r' ? g.y <= 4 : g.y >= 5;
              s += crossed ? 65 : 24;
            }
            if (p.type === 'R') {
              const home = ME === 'r' ? 9 : 0;
              if (p.y === home && g.y !== home) s += 45;
            }
          }

          if (guardIds[p.id]) {
            const nc = cover(p, g.x, g.y);
            s += (nc - oldCover) * 65 + nc * 12;
            s -= pdist(g.x, g.y, ME) * 22;
            if (intrusion <= 2 && intruder) s += (md(p.x, p.y, intruder.x, intruder.y) - md(g.x, g.y, intruder.x, intruder.y)) * 85;
          } else if (intrusion <= 1 && intruder) {
            s += (md(p.x, p.y, intruder.x, intruder.y) - md(g.x, g.y, intruder.x, intruder.y)) * 60;
          }
          if (protect) s += (pdist(p.x, p.y, ME) - pdist(g.x, g.y, ME)) * 90;
          if (!fleeing && s < -20 && margin < exposure && !trapHelpers[p.id]) continue;
          /* 宫内出口被己方占满时，先让一格；下回合将才有逃生指令可下。 */
          if (trapHelpers[p.id]) s += kingMustMove ? 50000 : 4000;
          actions.push({ id: p.id, x: g.x, y: g.y, s, tag: 'move' });
        }
      }

      /* 炮击不经过 movingCount，先独立选出每门炮最值得打的一发。 */
      fires.sort((a, b) => b.s - a.s);
      const out = [];
      const used = {};
      for (let i = 0; i < fires.length; i++) {
        const a = fires[i];
        if (used[a.id] || a.s < 90) continue;
        used[a.id] = true;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
      }

      let slots = Math.max(0, (cfg.maxMov || 3) - movingNow);
      actions.sort((a, b) => b.s - a.s);

      /* 两只同星象必须同一回合起飞；只选双方都安全且能同时落地的公共空格。 */
      let merge = null;
      if (!kingMustMove && slots >= 2) {
        const es = mine.filter(p => p.type === 'E' && !p.moving && !p.busy && !p.q && t >= p.cdEnd && p.star < 3 && !used[p.id]);
        for (let i = 0; i < es.length; i++) {
          const la = api.legal(es[i].id);
          for (let j = i + 1; j < es.length; j++) {
            if (es[i].star !== es[j].star) continue;
            const lb = api.legal(es[j].id);
            for (let a = 0; a < la.length; a++) {
              if (la[a].kind !== 'move' || occ[key(la[a].x, la[a].y)]) continue;
              for (let b = 0; b < lb.length; b++) {
                if (lb[b].kind !== 'move' || la[a].x !== lb[b].x || la[a].y !== lb[b].y) continue;
                const aa = travel(es[i], la[a]);
                const ab = travel(es[j], lb[b]);
                if (Math.abs(aa - ab) > 550) continue;
                const land = t + Math.max(aa, ab);
                const hit = hostileHit(la[a].x, la[a].y, -1, land);
                if (hit - land < myCd.E * 2 + 500) continue;
                const home = palace(la[a].x, la[a].y, ME);
                const score = home ? 1000 : 180;
                if (!merge || score > merge.s) merge = { a: es[i], b: es[j], g: la[a], s: score };
              }
            }
          }
        }
      }
      const bestOrdinary = actions.length && !['king', 'win'].includes(actions[0].tag) ? actions[0].s : -INF;
      if (merge && merge.s > bestOrdinary) {
        used[merge.a.id] = used[merge.b.id] = true;
        out.push({ id: merge.a.id, x: merge.g.x, y: merge.g.y, append: false });
        out.push({ id: merge.b.id, x: merge.g.x, y: merge.g.y, append: false });
        slots -= 2;
      }

      /* 将的动作优先于普通高分吃子；其他动作再按收益填充剩余名额。 */
      if (kingMustMove && slots > 0 && !used[king.id]) {
        let bk = null;
        for (let i = 0; i < actions.length; i++) {
          const a = actions[i];
          if (a.id !== king.id || a.tag === 'win') continue;
          if (!bk || a.s > bk.s) bk = a;
        }
        if (bk) {
          used[bk.id] = true;
          out.push({ id: bk.id, x: bk.x, y: bk.y, append: false });
          slots--;
        }
      }
      if (kingUrgency < 10000 && slots > 1) slots--;
      for (let i = 0; i < actions.length && slots > 0; i++) {
        const a = actions[i];
        if (used[a.id] || a.tag === 'king') continue;
        if (a.tag === 'move' && a.s < 14) continue;
        if (a.tag !== 'win' && a.s <= 0) continue;
        used[a.id] = true;
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
        slots--;
      }
      return out.slice(0, 64);
    }
  };
};
