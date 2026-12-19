/*
 * CodexDS - real-time xiangqi bot
 *
 * The board is treated as a set of deadlines.  Every square gets an absolute
 * "hostile arrival" time.  A move is only good if our own landing cooldown ends
 * before that deadline, or if the opponent is provably frozen when we arrive.
 */

module.exports = function codexBot(ctx) {
  const SIDE = (ctx && ctx.side) || 'r';
  const FOE = SIDE === 'r' ? 'b' : 'r';
  const FWD = SIDE === 'r' ? -1 : 1;
  const MY_Y0 = SIDE === 'r' ? 7 : 0;
  const MY_Y1 = SIDE === 'r' ? 9 : 2;
  const FOE_Y0 = SIDE === 'r' ? 0 : 7;
  const FOE_Y1 = SIDE === 'r' ? 2 : 9;

  const DIR4 = [[0,-1],[0,1],[-1,0],[1,0]];
  const JUMP8 = [[1,2],[2,1],[2,-1],[1,-2],[-1,-2],[-2,-1],[-2,1],[-1,2]];
  const DIAG4 = [[1,1],[1,-1],[-1,1],[-1,-1]];
  const TYPES = ['R','H','C','E','A','K','S'];
  const INF = 1e12;

  const idx = (x, y) => y * 9 + x;
  const inside = (x, y) => x >= 0 && x < 9 && y >= 0 && y < 10;
  const inPalace = (side, x, y) => x >= 3 && x <= 5 &&
    (side === 'r' ? (y >= 7 && y <= 9) : (y >= 0 && y <= 2));
  const palaceDistance = (side, x, y) => {
    const y0 = side === 'r' ? 7 : 0, y1 = side === 'r' ? 9 : 2;
    return (x < 3 ? 3 - x : x > 5 ? x - 5 : 0) +
      (y < y0 ? y0 - y : y > y1 ? y - y1 : 0);
  };

  /* Cars launched from our palace do not consume a movement slot.  The API
     does not expose that historical flag, so remember launches ourselves. */
  const freeCars = new Set();

  return {
    interval: 100,

    onTurn(api) {
      const t = api.t;
      const cfg = api.cfg;
      const MM = cfg.moveMs;
      const CDR = cfg.cdRatio;
      const MAXMOV = cfg.maxMov || 3;
      const SHOT = cfg.shotSpeed || 2.5;

      const mine = api.mine();
      const foes = api.foes();
      if (!mine.length || !foes.length) return [];

      let myKing = null, foeKing = null;
      for (let i = 0; i < mine.length; i++) if (mine[i].type === 'K') myKing = mine[i];
      for (let i = 0; i < foes.length; i++) if (foes[i].type === 'K') foeKing = foes[i];
      if (!myKing) return [];

      /* ---------- material and bonds ---------- */
      let myBonds = api.bonds() || { A:false, E:false, R:false, H:false, C:false, EStar:0 };
      const foeBonds = { A:false, E:false, R:false, H:false, C:false, EStar:0 };
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.moving || !inPalace(FOE, f.x, f.y)) continue;
        if (f.type === 'A' || f.type === 'E' || f.type === 'R' || f.type === 'H' || f.type === 'C') {
          foeBonds[f.type] = true;
          if (f.type === 'E' && f.star > foeBonds.EStar) foeBonds.EStar = f.star;
        }
      }

      const myPer = {}, myCd = {}, foePer = {}, foeCd = {};
      for (let i = 0; i < TYPES.length; i++) {
        const ty = TYPES[i];
        const mr = api.rate(ty);
        myPer[ty] = MM * mr.spd;
        myCd[ty] = MM * CDR * mr.cd;

        const bt = cfg.types[ty];
        let spd = bt.spd, cd = bt.cd;
        if (foeBonds.H && (ty === 'R' || ty === 'H')) {
          if (ty === 'R') { spd = cfg.types.H.spd; cd = cfg.types.H.cd; }
          else { spd = cfg.types.R.spd; cd = cfg.types.R.cd; }
        }
        if (ty === 'E' && foeBonds.E) {
          const st = Math.max(1, Math.min(3, foeBonds.EStar || 1));
          spd = [0.70, 0.70, 0.58, 0.46][st];
        }
        foePer[ty] = MM * spd;
        foeCd[ty] = MM * CDR * cd;
      }

      /* ---------- current occupancy ---------- */
      const cell = new Array(90).fill(null);
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) cell[idx(p.x, p.y)] = p;
      }
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (!f.moving) cell[idx(f.x, f.y)] = f;
      }

      const blocksBetween = (fx, fy, tx, ty, skipA, skipB) => {
        const dx = tx > fx ? 1 : tx < fx ? -1 : 0;
        const dy = ty > fy ? 1 : ty < fy ? -1 : 0;
        let x = fx + dx, y = fy + dy, n = 0, guard = 0;
        while ((x !== tx || y !== ty) && guard++ < 12) {
          const o = cell[idx(x, y)];
          if (o && o.id !== skipA && o.id !== skipB) n++;
          x += dx; y += dy;
        }
        return n;
      };

      /* Can a hostile piece standing at (fx,fy) capture a defender at
         (tx,ty) with one order?  Return the delay in milliseconds. */
      const foeCaptureDelay = (f, fx, fy, tx, ty, myId) => {
        const dx = tx - fx, dy = ty - fy;
        const ax = Math.abs(dx), ay = Math.abs(dy);
        if (!dx && !dy) return INF;
        const blockers = () => blocksBetween(fx, fy, tx, ty, f.id, myId);

        if (f.type === 'R') {
          if (dx && dy) return INF;
          if (blockers() !== 0) return INF;
          return (ax + ay) * foePer.R;
        }
        if (f.type === 'C') {
          if (!f.ammo || (dx && dy)) return INF;
          const need = foeBonds.C ? 0 : 1;
          if (blockers() !== need) return INF;
          return (ax + ay) * foePer.C / SHOT;
        }
        if (f.type === 'H') {
          if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return INF;
          const lx = fx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = fy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
          const o = cell[idx(lx, ly)];
          if (o && o.id !== f.id && o.id !== myId) return INF;
          return 2 * foePer.H;
        }
        if (f.type === 'E') {
          const n = (f.star || 1) + 1;
          if (ax !== ay || ax !== n) return INF;
          if (f.star < 2 && (FOE === 'r' ? ty < 5 : ty > 4)) return INF;
          if (blocksBetween(fx, fy, tx, ty, f.id, myId) !== 0) return INF;
          return n * foePer.E;
        }
        if (f.type === 'S') {
          const fwd = FOE === 'r' ? -1 : 1;
          const crossedRiver = FOE === 'r' ? fy <= 4 : fy >= 5;
          if (dx === 0 && dy === fwd) return foePer.S;
          if (crossedRiver && dy === 0 && ax === 1) return foePer.S;
          return INF;
        }
        if (f.type === 'A' || f.type === 'K') {
          if (!inPalace(FOE, fx, fy) || ax + ay !== 1) return INF;
          if (!inPalace(FOE, tx, ty)) return INF;
          if (f.type === 'A' && !(ax === 1 && ay === 1)) return INF;
          return foePer[f.type];
        }
        return INF;
      };

      const threatAt = (tx, ty, myId, alsoIgnore) => {
        let best = INF;
        for (let i = 0; i < foes.length; i++) {
          const f = foes[i];
          if (f.id === alsoIgnore) continue;
          if (f.moving) {
            if (f.moving.x === tx && f.moving.y === ty) {
              if (f.moving.t1 < best) best = f.moving.t1;
            }
            const start = Math.max(t, f.moving.t1) + foeCd[f.type];
            const d = foeCaptureDelay(f, f.moving.x, f.moving.y, tx, ty, myId);
            if (d < INF / 2 && start + d < best) best = start + d;
          } else {
            let start = Math.max(t, f.cdEnd);
            if (f.busy) start = Math.max(start, t + Math.min(2500, foeCd[f.type] + 400));
            const d = foeCaptureDelay(f, f.x, f.y, tx, ty, myId);
            if (d < INF / 2 && start + d < best) best = start + d;
          }
        }
        return best;
      };

      const shotAt = (x, y) => {
        let best = INF;
        const ss = api.shots || [];
        for (let i = 0; i < ss.length; i++) {
          const s = ss[i];
          if (s.side !== FOE || s.x !== x || s.y !== y) continue;
          if (s.t1 < best) best = s.t1;
        }
        return best;
      };

      const myShotAt = (x, y) => {
        let best = INF;
        const ss = api.shots || [];
        for (let i = 0; i < ss.length; i++) {
          const s = ss[i];
          if (s.side !== SIDE || s.x !== x || s.y !== y) continue;
          if (s.t1 < best) best = s.t1;
        }
        return best;
      };

      const moveDelay = (p, g) => {
        const dx = Math.abs(g.x - p.x), dy = Math.abs(g.y - p.y);
        if (g.kind === 'fire' || g.kind === 'shoot') return (dx + dy) * myPer.C / SHOT;
        if (p.type === 'R' || p.type === 'C') return (dx + dy) * myPer[p.type];
        if (p.type === 'H') return 2 * myPer.H;
        if (p.type === 'E') return dx * myPer.E;
        return myPer[p.type];
      };

      /* How many enemy-palace squares could this type control from (x,y)? */
      const palaceCoverage = (p, gx, gy, skipId) => {
        let n = 0;
        for (let yy = FOE_Y0; yy <= FOE_Y1; yy++) {
          for (let xx = 3; xx <= 5; xx++) {
            if (xx === gx && yy === gy) continue;
            const dx = xx - gx, dy = yy - gy;
            const ax = Math.abs(dx), ay = Math.abs(dy);
            if (!dx && !dy) continue;
            let ok = false;
            if (p.type === 'R') {
              ok = (!dx || !dy) && blocksBetween(gx, gy, xx, yy, p.id, skipId) === 0;
            } else if (p.type === 'C') {
              ok = (!dx || !dy) && blocksBetween(gx, gy, xx, yy, p.id, skipId) === (myBonds.C ? 0 : 1);
            } else if (p.type === 'H') {
              if ((ax === 1 && ay === 2) || (ax === 2 && ay === 1)) {
                const lx = gx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
                const ly = gy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
                const o = cell[idx(lx, ly)];
                ok = !o || o.id === p.id || o.id === skipId;
              }
            } else if (p.type === 'E') {
              const nn = (p.star || 1) + 1;
              if (ax === ay && ax === nn && (p.star >= 2 || !(SIDE === 'r' ? yy < 5 : yy > 4))) {
                ok = blocksBetween(gx, gy, xx, yy, p.id, skipId) === 0;
              }
            } else if (p.type === 'S') {
              const fwd = SIDE === 'r' ? -1 : 1;
              const crossedRiver = SIDE === 'r' ? gy <= 4 : gy >= 5;
              ok = (dx === 0 && dy === fwd) || (crossedRiver && dy === 0 && ax === 1);
            } else if (p.type === 'A' || p.type === 'K') {
              ok = ax + ay === 1 && inPalace(SIDE, xx, yy);
            }
            if (ok) n++;
          }
        }
        return n;
      };

      /* Can piece p attack (tx,ty) from (gx,gy)?  Mirrors the move geometry
         and uses the live occupancy map. */
      const coversSquare = (p, gx, gy, tx, ty, skipId) => {
        const dx = tx - gx, dy = ty - gy;
        const ax = Math.abs(dx), ay = Math.abs(dy);
        if (!dx && !dy) return false;
        if (p.type === 'R') {
          return (!dx || !dy) && blocksBetween(gx, gy, tx, ty, p.id, skipId) === 0;
        }
        if (p.type === 'C') {
          return (!dx || !dy) &&
            blocksBetween(gx, gy, tx, ty, p.id, skipId) === (myBonds.C ? 0 : 1);
        }
        if (p.type === 'H') {
          if (!((ax === 1 && ay === 2) || (ax === 2 && ay === 1))) return false;
          const lx = gx + (ax === 2 ? (dx > 0 ? 1 : -1) : 0);
          const ly = gy + (ay === 2 ? (dy > 0 ? 1 : -1) : 0);
          const o = cell[idx(lx, ly)];
          return !o || o.id === p.id || o.id === skipId;
        }
        if (p.type === 'E') {
          const n = (p.star || 1) + 1;
          if (ax !== ay || ax !== n) return false;
          if (p.star < 2 && (SIDE === 'r' ? ty < 5 : ty > 4)) return false;
          return blocksBetween(gx, gy, tx, ty, p.id, skipId) === 0;
        }
        if (p.type === 'S') {
          const fwd = SIDE === 'r' ? -1 : 1;
          const crossed = SIDE === 'r' ? gy <= 4 : gy >= 5;
          return (dx === 0 && dy === fwd) || (crossed && dy === 0 && ax === 1);
        }
        if (p.type === 'A') return ax === 1 && ay === 1 && inPalace(SIDE, tx, ty);
        if (p.type === 'K') return ax + ay === 1 && inPalace(SIDE, tx, ty);
        return false;
      };


      /* ---------- our movement slots ---------- */
      for (const id of Array.from(freeCars)) {
        let found = false;
        for (let i = 0; i < mine.length; i++) {
          if (mine[i].id === id && mine[i].moving) { found = true; break; }
        }
        if (!found) freeCars.delete(id);
      }
      let movingNow = 0;
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (!p.moving) continue;
        if (p.type === 'R' && freeCars.has(p.id)) continue;
        movingNow++;
      }
      let slots = Math.max(0, MAXMOV - movingNow);

      /* ---------- king danger ---------- */
      const kingThreatNow = myKing.moving ? INF : threatAt(myKing.x, myKing.y, myKing.id, -1);
      const kingShotNow = myKing.moving ? INF : shotAt(myKing.x, myKing.y);
      const kingDangerNow = Math.min(kingThreatNow, kingShotNow);

      /* A king move takes one whole leg plus its cooldown.  React while there
         is still time to complete it, not only when the attacker is already
         almost on the square. */
      const kingUrgent = !myKing.moving && kingDangerNow < t + myCd.K + 1500;

      /* Squares where one of our pieces would cut a cannon's line to the
         king.  Only non-bond cannons: against a bonded cannon the blocker
         itself becomes the first target.  Stay before the existing screen so
         the cannon cannot shoot the blocker instead. */
      const cannonScreen = new Set();
      if (!myKing.moving && !foeBonds.C) {
        for (let i = 0; i < foes.length; i++) {
          const f = foes[i];
          if (f.type !== 'C' || f.moving || !f.ammo) continue;
          if (f.x !== myKing.x && f.y !== myKing.y) continue;
          if (blocksBetween(f.x, f.y, myKing.x, myKing.y, f.id, myKing.id) !== 1) continue;
          const dx = myKing.x === f.x ? 0 : (myKing.x > f.x ? 1 : -1);
          const dy = myKing.y === f.y ? 0 : (myKing.y > f.y ? 1 : -1);
          let x = f.x + dx, y = f.y + dy, guard = 0;
          while ((x !== myKing.x || y !== myKing.y) && guard++ < 10) {
            if (cell[idx(x, y)]) break;
            cannonScreen.add(idx(x, y));
            x += dx; y += dy;
          }
        }
      }

      /* ---------- material context ---------- */
      const val = (p) => api.value(p.type, p.star);
      let myMat = 0, foeMat = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i].type !== 'K') myMat += val(mine[i]);
      for (let i = 0; i < foes.length; i++) if (foes[i].type !== 'K') foeMat += val(foes[i]);
      const lead = myMat - foeMat;
      const lateProtect = lead > 650 && t > (cfg.maxMs || 600000) * 0.72;

      let enemyPalaceGuards = 0;
      let intruder = null, intruderDistance = 99;
      for (let i = 0; i < foes.length; i++) {
        const f = foes[i];
        if (f.type === 'A' && !f.moving && inPalace(FOE, f.x, f.y)) enemyPalaceGuards++;
        const pd = palaceDistance(SIDE, f.x, f.y);
        if (pd < intruderDistance) { intruderDistance = pd; intruder = f; }
      }

      const idle = [];
      for (let i = 0; i < mine.length; i++) {
        const p = mine[i];
        if (p.moving || p.busy || p.q || t < p.cdEnd) continue;
        idle.push(p);
      }

      const candidates = [];

      for (let i = 0; i < idle.length; i++) {
        const p = idle[i];
        const base = val(p);
        const ls = api.legal(p.id);
        if (!ls.length) continue;

        const curThreat = Math.min(threatAt(p.x, p.y, p.id, -1), shotAt(p.x, p.y));
        const isKing = p.type === 'K';
        const curPalace = inPalace(SIDE, p.x, p.y);

        /* A cannon sitting on a pad reloads three times faster.  Do not wake it
           up unless it is really in danger. */
        if (p.type === 'C' && !p.ammo && !(curThreat < t + 1800)) {
          const pads = api.pads(SIDE);
          let onPad = false;
          for (let q = 0; q < pads.length; q++) if (pads[q].x === p.x && pads[q].y === p.y) onPad = true;
          if (onPad) continue;
        }

        /* Guards and palace elephants are worth more as a standing bond than
           as another body walking around. */
        if ((p.type === 'A' || p.type === 'E') && curPalace && curThreat > t + 2600) {
          let canTake = false;
          for (let j = 0; j < ls.length; j++) {
            if (ls[j].kind === 'cap' || ls[j].kind === 'fire' || ls[j].kind === 'shoot') { canTake = true; break; }
          }
          if (!canTake) continue;
        }

        let bestForPiece = null;

        for (let j = 0; j < ls.length; j++) {
          const g = ls[j];
          const isShot = g.kind === 'fire' || g.kind === 'shoot';
          if (isShot && !p.ammo) continue;

          const victim = (g.kind === 'cap' || isShot) ? api.at(g.x, g.y) : null;
          if ((g.kind === 'cap' || isShot) && !victim) continue;

          const delay = moveDelay(p, g);
          const land = t + delay;

          /* A move onto an enemy's announced landing square can be a timed
             capture: arrive after it lands, before its cooldown expires. */
          let predicted = null;
          for (let q = 0; q < foes.length; q++) {
            const f = foes[q];
            if (!f.moving || f.moving.x !== g.x || f.moving.y !== g.y) continue;
            if (land >= f.moving.t1 + 35 && land < f.moving.t1 + foeCd[f.type] - 35) {
              if (!predicted || val(f) > val(predicted)) predicted = f;
            }
          }

          let score = 0;
          let killValue = 0;
          let sure = false;

          if (victim) {
            const vv = val(victim);
            const freeAt = victim.moving ? (victim.moving.t1 + foeCd[victim.type]) : victim.cdEnd;
            sure = land + 25 < freeAt;
            killValue = vv * (sure ? 1.15 : 0.18);


            if (victim.type === 'K') {
              if (enemyPalaceGuards === 0) killValue = 10000000;
              else killValue = 1700;
            }
            if (victim.type === 'A' && inPalace(FOE, victim.x, victim.y)) killValue += 850;
            if (victim.type === 'C' && victim.ammo) killValue += 160;
            if (isShot) {
              /* A shot that cannot hit a frozen target is usually just a wasted
                 round; only take it when there is no better use of the ammo. */
              if (!sure) killValue *= 0.18;
              else killValue += 40;
            }
          }

          if (predicted) {
            const vv = val(predicted);
            sure = true;
            killValue += vv * 1.18;
            if (predicted.type === 'K') killValue += enemyPalaceGuards ? 1700 : 10000000;
            if (predicted.type === 'A' && inPalace(FOE, predicted.x, predicted.y)) killValue += 850;
            if (palaceDistance(SIDE, predicted.x, predicted.y) <= 2) killValue += 1100;
          }

          if (victim && palaceDistance(SIDE, victim.x, victim.y) <= 2) {
            killValue += 950 + val(victim) * 0.35;
          }
          if (victim && inPalace(SIDE, victim.x, victim.y)) killValue += 900;

          if (!victim && !predicted) {
            /* Positional value. */
            const d0 = palaceDistance(FOE, p.x, p.y);
            const d1 = palaceDistance(FOE, g.x, g.y);
            score += (d0 - d1) * 13;

            const cover = palaceCoverage(p, g.x, g.y, victim ? victim.id : -1);
            score += cover * (p.type === 'R' ? 24 : p.type === 'C' ? 20 : p.type === 'H' ? 18 : 8);

            if (p.type === 'C') {
              const pads = api.pads(SIDE);
              let dn = 99, dg = 99;
              for (let q = 0; q < pads.length; q++) {
                dn = Math.min(dn, Math.abs(p.x - pads[q].x) + Math.abs(p.y - pads[q].y));
                dg = Math.min(dg, Math.abs(g.x - pads[q].x) + Math.abs(g.y - pads[q].y));
              }
              if (!p.ammo) score += (dn - dg) * 95;
              if (!p.ammo && dg === 0) score += 260;
            }

            if (p.type === 'E') {
              const gPal = inPalace(SIDE, g.x, g.y);
              if (gPal && !curPalace) score += 190;
              else if (gPal) score += 25;
              if (!gPal && curPalace) score -= 140;
              if (FOE === 'r' ? g.y < 5 : g.y > 4) score -= 220;
            }

            if (p.type === 'A') {
              const backY = SIDE === 'r' ? 9 : 0;
              if (g.y === backY && (g.x === 3 || g.x === 5)) score += 35;
              if (!inPalace(SIDE, g.x, g.y)) score -= 500;
            }

            if (p.type === 'S') {
              const progress = SIDE === 'r' ? (p.y - g.y) : (g.y - p.y);
              score += progress * 22;
              const crossedNow = SIDE === 'r' ? g.y <= 4 : g.y >= 5;
              if (crossedNow) score += 34;
            }

            if (p.type === 'R') {
              const homeY = SIDE === 'r' ? 9 : 0;
              if (p.y === homeY && g.y !== homeY) score += 48;
              if (inPalace(SIDE, g.x, g.y)) score += 18;
            }

            if (p.type === 'H') score += (4 - Math.abs(g.x - 4)) * 5;
            if (lateProtect) {
              score += (palaceDistance(SIDE, p.x, p.y) - palaceDistance(SIDE, g.x, g.y)) * 45;
            }
            if (p.type === 'S' && lateProtect) score -= 8;
          }

          /* Reverse-collision: the enemy is already airborne in an adjacent
             swap. Starting later wins under the default policy. */
          for (let q = 0; q < foes.length; q++) {
            const f = foes[q];
            if (!f.moving) continue;
            if (f.moving.x !== p.x || f.moving.y !== p.y) continue;
            if (f.x === g.x && f.y === g.y) {
              score += val(f) * 1.25 + 240;
              break;
            }
          }

          /* Safety.  We are vulnerable from landing until our cooldown ends. */
          const ignoredVictim = victim ? victim.id : (predicted ? predicted.id : -1);
          const danger = Math.min(threatAt(g.x, g.y, p.id, ignoredVictim), shotAt(g.x, g.y));
          const freeAt = land + myCd[p.type];
          let unsafe = 0;
          if (danger > land + 20 && danger < freeAt + 700) {
            const span = Math.max(1, freeAt + 700 - land);
            unsafe = Math.max(0, Math.min(1, (freeAt + 700 - danger) / span));
          }

          /* Chasing a target that can step away is usually a self-exposure.
             Keep the gamble for palace guards and for genuinely valuable
             victims, but do not trade a car for a soldier's empty square. */
          const isShieldVictim = victim && victim.type === 'A' &&
            inPalace(FOE, victim.x, victim.y);
          if (!isShot && !sure && !predicted && victim && victim.type !== 'K' &&
              !isShieldVictim &&
              (val(victim) < base * 0.85 ||
               (g.kind === 'cap' && danger < freeAt + 600))) continue;

          /* A guard is a king life.  Do not spend it on a square that is
             already covered during the landing cooldown unless the current
             square is even worse. */
          if ((p.type === 'A' || p.type === 'E') &&
              danger < freeAt + 600 && !(curThreat < danger - 800)) continue;

          /* Standing still is the main way pieces die here: almost all losses
             happen long after the cooldown has expired.  When a hostile piece
             already has a line to our current square, treat a genuinely safer
             landing square as a first-class reason to move, not just a small
             positional bonus. */
          if (!isKing && curThreat < t + 7000 &&
              danger > freeAt + 200 && danger > curThreat + 1500) {
            score += base * (curThreat < t + 3200 ? 1.8 : 1.0);
          }

          if (!isKing && cannonScreen.has(idx(g.x, g.y))) score += 300;

          if (isKing) {
            if (kingUrgent) {
              /* If one square buys several extra seconds, take it even when
                 no square is fully safe: our other pieces get that time to
                 kill or block the attacker. */
              const buysTime = danger > kingDangerNow + 2000;
              if (unsafe > 0.08 && !buysTime) continue;
              score += 4200;
              if (buysTime) score += 800;
              /* Prefer a square that leaves more safe palace exits.  A king
                 that hops into a dead end just dies one move later. */
              let mob = 0;
              for (let q = 0; q < DIR4.length; q++) {
                const nx = g.x + DIR4[q][0], ny = g.y + DIR4[q][1];
                if (!inPalace(SIDE, nx, ny) || cell[idx(nx, ny)]) continue;
                const nd = Math.min(threatAt(nx, ny, p.id, -1), shotAt(nx, ny));
                if (nd > freeAt + 500) mob++;
              }
              score += mob * 420;
              if (myBonds.A) score += 300;
              /* Squares already covered by our own pieces are safer: an
                 enemy that steps in can be recaptured. */
              let cover = 0;
              for (let q = 0; q < mine.length; q++) {
                const d2 = mine[q];
                if (d2.id === p.id || d2.moving || d2.busy || d2.type === 'K' ||
                    t < d2.cdEnd) continue;
                if (coversSquare(d2, d2.x, d2.y, g.x, g.y, p.id)) cover++;
              }
              score += cover * 1200;
            } else {
              if (unsafe > 0.15) continue;
              if (!victim && !predicted) score -= 140;
            }
            if (danger < freeAt + 900 &&
                !(kingUrgent && danger > kingDangerNow + 2000)) continue;
            /* Prefer breathing room over a corner, and never jump from one
               cannon line straight into another. */
            let linesHere = 0;
            for (let q = 0; q < foes.length; q++) {
              const f = foes[q];
              if (f.type !== 'C' || f.moving || !f.ammo) continue;
              if (f.x !== g.x && f.y !== g.y) continue;
              const cnt2 = blocksBetween(f.x, f.y, g.x, g.y, f.id, p.id);
              if (cnt2 === (foeBonds.C ? 0 : 1)) linesHere++;
            }
            if (linesHere) score -= 5000 * linesHere;
            const backY = SIDE === 'r' ? 9 : 0;
            if (g.y === backY && (g.x === 3 || g.x === 5)) score -= 280;
            score += (2 - Math.abs(g.x - 4)) * 70;
            if (intruder && intruderDistance <= 2) score += 300;
          } else {
            score -= base * unsafe * (lateProtect ? 2.1 : 1.35);
            if (unsafe > 0.55 && !sure) score -= base * 0.7;
          }

          /* If the current square is already a losing square, running has
             independent value.  Compare deadlines, not distances. */
          if (curThreat < t + 2200 && danger > curThreat + 900) {
            score += base * (isKing ? 6.0 : 0.55);
          }
          if (p.type === 'K' && kingUrgent && danger > freeAt) score += 2500;

          if (sure) score += killValue + 160;
          else if (killValue) score += killValue;

          /* Do not stand on an announced enemy landing square without having
             enough time to capture after the landing. */
          for (let q = 0; q < foes.length; q++) {
            const f = foes[q];
            if (!f.moving || f.moving.x !== g.x || f.moving.y !== g.y) continue;
            if (land < f.moving.t1 - 35) {
              score -= base * 1.8;
            } else if (land >= f.moving.t1 + foeCd[f.type] - 35) {
              score -= base * 0.55;
            }
            break;
          }

          /* Do not place a cannon's target line through our own king. */
          if (p.type === 'C' && p.ammo) {
            const lineShootAtKing = (g.x === myKing.x || g.y === myKing.y) &&
              blocksBetween(g.x, g.y, myKing.x, myKing.y, p.id, -1) === 0;
            if (lineShootAtKing) score += 12;
          }

          /* Opening development: move horses and cannons with purpose, but
             keep guards and elephants at home. */
          if (t < 6000 && (p.type === 'H' || p.type === 'C')) score += 12;

          const cand = { id: p.id, x: g.x, y: g.y, s: score, kind: g.kind, sure, isKing };
          if (!bestForPiece || cand.s > bestForPiece.s) bestForPiece = cand;
        }

        if (bestForPiece) candidates.push(bestForPiece);
      }

      if (!candidates.length) return [];

      candidates.sort((a, b) => b.s - a.s);

      const out = [];
      const usedPiece = new Set();
      const usedTarget = new Set();
      let consumedSlots = 0;
      let kingChosen = false;


      const canStart = (cand) => {
        const p = mine.find(z => z.id === cand.id);
        if (!p) return false;
        if (p.type === 'R' && inPalace(SIDE, p.x, p.y) && myBonds.R) return true;
        return consumedSlots < slots;
      };

      const push = (cand) => {
        const p = mine.find(z => z.id === cand.id);
        if (!p) return false;
        const key = cand.x + ',' + cand.y;
        if (usedPiece.has(cand.id) || usedTarget.has(key)) return false;
        if (!canStart(cand)) return false;
        const free = p.type === 'R' && inPalace(SIDE, p.x, p.y) && myBonds.R;
        if (free) freeCars.add(p.id);
        else consumedSlots++;
        usedPiece.add(cand.id);
        usedTarget.add(key);
        out.push({ id: cand.id, x: cand.x, y: cand.y, append: false });
        if (cand.isKing) kingChosen = true;
        return true;
      };

      /* The king gets first refusal when it must leave a threatened square. */
      if (kingUrgent) {
        for (let i = 0; i < candidates.length; i++) {
          if (candidates[i].isKing && candidates[i].s > 0) { push(candidates[i]); break; }
        }
      }

      /* Reserve the last free slot while the king is in danger. */
      const reserve = kingUrgent && !kingChosen && !myKing.moving && !myKing.busy ? 1 : 0;

      for (let i = 0; i < candidates.length; i++) {
        const a = candidates[i];
        if (out.length >= 12) break;
        if (a.isKing && kingChosen) continue;
        if (!a.isKing && reserve && consumedSlots >= Math.max(0, slots - reserve)) break;
        if (a.s < 18) continue;
        push(a);
      }

      return out;
    }
  };
};
