/* ============================================================================
   即时象棋 bot —— 「落点裁决」
   ----------------------------------------------------------------------------
   核心判断只有一句：
     一个棋子从落地那一刻起，到它冷却结束为止，是它唯一的死期。
   所以每一步都要回答两件事：
     1) 我到那儿以后，谁能在我的冷却窗口里摸到我？(threat map)
     2) 我到那儿的时候，对方是不是正好在它的冷却窗口里？(kill window)
   全部时间都用 api.cfg / api.rate 现算，不写死任何常数：
   每格用时 3250~7250ms、冷却比例 0.58~1.02、并发 2~5 都会变。
   ========================================================================== */

module.exports = function dsBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';

  return {
    interval: 200,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MOVE = cfg.moveMs;
      const CDR = cfg.cdRatio;
      const SHOT = cfg.shotSpeed || 2.5;
      const MAXMOV = cfg.maxMov || 3;

      const mine = api.mine();
      const foes = api.foes();
      const all = api.pieces;

      /* 静态占位表（移动中的子不占格） */
      const occ = new Map();
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        if (!p.moving) occ.set(p.x + ',' + p.y, p);
      }

      /* ---- 我方实际倍率（羁绊已算进去），敌方只能用基础表估 ---- */
      const rateMine = {};
      const rateFoe = {};
      const TL = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
      for (let i = 0; i < TL.length; i++) {
        const ty = TL[i];
        const r = api.rate(ty);
        rateMine[ty] = { spd: MOVE * r.spd, cd: MOVE * CDR * r.cd };
        const b = (cfg.types && cfg.types[ty]) || { spd: 1, cd: 1 };
        rateFoe[ty] = { spd: MOVE * b.spd, cd: MOVE * CDR * b.cd };
      }
      const vm = p => api.value(p.type, p.star);
      const vf = p => api.value(p.type, p.star);

      const foeKing = foes.find(p => p.type === 'K') || null;
      const myKing = mine.find(p => p.type === 'K') || null;
      const foeGuards = foes.filter(p => p.type === 'A').length;
      const myGuards = mine.filter(p => p.type === 'A').length;

      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].type !== 'K') myMat += vm(mine[i]);
      for (let i = 0; i < foes.length; i++) if (foes[i].type !== 'K') foeMat += vf(foes[i]);
      const frac = t / (cfg.maxMs || 600000);
      const lead = myMat - foeMat;
      /* 收工模式：领先且进入末段，不再主动压上换子 */
      const turtle = lead > 250 && frac > 0.70;

      /* ======================================================================
         一、敌方威胁图：每个格子「敌人最早能在什么时刻吃掉站在这里的子」
         两个来源：① 现在就够得着（legal 里的 cap / fire / shoot）
                   ② 走过来，或先落地再走过来
         ====================================================================== */
      const NE = 90;
      const thA = new Float64Array(NE);
      const thB = new Float64Array(NE);
      const thOw = new Int32Array(NE);
      for (let i = 0; i < NE; i++) { thA[i] = 1e9; thB[i] = 1e9; thOw[i] = -1; }

      const addT = (gx, gy, eta, id) => {
        if (gx < 0 || gx > 8 || gy < 0 || gy > 9) return;
        const k = gy * 9 + gx;
        if (eta < thA[k]) { thB[k] = thA[k]; thA[k] = eta; thOw[k] = id; }
        else if (eta < thB[k]) thB[k] = eta;
      };

      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const rt = rateFoe[f.type];
        const px = f.moving ? f.moving.x : f.x;
        const py = f.moving ? f.moving.y : f.y;
        let ready;
        if (f.moving) {
          ready = f.moving.t1 + rt.cd;
          addT(f.moving.x, f.moving.y, f.moving.t1, f.id);   // 落地即吃站在那儿的人
        } else {
          ready = Math.max(t, f.cdEnd);
        }

        /* ① 现在就够得着的格子 */
        if (!f.moving) {
          const lg = api.legal(f.id);
          for (let j = 0; j < lg.length; j++) {
            const g = lg[j];
            if (g.kind === 'cap') addT(g.x, g.y, ready, f.id);
            else if (g.kind === 'fire' || g.kind === 'shoot') {
              if (!f.ammo) continue;
              const d = Math.abs(g.x - px) + Math.abs(g.y - py);
              addT(g.x, g.y, ready + d * rt.spd / SHOT, f.id);
            }
          }
        }

        /* ② 从当前位置走过来的时间（粗估：不建模蹩马腿与炮架，宁可保守） */
        for (let gy = (SIDE === 'r' ? 3 : 0); gy < (SIDE === 'r' ? 10 : 7); gy++) {
          for (let gx = 0; gx < 9; gx++) {
            const dx = Math.abs(gx - px), dy = Math.abs(gy - py);
            if (dx === 0 && dy === 0) continue;
            let cost;
            if (f.type === 'H') {
              const jump = (dx === 1 && dy === 2) || (dx === 2 && dy === 1);
              cost = jump ? 2 * rt.spd : (2 + dx + dy) * rt.spd;
            } else if (f.type === 'E') {
              cost = Math.max(2, Math.min(4, Math.max(dx, dy))) * rt.spd;
            } else {
              cost = (dx + dy) * rt.spd;
            }
            addT(gx, gy, ready + cost, f.id);
          }
        }
      }

      /* 飞行中的炮弹 */
      const shots = api.shots || [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        if (sh.side === SIDE) continue;
        addT(sh.x, sh.y, sh.t1, -999);
      }

      const thAt = (x, y) => thA[y * 9 + x];
      const thOf = p => (p.moving ? thA[p.moving.y * 9 + p.moving.x] : thA[p.y * 9 + p.x]);

      /* ======================================================================
         二、候选动作打分
         ====================================================================== */
      const acts = [];
      const busyCnt = mine.filter(p => p.moving).length;
      const kingDanger = myKing ? thOf(myKing) : 1e9;
      const kingAlarm = myKing && kingDanger <= t + (myGuards > 0 ? 1800 : 3200);

      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || p.q > 0) continue;
        if (t < p.cdEnd) continue;

        const rp = rateMine[p.type];
        const lg = api.legal(p.id);
        if (!lg.length) continue;

        const myv = vm(p);
        const curTh = thAt(p.x, p.y);
        const curVuln = t + rp.cd;
        const fleeing = curTh <= curVuln;

        for (let j = 0; j < lg.length; j++) {
          const g = lg[j];
          if ((g.kind === 'fire' || g.kind === 'shoot') && !p.ammo) continue;

          const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
          const md = dx + dy;
          if (md === 0) continue;

          let legs;
          if (p.type === 'R' || p.type === 'C') legs = md;
          else if (p.type === 'H') legs = 2;
          else if (p.type === 'E') legs = Math.max(dx, dy);
          else legs = 1;

          const isShot = (g.kind === 'fire' || g.kind === 'shoot');
          const arrive = t + (isShot ? 0 : legs * rp.spd);
          /* 炮开火后要等弹道飞完才进冷却：这段时间它站着挨打 */
          const impact = isShot ? t + md * rp.spd / SHOT : arrive;
          const vulnEnd = impact + rp.cd;

          let s = 0;
          let victim = null;

          if (g.kind === 'cap') {
            victim = occ.get(g.x + ',' + g.y) || null;
            if (!victim) continue;
            const v = vf(victim);
            const cdLeft = victim.cdEnd - arrive;
            let mul;
            if (cdLeft > 500) mul = 1.30;            // 它在冷却里，必吃
            else if (cdLeft > 0) mul = 1.12;
            else if (cdLeft > -1200) mul = 0.85;     // 差一点，可能跑
            else mul = 0.55;
            s += v * mul * 1.2;
            /* 剥掉最后一个士 = 对方的将只剩一条命 */
            if (victim.type === 'A' && foeGuards <= 1) s += 260;
            if (victim.type === 'C' && victim.ammo) s += 60;
            if (victim.type === 'K') s += (foeGuards > 0 ? 420 : 90000);
          } else if (isShot) {
            victim = occ.get(g.x + ',' + g.y) || null;
            if (!victim) continue;
            const v = vf(victim);
            const sure = victim.cdEnd > impact + 250;   // 它动不了，这一炮必中
            s += v * (sure ? 1.25 : 0.42);
            s -= 110;                                    // 一发弹药的代价
            if (victim.type === 'K') s += (foeGuards > 0 ? 380 : 60000);
            else if (sure && v >= 400) s += 90;
          } else {
            /* 纯移动：朝对方的将压上；兵往前顶；炮没弹回炮位 */
            if (foeKing) {
              const d0 = Math.abs(p.x - foeKing.x) + Math.abs(p.y - foeKing.y);
              const d1 = Math.abs(g.x - foeKing.x) + Math.abs(g.y - foeKing.y);
              s += (d0 - d1) * (turtle ? 0.9 : 3.4);
            }
            s += (4 - Math.abs(g.x - 4)) * 0.5;
            if (p.type === 'S') {
              const crossed = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
              s += crossed ? 9 : 5;
            }
            if (p.type === 'A') s += 2;
            if (p.type === 'E') {
              const inPal = g.x >= 3 && g.x <= 5 && (SIDE === 'r' ? g.y >= 7 : g.y <= 2);
              s += inPal ? 10 : (!crossedLine(SIDE, g.y) ? 4 : -6);
            }
            if (p.type === 'C') {
              if (!p.ammo) {
                const pads = api.pads(SIDE);
                const dNow = minPad(pads, p.x, p.y), dNew = minPad(pads, g.x, g.y);
                s += (dNow - dNew) * 85;
                if (dNew === 0) s += 55;
              }
              if (p.ammo) s += (4 - Math.abs(g.x - 4)) * 4;
            }
            if (turtle) {
              const homeY = SIDE === 'r' ? 8 : 1;
              const c0 = Math.abs(p.y - homeY), c1 = Math.abs(g.y - homeY);
              s += (c0 - c1) * 2.2;
            }
          }

          /* ---- 落点安全：我的冷却窗口里，谁能摸到我 ---- */
          let eta = thA[g.y * 9 + g.x];
          if (victim && thOw[g.y * 9 + g.x] === victim.id) eta = thB[g.y * 9 + g.x];
          if (eta <= vulnEnd) {
            const slack = Math.min(1, Math.max(0, (vulnEnd - eta) / 2600));
            const w = p.type === 'K' ? 42000 : myv * 0.95;
            s -= w * (0.45 + 0.55 * slack);
            if (eta <= arrive) s -= p.type === 'K' ? 60000 : myv * 0.7;
          } else if (eta <= vulnEnd + 2500) {
            s -= (p.type === 'K' ? 6000 : myv * 0.28);
          }

          /* ---- 我正在挨打：逃出来就该奖励 ---- */
          if (fleeing && !isShot) {
            if (eta > vulnEnd + 1500) s += myv * 0.55;
            else s += myv * 0.10;
          }

          /* ---- 抢占对方落点：它落地后就在冷却里 ---- */
          for (let k = 0; k < foes.length; k++) {
            const f = foes[k];
            if (!f.moving) continue;
            if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
            const fcd = rateFoe[f.type].cd;
            if (arrive < f.moving.t1) {
              s -= myv * 0.9;                       // 我先到 = 它落在我头上
            } else if (arrive <= f.moving.t1 + fcd + 800) {
              s += vf(f) * (f.type === 'K' ? 6 : 1.15);
            }
            break;
          }

          /* ---- 将的保命指令优先 ---- */
          if (p.type === 'K' && kingAlarm) {
            const e2 = thA[g.y * 9 + g.x];
            if (e2 > vulnEnd + 1500) s += 30000;
          }

          /* 细微抖动，打散同分（确定性，可复现） */
          s += api.rnd() * 0.6;

          acts.push({ id: p.id, x: g.x, y: g.y, s: s, head: p.type === 'K' && kingAlarm });
        }
      }

      /* ======================================================================
         三、挑指令：将的保命排最前，其余按分取；每个子最多一条
         ====================================================================== */
      const freeSlots = Math.max(1, MAXMOV - busyCnt);
      acts.sort((a, b) => (b.head ? 1 : 0) - (a.head ? 1 : 0) || b.s - a.s);

      const out = [];
      const used = new Set();
      const limit = Math.min(freeSlots + 1, 6);
      for (let i = 0; i < acts.length && out.length < limit; i++) {
        const a = acts[i];
        if (used.has(a.id)) continue;
        used.add(a.id);
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
      }
      return out;
    }
  };
};

function minPad(pads, x, y) {
  let best = 99;
  for (let i = 0; i < pads.length; i++) {
    const d = Math.abs(pads[i].x - x) + Math.abs(pads[i].y - y);
    if (d < best) best = d;
  }
  return best;
}

function crossedLine(side, y) {
  return side === 'r' ? y <= 4 : y >= 5;
}
