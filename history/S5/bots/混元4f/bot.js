/* 原始 HY4 基模副本，仅用于本地 A/B 对照（自测产物，不参与提交） */
module.exports = function hy4(ctx) {
  'use strict';

  const SIDE = (ctx && ctx.side === 'b') ? 'b' : 'r';
  const FOE  = SIDE === 'r' ? 'b' : 'r';
  const MP0 = SIDE === 'r' ? 7 : 0, MP1 = SIDE === 'r' ? 9 : 2;
  const FP0 = FOE  === 'r' ? 7 : 0, FP1 = FOE  === 'r' ? 9 : 2;
  const FW  = SIDE === 'r' ? -1 : 1;
  const FFW = FOE  === 'r' ? -1 : 1;
  const INF = 1e9;
  const TY  = ['R', 'H', 'C', 'E', 'A', 'K', 'S'];
  const TI  = { R: 0, H: 1, C: 2, E: 3, A: 4, K: 5, S: 6 };
  const D4  = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  const J8  = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const G4  = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const ESPD = [0.70, 0.70, 0.58, 0.46];
  const EHOME = SIDE === 'r' ? [[2, 9], [6, 9]] : [[2, 0], [6, 0]];

  let lastActT = 0, prevMoveSig = '';
  const lastDest = Object.create(null);

  const ix = (x, y) => y * 9 + x;
  const inB = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
  const myPal = (x, y) => x >= 3 && x <= 5 && y >= MP0 && y <= MP1;
  const foPal = (x, y) => x >= 3 && x <= 5 && y >= FP0 && y <= FP1;
  function palDist(x, y, y0, y1) {
    const dx = x < 3 ? 3 - x : (x > 5 ? x - 5 : 0);
    const dy = y < y0 ? y0 - y : (y > y1 ? y - y1 : 0);
    return dx + dy;
  }
  const myPalD = (x, y) => palDist(x, y, MP0, MP1);
  const foPalD = (x, y) => palDist(x, y, FP0, FP1);
  const isEHome = (x, y) =>
    (x === EHOME[0][0] && y === EHOME[0][1]) || (x === EHOME[1][0] && y === EHOME[1][1]);

  const FPSQ = [];
  for (let yy = FP0; yy <= FP1; yy++) for (let xx = 3; xx <= 5; xx++) FPSQ.push([xx, yy]);

  const _eta = new Float64Array(90);
  const _occ = new Array(90);
  const _cov = new Int16Array(90 * 7);
  const _pad = new Uint8Array(90);

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM   = cfg.moveMs;
      const CDR  = cfg.cdRatio;
      const MAX  = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;
      const RLD  = cfg.reloadMs || 3000;
      const U    = MM / 5000;

      let msig = '', flights = 0;
      for (let i = 0; i < api.pieces.length; i++) {
        const q = api.pieces[i];
        if (q.moving) {
          msig += q.id + ':' + q.moving.x + ',' + q.moving.y + ',' + q.moving.t1 + '|';
          flights++;
        }
      }
      for (let i = 0; i < (api.shots || []).length; i++) {
        const s = api.shots[i];
        msig += 's' + s.side + ':' + s.x + ',' + s.y + ',' + s.t1 + '|';
        flights++;
      }
      if (msig !== prevMoveSig) { lastActT = t; prevMoveSig = msig; }
      const quiet = flights === 0 && (t - lastActT) >= 12000;

      const all  = api.pieces;
      const mine = api.mine();
      const foes = api.foes();
      let myK = null, foeK = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myK = mine[i];
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeK = foeK || foes[i];
      if (!myK) return [];

      const mPer = {}, mCd = {};
      for (let i = 0; i < TY.length; i++) {
        const r = api.rate(TY[i]);
        mPer[TY[i]] = MM * r.spd;
        mCd[TY[i]]  = MM * CDR * r.cd;
      }
      const fb = { A: 0, E: 0, R: 0, H: 0, C: 0, EStar: 0 };
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || !foPal(f.x, f.y)) continue;
        if (f.type in fb) {
          fb[f.type] = 1;
          if (f.type === 'E' && f.star > fb.EStar) fb.EStar = f.star;
        }
      }
      const fPer = {}, fCd = {};
      for (let i = 0; i < TY.length; i++) {
        const b = cfg.types[TY[i]];
        fPer[TY[i]] = MM * b.spd;
        fCd[TY[i]]  = MM * CDR * b.cd;
      }
      if (fb.H) {
        let a = fPer.R; fPer.R = fPer.H; fPer.H = a;
        a = fCd.R;  fCd.R  = fCd.H;  fCd.H  = a;
      }
      if (fb.E) fPer.E = MM * ESPD[Math.max(1, Math.min(3, fb.EStar || 1))];

      _occ.fill(null);
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        if (!p.moving) _occ[ix(p.x, p.y)] = p;
      }
      const pads = api.pads(FOE);
      _pad.fill(0);
      for (let i = 0; i < pads.length; i++) _pad[ix(pads[i].x, pads[i].y)] = 1;
      const myPads = api.pads(SIDE);
      const myPadSet = {};
      for (let i = 0; i < myPads.length; i++) myPadSet[ix(myPads[i].x, myPads[i].y)] = 1;

      function lineBlock(fx, fy, tx, ty) {
        const dx = tx > fx ? 1 : (tx < fx ? -1 : 0);
        const dy = ty > fy ? 1 : (ty < fy ? -1 : 0);
        let x = fx + dx, y = fy + dy, n = 0, g = 0;
        while ((x !== tx || y !== ty) && g++ < 12) {
          if (!inB(x, y)) break;
          if (_occ[ix(x, y)]) n++;
          x += dx; y += dy;
        }
        return n;
      }
      function canHit(ty, gx, gy, tx, ty2) {
        const dx = tx - gx, dy = ty2 - gy;
        if (!dx && !dy) return false;
        const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
        if (ty === 'R') return (!dx || !dy) && lineBlock(gx, gy, tx, ty2) === 0;
        if (ty === 'C') return (!dx || !dy) && lineBlock(gx, gy, tx, ty2) === (fb.C ? 0 : 1);
        if (ty === 'H') {
          if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
          const lx = gx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
          return inB(lx, ly) && !_occ[ix(lx, ly)];
        }
        if (ty === 'S') {
          if (dx === 0 && dy === FW) return true;
          const cross = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return cross && dy === 0 && ax === 1;
        }
        return false;
      }
      function hitsFrom(ty, gx, gy) {
        const hk = ix(gx, gy) * 7 + TI[ty];
        const c = _cov[hk];
        if (c >= 0) return c;
        let n = 0;
        for (let q = 0; q < FPSQ.length; q++) {
          if (canHit(ty, gx, gy, FPSQ[q][0], FPSQ[q][1])) n++;
        }
        _cov[hk] = n;
        return n;
      }
      _cov.fill(-1);

      _eta.fill(INF);
      function mark(x, y, e) {
        if (!inB(x, y)) return;
        const k = ix(x, y);
        if (e < _eta[k]) _eta[k] = e;
      }
      function spread(f, fx, fy, base) {
        const ty = f.type, per = fPer[ty], st = f.star || 1;
        if (ty === 'R') {
          for (let d = 0; d < 4; d++) {
            let x = fx + D4[d][0], y = fy + D4[d][1], n = 0;
            while (inB(x, y) && n < 10) {
              n++; mark(x, y, base + n * per);
              if (_occ[ix(x, y)]) break;
              x += D4[d][0]; y += D4[d][1];
            }
          }
        } else if (ty === 'C') {
          const need = fb.C ? 0 : 1;
          const rw = f.ammo ? 0 : RLD * (_pad[ix(fx, fy)] ? 0.34 : 0.6);
          for (let d = 0; d < 4; d++) {
            let x = fx + D4[d][0], y = fy + D4[d][1], n = 0, cnt = 0;
            while (inB(x, y) && n < 10) {
              n++;
              if (cnt === need) mark(x, y, base + rw + n * per / SHOT);
              if (_occ[ix(x, y)]) { cnt++; if (cnt > need) break; }
              x += D4[d][0]; y += D4[d][1];
            }
          }
        } else if (ty === 'H') {
          for (let j = 0; j < 8; j++) {
            const nx = fx + J8[j][0], ny = fy + J8[j][1];
            if (!inB(nx, ny)) continue;
            const ax = Math.abs(J8[j][0]), ay = Math.abs(J8[j][1]);
            const lx = fx + (ax === 2 ? (J8[j][0] > 0 ? 1 : -1) : 0);
            const ly = fy + (ay === 2 ? (J8[j][1] > 0 ? 1 : -1) : 0);
            if (!inB(lx, ly) || _occ[ix(lx, ly)]) continue;
            mark(nx, ny, base + 2 * per);
          }
        } else if (ty === 'E') {
          const n = st + 1;
          for (let j = 0; j < 4; j++) {
            const nx = fx + G4[j][0] * n, ny = fy + G4[j][1] * n;
            if (!inB(nx, ny)) continue;
            const cross = FOE === 'r' ? ny <= 4 : ny >= 5;
            if (st < 2 && cross) continue;
            let ok = true;
            for (let q = 1; q < n; q++) {
              const mx = fx + G4[j][0] * q, my = fy + G4[j][1] * q;
              if (!inB(mx, my) || _occ[ix(mx, my)]) { ok = false; break; }
            }
            if (ok) mark(nx, ny, base + n * per);
          }
        } else if (ty === 'S') {
          const d = f.turned ? -FFW : FFW;
          mark(fx, fy + d, base + per);
          const cross = FOE === 'r' ? fy <= 4 : fy >= 5;
          if (cross) { mark(fx - 1, fy, base + per); mark(fx + 1, fy, base + per); }
        } else if (ty === 'A') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + G4[j][0], ny = fy + G4[j][1];
            if (foPal(nx, ny)) mark(nx, ny, base + per);
          }
        } else if (ty === 'K') {
          for (let j = 0; j < 4; j++) {
            const nx = fx + D4[j][0], ny = fy + D4[j][1];
            if (foPal(nx, ny)) mark(nx, ny, base + per);
          }
        }
      }

      const movingFoes = [];
      let foeShotLeft = 0;
      for (let i = 0; i < (api.shots || []).length; i++) {
        const sh = api.shots[i];
        if (sh.side !== FOE) continue;
        const e = Math.max(0, sh.t1 - t);
        if (!foeShotLeft || e < foeShotLeft) foeShotLeft = e;
        mark(sh.x, sh.y, e);
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving) {
          movingFoes.push(f);
          const land = Math.max(0, f.moving.t1 - t);
          mark(f.moving.x, f.moving.y, land);
          spread(f, f.moving.x, f.moving.y, land + fCd[f.type]);
        } else {
          let base = Math.max(0, f.cdEnd - t);
          if (f.busy) base = Math.max(base, foeShotLeft);
          spread(f, f.x, f.y, base);
        }
      }

      let myMat = 0, foeMat = 0, myGuardN = 0, foeGuardN = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.type !== 'S' && p.type !== 'K') myMat += api.value(p.type, p.star);
        if (p.type === 'A' && !p.moving && myPal(p.x, p.y)) myGuardN++;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'S' && f.type !== 'K') foeMat += api.value(f.type, f.star);
        if (f.type === 'A' && !f.moving && foPal(f.x, f.y)) foeGuardN++;
      }
      const lead = myMat - foeMat;
      const frac = t / (cfg.maxMs || 600000);
      const protect = lead > 600 && frac > 0.68;

      let intruder = null, intrD = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        const d = myPalD(f.x, f.y);
        if (d < intrD) { intrD = d; intruder = f; }
      }

      const screen = new Uint8Array(90);
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type !== 'C' || !f.ammo || f.moving) continue;
        if (f.y !== myK.y && f.x !== myK.x) continue;
        if (lineBlock(f.x, f.y, myK.x, myK.y) > 1) continue;
        const dx = f.x === myK.x ? 0 : (myK.x > f.x ? 1 : -1);
        const dy = f.y === myK.y ? 0 : (myK.y > f.y ? 1 : -1);
        let x = f.x + dx, y = f.y + dy, g = 0;
        while ((x !== myK.x || y !== myK.y) && g++ < 10) {
          if (inB(x, y)) screen[ix(x, y)] = 1;
          x += dx; y += dy;
        }
      }

      const myBonds = api.bonds() || {};
      const idle = [];
      let used = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving) {
          const free = p.type === 'R' && myBonds.R && myPal(p.x, p.y);
          if (!free) used += (p.type === 'S' ? 0.5 : 1);
        } else if (!p.busy && !p.q && t >= p.cdEnd) {
          idle.push(p);
        }
      }
      const slotCost = p => {
        if (p.type === 'R' && myBonds.R && myPal(p.x, p.y)) return 0;
        return p.type === 'S' ? 0.5 : 1;
      };
      const rawFree = Math.max(0, MAX - used);
      let budget = rawFree;

      const kSq = ix(myK.x, myK.y);
      const kReact = mCd.K * 1.15 + mPer.K * 1.6;
      const kingIdle = !myK.moving && !myK.busy && !myK.q && t >= myK.cdEnd;
      const kThreat = !myK.moving && _eta[kSq] < kReact;
      if (kThreat && !kingIdle) budget = Math.max(0, budget - 1);

      function arrTime(p, g) {
        const ty = p.type;
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (ty === 'C' && (g.kind === 'fire' || g.kind === 'shoot')) return (dx + dy) * mPer.C / SHOT;
        if (ty === 'R' || ty === 'C') return (dx + dy) * mPer[ty];
        if (ty === 'H') return 2 * mPer.H;
        if (ty === 'E') return (p.star + 1) * mPer.E;
        return mPer[ty];
      }
      function freeAt(p) {
        if (p.moving) return p.moving.t1 + fCd[p.type];
        return p.cdEnd > t ? p.cdEnd : t;
      }

      const clash = {};
      for (let i = 0; i < movingFoes.length; i++) {
        const f = movingFoes[i];
        const tx = f.moving.x, ty = f.moving.y;
        const v = _occ[ix(tx, ty)];
        if (!v || v.side !== SIDE || v.type === 'K') continue;
        if (Math.abs(tx - f.x) + Math.abs(ty - f.y) !== 1) continue;
        clash[ix(tx, ty)] = { x: f.x, y: f.y, foe: f };
      }

      const acts = [];
      const add = (p, g, s, tag) => acts.push({
        id: p.id, x: g.x, y: g.y, s: s, tag: tag,
        cost: (g.kind === 'fire' || g.kind === 'shoot') ? 0 : slotCost(p),
        shot: (g.kind === 'fire' || g.kind === 'shoot'),
        p: p, prio: 0
      });

      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        const ty = p.type;
        const base = api.value(ty, p.star);
        const cool = mCd[ty];
        const curK = ix(p.x, p.y);
        const curE = _eta[curK];
        const isK = ty === 'K';
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const gk = ix(g.x, g.y);
          const isShot = (g.kind === 'fire' || g.kind === 'shoot');
          if (isShot && !p.ammo) continue;
          const arr = arrTime(p, g);
          const land = t + arr;
          const riskK = isShot ? curK : gk;
          const margin = _eta[riskK] - arr;
          const expo = cool + 500 * U;

          const sw = clash[curK];
          if (sw && sw.x === g.x && sw.y === g.y && ty !== 'A' && ty !== 'H') {
            const fv = api.value(sw.foe.type, sw.foe.star);
            let cs = (sw.foe.type === 'S' ? 120 : fv) * 0.95 + 340 * U;
            if (margin < expo) cs -= base * 0.9;
            if (fv >= 300) cs += fv * 0.35;
            add(p, g, cs, 'clash');
            continue;
          }

          const victim = (g.kind === 'cap' || isShot || g.kind === 'shoot') ? _occ[gk] : null;
          if (victim && victim.side === FOE) {
            const vv = api.value(victim.type, victim.star);
            const sure = land < freeAt(victim) - 40 * U;
            if (isK && (margin < cool + 1500 * U || !sure)) continue;
            const shield = victim.type === 'A' && !victim.moving && foPal(victim.x, victim.y);
            let ev = victim.type === 'S' ? 110 : vv;
            if (shield) ev += 1500;
            if (victim.type === 'C') ev += 320;
            let sc = ev * (sure ? 1 : 0.28) + (sure ? 240 * U : 0);
            if (victim.type === 'K') sc = foeGuardN ? 46000 : 260000;
            if (!sure && victim.type !== 'K') sc *= 0.85;
            if (!sure && victim.type !== 'K' && !shield &&
                (ev < base * 0.8 || (g.kind === 'cap' && margin < expo))) continue;
            if (!sure && victim.type === 'K') sc = 2600;
            if (shield) sc += 700 + (foeGuardN <= 1 ? 1200 : 0);
            if (myPalD(victim.x, victim.y) <= 2) sc += 1100;
            if (intruder && victim.id === intruder.id) sc += 800;
            if (margin < expo) {
              const rk = 1 - Math.max(0, margin) / expo;
              sc -= base * rk * 1.2;
            }
            if (isShot && victim.type === 'S') sc = -1;
            add(p, g, sc, 'eat');
            continue;
          }

          let predict = null;
          for (let q = 0; q < movingFoes.length; q++) {
            const f = movingFoes[q];
            if (f.moving.x !== g.x || f.moving.y !== g.y) continue;
            const win = f.moving.t1 + fCd[f.type];
            if (land > f.moving.t1 + 40 * U && land < win - 40 * U) {
              const fv = api.value(f.type, f.star);
              if (!predict || fv > predict.v) predict = { v: fv, f: f };
            }
          }
          if (predict && !isK && !isShot) {
            let sc = (predict.f.type === 'S' ? 110 : predict.v) * 1.05 + 280 * U;
            if (predict.f.type === 'K') sc = foeGuardN ? 32000 : 200000;
            if (margin < expo) sc -= base * 0.7;
            add(p, g, sc, 'predict');
            continue;
          }

          if (isK) {
            if (curE > kReact) continue;
            let ks = Math.min(Math.max(margin, 0), 45000 * U) * 0.6;
            if (margin < cool + 900 * U) ks -= 26000;
            for (let q = 0; q < movingFoes.length; q++) {
              const f = movingFoes[q];
              if (f.moving.x === g.x && f.moving.y === g.y) { ks -= 30000; break; }
            }
            const shots = api.shots || [];
            for (let q = 0; q < shots.length; q++) {
              if (shots[q].side === FOE && shots[q].x === g.x && shots[q].y === g.y) { ks -= 30000; break; }
            }
            let mob = 0;
            for (let q = 0; q < 4; q++) {
              const nx = g.x + D4[q][0], ny = g.y + D4[q][1];
              if (!myPal(nx, ny) || _occ[ix(nx, ny)]) continue;
              if (_eta[ix(nx, ny)] < cool) continue;
              mob++;
            }
            ks += mob * 2600;
            ks -= (Math.abs(g.x - 4) + Math.abs(g.y - (SIDE === 'r' ? 8 : 1))) * 800;
            let cov = 0;
            for (let q = 0; q < mine.length; q++) {
              const d2 = mine[q];
              if (d2.id === p.id || d2.moving || d2.busy || t < d2.cdEnd || d2.type === 'K') continue;
              if (canHit(d2.type, d2.x, d2.y, g.x, g.y)) cov++;
            }
            ks += cov * 5000;
            if (myGuardN > 0) ks += 300;
            if (curE < cool + 1500 * U) ks += 60000;
            add(p, g, ks, 'king');
            continue;
          }

          if (ty === 'A') {
            const baseY = SIDE === 'r' ? 9 : 0;
            const corner = g.y === baseY && (g.x === 3 || g.x === 5);
            const curCorner = p.y === baseY && (p.x === 3 || p.x === 5);
            if (curE > 2600 * U && !(!curCorner && frac < 0.12)) continue;
            const stay = myPal(g.x, g.y);
            let as = stay ? (corner ? 600 : -400) : -30000;
            if (curE < 2600 * U) as += 2600;
            if (margin < expo) as -= 1500;
            add(p, g, as, 'type');
            continue;
          }

          if (ty === 'E') {
            let es = -8 * U;
            if (myPal(g.x, g.y)) es += 130;
            if (isEHome(g.x, g.y)) es -= 360;
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            if (cross) es -= 520;
            if (margin < expo) es -= base * 0.8;
            if (curE < 2600 * U) es += 900;
            if (isEHome(p.x, p.y)) es += 520 + Math.min(Math.max(margin, 0), 40000 * U) * 0.015;
            add(p, g, es, 'type');
            continue;
          }

          if (ty === 'C') {
            let cs = -6 * U;
            if (!p.ammo) {
              let dNow = 99, dNew = 99;
              for (let q = 0; q < myPads.length; q++) {
                dNow = Math.min(dNow, Math.abs(p.x - myPads[q].x) + Math.abs(p.y - myPads[q].y));
                dNew = Math.min(dNew, Math.abs(g.x - myPads[q].x) + Math.abs(g.y - myPads[q].y));
              }
              cs += (dNow - dNew) * 95;
              if (dNew === 0) cs += 280;
            }
            cs += Math.min(hitsFrom('C', g.x, g.y), 2) * 85;
            if (margin < expo) cs -= base * 0.7;
            add(p, g, cs, 'type');
            continue;
          }

          let ps = -6 * U;
          if (margin < expo) ps -= base * (1 - Math.max(0, margin) / expo) * 1.7;
          else ps += 26 * U;
          const fleeing = curE < 4200 * U;
          if (fleeing) ps += base * 0.5 * (1 - curE / (4200 * U));
          if (!fleeing && ps < -20 * U && margin < expo) continue;
          ps += Math.min(hitsFrom(ty, g.x, g.y), 3) * (ty === 'R' ? 78 : 62);
          if (foeK && canHit(ty, g.x, g.y, foeK.x, foeK.y)) ps += 300;
          if (protect) ps += 30 + (myPalD(p.x, p.y) - myPalD(g.x, g.y)) * 120;
          else ps += (foPalD(p.x, p.y) - foPalD(g.x, g.y)) * 22;
          if (screen[gk]) ps += 140;
          if (ty === 'S') {
            const cross = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
            ps += cross ? 60 : 26;
            if (p.turned) {
              if (g.y === p.y) ps += 70;
              else ps += 20;
            } else if (g.y === p.y + FW) ps += 24;
            if (g.kind === 'cap') ps += 40;
          }
          if (ty === 'R') {
            const homeY = SIDE === 'r' ? 9 : 0;
            if (p.y === homeY && g.y !== homeY) ps += 40;
            if (myPal(g.x, g.y) && !myPal(p.x, p.y)) ps += 90;
          }
          for (let q = 0; q < movingFoes.length; q++) {
            const f = movingFoes[q];
            if (f.moving.x === g.x && f.moving.y === g.y) { ps -= base * 1.5; break; }
          }
          if (quiet) {
            /* 主动变招：只选朝敌方九宫推进、且不是上一站的安全落点 */
            ps += (foPalD(p.x, p.y) - foPalD(g.x, g.y)) * 40 * U;
            if (lastDest[p.id] === ix(g.x, g.y)) ps -= 120 * U;
          }
          add(p, g, ps, 'move');
        }
      }

      const els = [];
      for (let i = 0; i < idle.length; i++) if (idle[i].type === 'E' && idle[i].star < 3) els.push(idle[i]);
      if (els.length >= 2 && budget >= 1.5) {
        outer:
        for (let a = 0; a < els.length; a++) {
          for (let b = a + 1; b < els.length; b++) {
            if (els[a].star !== els[b].star) continue;
            const la = api.legal(els[a].id), lb = api.legal(els[b].id);
            for (let m = 0; m < la.length; m++) {
              const ga = la[m];
              if (ga.kind !== 'move') continue;
              if (_occ[ix(ga.x, ga.y)]) continue;
              if (!myPal(ga.x, ga.y)) continue;
              for (let n = 0; n < lb.length; n++) {
                const gb = lb[n];
                if (gb.kind !== 'move' || gb.x !== ga.x || gb.y !== ga.y) continue;
                const da = arrTime(els[a], ga), db = arrTime(els[b], gb);
                if (Math.abs(da - db) > 450) continue;
                let ms = 700 + els[a].star * 220;
                if (_eta[ix(ga.x, ga.y)] < Math.max(da, db) + mCd.E * 0.5) ms -= 400;
                add(els[a], ga, ms, 'merge');
                add(els[b], gb, ms, 'merge');
                break outer;
              }
            }
          }
        }
      }

      if (!acts.length) return [];

      if (kingIdle && kThreat) {
        for (let i = 0; i < acts.length; i++) if (acts[i].tag === 'king') acts[i].prio = 1;
      }
      acts.sort((a, b) => (b.prio - a.prio) || (b.s - a.s));

      const out = [];
      const usedId = {};
      let spent = 0;
      for (let i = 0; i < acts.length && out.length < 12; i++) {
        const a = acts[i];
        if (usedId[a.id]) continue;
        const moveFloor = quiet ? 70 * U : 12 * U;
        if (a.tag === 'move' && a.s < moveFloor) continue;
        if (a.tag === 'type' && a.s < (quiet ? 50 * U : 10 * U)) continue;
        if (a.tag === 'king' && a.s < 0 && !a.prio) continue;
        if (a.shot) {
          if (rawFree < 1 - 1e-9 || a.s <= 0) continue;
        } else {
          if (spent + a.cost > budget + 1e-9) continue;
          spent += a.cost;
        }
        usedId[a.id] = 1;
        lastDest[a.id] = ix(a.x, a.y);
        out.push({ id: a.id, x: a.x, y: a.y, append: false });
      }
      return out;
    }
  };
};
