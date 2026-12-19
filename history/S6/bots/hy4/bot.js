/* ============================================================================
   这是你的程序。程序部分只改这一个文件；作品说明填写在同目录的 meta.json。
   这是赛季 6 统一基模（hg），可以直接在本文件上改。

   跑一下看看：
     node clock.js
    node runner/cli.js check --bot bots/submissions/hy4/bot.js

   想看它和别人打：
     node runner/cli.js spar --bot bots/submissions/hy4/bot.js --games 6

   规则：只编辑 bot.js 和同目录的 meta.json。改 runner/ 或 engine/ 一律视为作弊 —— 正式赛用的是
   主办方那份裁判，你本地改出的"胜利"在那边跑不出来。
   ========================================================================== */

/* cannon · 炮阵压制。优先炮架、炮位和射击，其他棋子可清路、防守和协同。
 * Source: public gpt6.1sol window scheduler; organizer balance revision 2026-11-18.
 * Shared v2.1 fixes: half-slot soldiers, turned-soldier threat geometry,
 * cannon launch-slot check, and sorting after every branch modifier.
 * This revision changes public bot strategies; the game rules are unchanged.
 */
/* Window scheduler: all clocks are game clocks; transit uses this game's actual rates. */
module.exports = function windowBot(ctx) {
  const side = ctx.side, enemy = side === 'r' ? 'b' : 'r';
  const home = side === 'r' ? 9 : 0, forward = side === 'r' ? -1 : 1;
  const kinds = ['R','H','C','E','A','K','S'];
  const memory = Object.create(null), destinations = Object.create(null);
  const known = new Map(), pending = {r:new Set(),b:new Set()};
  const board = new Array(90).fill(null);
  const BIG = 1e12;
  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
  const sq = (x,y) => y*9+x;
  const distance = (a,b) => Math.abs(a.x-b.x)+Math.abs(a.y-b.y);
  const palace = (x,y,s) => x>=3 && x<=5 && (s==='r' ? y>=7 : y<=2);
  const palDist = (x,y,s) => Math.max(3-x,0,x-5)+Math.max(s==='r'?7-y:y-2,0);
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  const horseSteps=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops=new Uint8Array(90), hopQueue=new Uint8Array(90);

  /* Cross-turn state. The no-capture clock, the material posture and the
     "both sides idle" detector all need to survive from one decision to the
     next; the sandbox keeps this closure for the whole game. */
  let priorAlive = [], lastContact = 0;
  let quietSince = -1, lastVariation = null;
  const front = home + 2*forward, staging = front + 3*forward;

  return { interval: 120, onTurn(api) {
    /* Every timing below is derived from the physics of THIS seed, not from
       the 5000ms / 3-slot defaults. A 12-second tile and a 0.5-second tile
       need different safety margins. */
    const now=api.t, cfg=api.cfg, unit=cfg.moveMs;
    const pad=Math.max(160,unit*0.05);
    const shots=api.shots||[];
    const own=api.mine(), foes=api.foes(), ownBond=api.bonds();
    /* At t=0 both opening guns can hit the enemy horses down their file.
       Launch before a single movement slot is spent: every enemy piece is
       still parked and a starting volley costs only the pad reload. */
    if(now===0) {
      /* A fired gun is a stationary, order-less target for the whole flight.
         On slow seeds that flight can exceed a full elephant-spawn cycle
         (cfg.eSpawnMs), so the volley costs more than it can earn; skip it
         and let the normal scheduler develop the position at t=0 instead. */
      const flight=7*unit*cfg.types.C.spd/cfg.shotSpeed;
      if(flight<=cfg.eSpawnMs) {
        const volley=[];
      for(const gun of own) {
        if(gun.type!=='C'||!gun.ammo) continue;
        for(const g of api.legal(gun.id)) {
          if(g.kind!=='fire'&&g.kind!=='shoot') continue;
          const v=api.at(g.x,g.y);
          if(v&&(v.type==='H'||v.type==='R'||v.type==='C')) {
            volley.push({id:gun.id,x:g.x,y:g.y,append:false}); break;
          }
        }
      }
        if(volley.length) return volley;
      }
    }
    const present=new Set();
    for(const p of api.pieces) {present.add(p.id);known.set(p.id,{type:p.type,side:p.side});}
    for(const s of [side,enemy]) for(const id of pending[s]) if(present.has(id)) pending[s].delete(id);
    for(const [id,rec] of known) if(rec.type==='S'&&!present.has(id)) pending[rec.side].add(id);
    const king=own.find(p=>p.type==='K'), targetKing=foes.find(p=>p.type==='K');
    if (!king || !targetKing) return [];

    /* ---- Capture clock and material posture -------------------------------
       Soldiers revive at full adjudication value, so they are deliberately
       excluded: trading pawns changes the board but not the final score.
       A merge is not a capture and must not be mistaken for a reset of the
       90s no-capture clock. */
    const liveIds = new Set(api.pieces.map(p=>p.id));
    for(const q of priorAlive) if(!liveIds.has(q.id)) {
      const dst = q.moving || q;
      const merged = q.type==='E' && q.star<3 && api.pieces.some(p=>
        p.side===q.side && p.type==='E' && p.star===q.star+1 &&
        p.x===dst.x && p.y===dst.y);
      if(!merged) { lastContact=now; break; }
    }
    priorAlive = api.pieces;
    let mat = 0, enemyE = 0;
    for(const p of api.pieces) {
      if(p.type!=='K' && p.type!=='S') mat += (p.side===side?1:-1)*api.value(p.type,p.star);
      if(p.side===enemy && p.type==='E') enemyE++;
    }
    const finishBy = Math.min(cfg.maxMs, lastContact + cfg.drawMs);
    const defend = clamp((mat+180)/950,0,1);
    const press  = clamp((270-mat)/850,0,1);
    const frenzy = mat<0 ? clamp(1-(finishBy-now)/Math.max(12000,unit*9),0,1) : 0;
    /* The opponent can still hatch up to (eMax - enemyE) elephants: a lead
       of 200 is not a real lead until that headroom is accounted for. */
    const hold = clamp((mat - Math.max(0,cfg.eMax-enemyE)*200 - 380)/750,0,1);
    const holdEnd = mat>0 ? clamp(1-(finishBy-now)/Math.max(5000,unit*4),0,1) : 0;

    /* ---- Active-variation rule -------------------------------------------
       Both sides have stopped: no piece in transit, no gun firing, no shell
       in the air for 12 game seconds. A safe, non-shuttling move must then
       be played; if nothing is safe we may keep waiting. */
    const busy = shots.length>0 || api.pieces.some(p=>p.moving||p.busy);
    if(busy) quietSince=-1;
    else if(quietSince<0) quietSince=now;
    const stalled = quietSince>=0 && now-quietSince>=12000;
    board.fill(null);
    let moving=0, shields=0, enemyShields=0, elephantN=0;
    const eb={C:false,H:false,E:0,R:false};
    for (const p of api.pieces) {
      if (!p.moving) board[sq(p.x,p.y)]=p;
      if (p.side===side) {
        if(p.moving) {
          if(p.type==='S') moving+=0.5;
          else if(!(p.type==='R'&&palace(p.x,p.y,side)&&ownBond.R)) moving++;
        }
        if(p.type==='A' && !p.moving) shields++;
        if(p.type==='E') elephantN++;
      } else {
        if(p.type==='A' && !p.moving) enemyShields++;
        if(!p.moving && palace(p.x,p.y,enemy)) {
          if(p.type==='C') eb.C=true;
          if(p.type==='R') eb.R=true;
          if(p.type==='H') eb.H=true;
          if(p.type==='E') eb.E=Math.max(eb.E,p.star);
        }
      }
      const old=memory[p.id];
      const resting=!p.moving&&!p.busy&&now>=p.cdEnd;
      let shotEnd=p.busy&&old&&old.busy?old.shotEnd:0;
      if(p.busy&&!(shotEnd>now)) {
        let latest=-BIG;
        for(const sh of shots) if(sh.side===p.side&&(sh.x===p.x||sh.y===p.y)) {
          const start=sh.t1-distance(p,sh)*unit*cfg.types.C.spd/cfg.shotSpeed;
          if(start<=now+40&&start>=(old?old.seen:now-160)-40&&start>latest) {
            latest=start;shotEnd=sh.t1;
          }
        }
      }
      memory[p.id]={rest:resting ? (old&&old.rest>=0?old.rest:now) : -1,
        seen:now,busy:p.busy,shotEnd};
    }
    const per={}, cool={}, ep={}, ec={};
    for(const ty of kinds) {
      const r=api.rate(ty);
      per[ty]=unit*r.spd; cool[ty]=unit*cfg.cdRatio*r.cd;
      const base=cfg.types[eb.H&&ty==='R'?'H':eb.H&&ty==='H'?'R':ty];
      ep[ty]=unit*base.spd; ec[ty]=unit*cfg.cdRatio*base.cd;
    }
    if(eb.E) ep.E=unit*[0,0.70,0.58,0.46][eb.E];
    const val=p=>api.value(p.type,p.star);
    const worth=p=>{
      const base=p.type==='K'?(enemyShields?2400:40000):
        p.type==='A'?1500:p.type==='C'?850:p.type==='S'?70:val(p);
      const pos=p.moving||p, d=palDist(pos.x,pos.y,side);
      return base+('RHC'.includes(p.type)&&d<=2?1000/(d+1):0);
    };
    /* Defending a lead makes every own piece more expensive to expose. */
    const mineValue=p=>p.type==='K'?120000:p.type==='A'?1500:p.type==='S'?45:
      val(p)*(1+defend*0.35);
    const gunN=own.filter(q=>q.type==='C'&&palace((q.moving||q).x,(q.moving||q).y,side)).length;
    const star2=own.filter(q=>q.type==='E'&&q.star===2);
    const star3=own.some(q=>q.type==='E'&&q.star===3);
    const nearEnd=cfg.maxMs-now;
    const e2Plan=!star3&&cfg.maxMov>=2&&nearEnd>8*unit;
    /* Two star-2 elephants can only meet when their squares share the
       mod-3 lattice and the parity of x+y; else no amount of planning helps. */
    const matchE2=(a,b)=>(a.x-b.x)%3===0&&(a.y-b.y)%3===0&&((a.x+a.y-b.x-b.y)&1)===0;
    let myMaterial=0,foeMaterial=pending[enemy].size*100;
    for(const p of own) if(p.type!=='K') myMaterial+=val(p);
    for(const p of foes) if(p.type!=='K') foeMaterial+=val(p);
    myMaterial+=pending[side].size*100;
    const materialLead=myMaterial-foeMaterial;
    const timeFrac=now/((cfg.maxMs||600000)*1.15);
    const protect=materialLead>0&&(timeFrac>0.82||(timeFrac>0.62&&materialLead>=500)||
      (timeFrac>0.42&&materialLead>=1200));

    function occupied(x,y,omit,dead) {
      const p=board[sq(x,y)];
      return p && p.id!==omit && p.id!==dead ? p : null;
    }
    function blockers(ax,ay,bx,by,omit,dead) {
      if(ax!==bx&&ay!==by&&Math.abs(ax-bx)!==Math.abs(ay-by)) return 99;
      const dx=Math.sign(bx-ax),dy=Math.sign(by-ay),n=Math.max(Math.abs(bx-ax),Math.abs(by-ay));
      let count=0;
      for(let j=1;j<n;j++) if(occupied(ax+dx*j,ay+dy*j,omit,dead)) count++;
      return count;
    }
    // Returns actual transit time for an attack, or infinity if geometry blocks it.
    function attack(p,ax,ay,bx,by,rates,direct,omit,dead) {
      const dx=bx-ax,dy=by-ay,xx=Math.abs(dx),yy=Math.abs(dy),ty=p.type;
      if(!xx&&!yy) return BIG;
      if(ty==='R'||ty==='C') {
        if(dx&&dy) return BIG;
        const b=blockers(ax,ay,bx,by,omit,dead);
        if(ty==='R') return b===0?(xx+yy)*rates.R:BIG;
        return b===1||(b===0&&direct)?(xx+yy)*rates.C/cfg.shotSpeed:BIG;
      }
      if(ty==='H') {
        if(xx+yy!==3||Math.min(xx,yy)!==1) return BIG;
        if(occupied(ax+(xx===2?Math.sign(dx):0),ay+(yy===2?Math.sign(dy):0),omit,dead)) return BIG;
        return 2*rates.H;
      }
      if(ty==='E') {
        if(xx!==p.star+1||yy!==xx) return BIG;
        if(p.star===1&&(p.side==='r'?by<5:by>4)) return BIG;
        return blockers(ax,ay,bx,by,omit,dead)===0?xx*rates.E:BIG;
      }
      if(ty==='A') return xx===1&&yy===1&&palace(bx,by,p.side)?rates.A:BIG;
      if(ty==='K') return xx+yy===1&&palace(bx,by,p.side)?rates.K:BIG;
      const f=(p.side==='r'?-1:1)*(p.turned?-1:1), cross=p.turned||(p.side==='r'?ay<=4:ay>=5);
      return (dx===0&&dy===f)||(cross&&yy===0&&xx===1)?rates.S:BIG;
    }
    function ready(f,walking) {
      if(f.moving) return f.moving.t1-now+ec[f.type];
      let r=Math.max(0,f.cdEnd-now);
      if(f.busy) {
        let flight=Math.max(0,memory[f.id].shotEnd-now);
        if(!flight) for(const sh of shots) if(sh.side===enemy) flight=Math.max(flight,sh.t1-now);
        const fast=(f.x===1||f.x===7)&&f.y===(enemy==='r'?7:2);
        return flight+ec.C+(walking?0:cfg.reloadMs/(fast?3:1));
      }
      if(f.type==='C'&&!f.ammo&&!walking) {
        const onPad=(f.x===1||f.x===7)&&f.y===(enemy==='r'?7:2);
        const reload=cfg.reloadMs/(onPad?3:1);
        const m=memory[f.id];
        r+=Math.max(0,reload-(m.rest>=0?now-m.rest:0));
      }
      return r;
    }
    const info=foes.map(f=>({p:f,x:f.moving?f.moving.x:f.x,y:f.moving?f.moving.y:f.y,
      ready:ready(f,false),walkReady:ready(f,true)}));
    // A window can be hit even if the enemy could have reached it earlier and waits.
    function exposure(p,x,y,land,cd,dead) {
      let risk=0, first=BIG, count=0;
      for(const f of info) {
        if(f.p.id===dead) continue;
        let eta=f.ready+attack(f.p,f.x,f.y,x,y,ep,eb.C,p.id,dead);
        // A rook can turn a corner during the king's long landing cooldown.
        // Include the intermediate stop and its cooldown, with both rays clear.
        if(land>0&&p.type==='K'&&f.p.type==='R'&&f.x!==x&&f.y!==y) {
          for(const c of [{x:f.x,y},{x,y:f.y}]) {
            const at=occupied(c.x,c.y,p.id,dead);
            if(at&&at.side===enemy) continue;
            if(blockers(f.x,f.y,c.x,c.y,p.id,dead)===0&&
              blockers(c.x,c.y,x,y,p.id,dead)===0) {
              eta=Math.min(eta,f.ready+(Math.abs(f.x-x)+Math.abs(f.y-y))*ep.R+ec.R);
            }
          }
        }
        // While our destination is empty, a cannon can start an ordinary move
        // there and capture on arrival, even without ammunition or a screen.
        if(land>0&&p.type==='K'&&f.p.type==='C'&&f.walkReady<land&&!board[sq(x,y)]&&
          (f.x===x||f.y===y)&&blockers(f.x,f.y,x,y,p.id,dead)===0&&
          (f.x!==x||f.y!==y)) {
          eta=Math.min(eta,Math.max(land+40,f.walkReady+(Math.abs(f.x-x)+Math.abs(f.y-y))*ep.C));
        }
        const m=f.p.moving;
        if(m&&m.x===x&&m.y===y) {
          const e=m.t1-now;
          if(e>=land-40&&e<=land+cd+pad) eta=Math.min(eta,e);
          if(p.type==='K'&&f.ready<land&&distance(p,m)===1) eta=Math.min(eta,land);
        }
        if(m&&(f.p.type==='R'||f.p.type==='C')) {
          const dx=Math.sign(m.x-f.p.x),dy=Math.sign(m.y-f.p.y);
          const tx=dx?x:m.x,ty=dy?y:m.y;
          const n=(tx-f.p.x)*dx+(ty-f.p.y)*dy;
          if(n>=1&&blockers(f.p.x,f.p.y,tx,ty,p.id,dead)===0) {
            const at=m.t1-now+(n-1)*ep[f.p.type];
            if(tx===x&&ty===y) {
              if(at>=land-40) eta=Math.min(eta,at);
            } else if(!occupied(tx,ty,p.id,dead)) {
              eta=Math.min(eta,at+ec[f.p.type]+attack(f.p,tx,ty,x,y,ep,eb.C,p.id,dead));
            }
          }
        }
        if(m&&f.p.type==='H'&&distance(f.p,m)===1) {
          const dx=m.x-f.p.x,dy=m.y-f.p.y;
          for(const sign of [-1,1]) {
            const tx=f.p.x+2*dx+(dy?sign:0),ty=f.p.y+2*dy+(dx?sign:0);
            if(tx<0||tx>8||ty<0||ty>9) continue;
            const at=m.t1-now+ep.H;
            if(tx===x&&ty===y) {
              if(at>=land-40) eta=Math.min(eta,at);
              if(p.type==='K'&&at+ec.H<land) eta=Math.min(eta,land);
            }
            eta=Math.min(eta,at+ec.H+attack(f.p,tx,ty,x,y,ep,eb.C,p.id,dead));
          }
        }
        if(eta<first) first=eta;
        if(eta<=land+cd+pad) {
          const strength=Math.min(1,Math.max(0.15,(land+cd+pad-eta)/(cd+pad)));
          risk=Math.max(risk,strength); count++;
        }
      }
      for(const sh of shots) if(sh.side===enemy&&sh.x===x&&sh.y===y) {
        const e=sh.t1-now;
        if(e>=land-40&&e<=land+cd+pad) {risk=1;count++;first=Math.min(first,e);}
      }
      return {risk:Math.min(1.5,risk+(count>1?0.12*(count-1):0)),first,count};
    }
    function danger(p) {return exposure(p,p.x,p.y,0,unit*2,-1).first;}
    const kingEta=king.moving?BIG:danger(king);
    const kingPosition=king.moving?king.moving:king;
    /* The base model paid a 180000 bonus to *any* king move, so the royal
       piece shuffled through the whole game, burning a slot and a cooldown.
       Only a real, imminent threat (or a clean capture) justifies moving. */
    const kingUnderFire=!king.moving&&shots.some(s=>s.side===enemy&&s.x===king.x&&s.y===king.y);
    const kingNeedsMove=kingUnderFire||kingEta<Math.max(3*pad,unit*(shields?1.1:1.6));
    let exits=0;
    for(const d of dirs) {
      const x=kingPosition.x+d[0],y=kingPosition.y+d[1];
      if(palace(x,y,side)&&!board[sq(x,y)]) exits++;
    }
    const available=own.filter(p=>!p.moving&&!p.busy&&now>=p.cdEnd&&!p.q);
    let slots=Math.max(0,cfg.maxMov-moving);
    const freeRookReady=ownBond.R&&available.some(p=>p.type==='R'&&palace(p.x,p.y,side));
    if(!available.length||(!slots&&!freeRookReady)) return [];
    if(!enemyShields) {
      horseHops.fill(99);
      const k=targetKing.moving||targetKing;
      let head=0,tail=1;
      hopQueue[0]=sq(k.x,k.y);horseHops[hopQueue[0]]=0;
      while(head<tail) {
        const v=hopQueue[head++],x=v%9,y=(v/9)|0;
        for(const d of horseSteps) {
          const xx=x+d[0],yy=y+d[1];
          if(xx<0||xx>8||yy<0||yy>9) continue;
          const q=sq(xx,yy);
          if(horseHops[q]===99) {horseHops[q]=horseHops[v]+1;hopQueue[tail++]=q;}
        }
      }
    }

    function feature(p,x,y,after) {
      let s=0;
      const ty=p.type;
      if(ty==='C') {
        /* One palace gun buys the direct-fire bond. A second one costs a slot
           and buys nothing; (4,front) is the home elephant meeting square. */
        if(palace(x,y,side)) s+=gunN-(palace(p.x,p.y,side)?1:0)>0?105:590;
        if((x===1||x===7)&&y===(side==='r'?7:2)) s+=45;
        if(x===4&&y===front) s-=560;
      }
      if(ty==='E') {
        if(palace(x,y,side)) s+=p.star===3?420:p.star===1&&cfg.maxMov===1?165:100;
        /* A 1-star parked on a hatch square blocks a free +200 elephant. */
        if(p.star===1&&(x===2||x===6)&&y===home)
          s-=(elephantN<cfg.eMax&&nearEnd>cfg.eSpawnMs+unit)?300:60;
        if(p.star===2&&e2Plan&&y===staging&&(x===1||x===7)) {
          const peer=star2.find(q=>q.id!==p.id), qp=peer&&(peer.moving||peer);
          s+=qp&&qp.y===staging&&qp.x===8-x&&matchE2({x,y},qp)?840:385;
        }
      }
      if(ty==='R'||ty==='H'||ty==='S') {
        s-=palDist(x,y,enemy)*(ty==='S'?28+press*8+frenzy*10:20+press*8+frenzy*10);
        s-=Math.abs(x-4)*3;
        if(ty==='R'&&defend) s-=defend*palDist(x,y,side)*13;
        if(ty!=='S'&&hold) s-=hold*30*Math.max(0,palDist(x,y,side)-3);
        if(!enemyShields&&ty==='H') s-=horseHops[sq(x,y)]*90;
        if(!enemyShields&&ty==='S') s-=distance({x,y},targetKing.moving||targetKing)*60;
        if(ty==='S'&&p.turned) s-=distance({x,y},targetKing.moving||targetKing)*26;
      }
      if(ty==='A'||ty==='K') return s;
      for(const f of info) {
        const a=attack(p,x,y,f.x,f.y,per,ownBond.C||ty==='C'&&palace(x,y,side),p.id,-1);
        if(a>=BIG) continue;
        let v=worth(f.p);
        if(f.p.type==='K') v=enemyShields?600:1600;
        if(f.p.type==='A') v=650;
        const chance=(f.p.cdEnd-now>after+a?1:f.p.moving?0.5:0.35);
        s+=v*chance/(1+a/unit+after/(unit*4));
      }
      return s;
    }

    const actions=[];
    for(const p of available) {
      const ty=p.type,pv=mineValue(p),curDanger=danger(p);
      const flee=curDanger<unit*1.25;
      const clearsKing=ty!=='K'&&!king.moving&&distance(p,king)===1&&exits===0;
      const currentFeature=feature(p,p.x,p.y,0);
      const legal=api.legal(p.id);
      for(const g of legal) {
        const fire=g.kind==='fire'||g.kind==='shoot';
        if(fire&&!p.ammo) continue;
        const victim=board[sq(g.x,g.y)];
        const travel=fire?distance(p,g)*per.C/cfg.shotSpeed:
          ty==='H'?2*per.H:ty==='E'?Math.abs(g.x-p.x)*per.E:
          ty==='R'||ty==='C'?distance(p,g)*per[ty]:per[ty];
        const dead=victim&&victim.side===enemy?victim.id:-1;
        let r=exposure(p,fire?p.x:g.x,fire?p.y:g.y,fire?0:travel,fire?travel+cool.C:cool[ty],fire?-1:dead);
        let score=-32+frenzy*20-travel/unit*(8+defend*7), guaranteed=false, captureScore=0;
        let eventKill=null;
        // First leg is what participates in a reciprocal collision.
        let firstX=g.x,firstY=g.y;
        if(!fire&&(ty==='R'||ty==='C')) {firstX=p.x+Math.sign(g.x-p.x);firstY=p.y+Math.sign(g.y-p.y);}
        if(!fire&&ty==='H') {firstX=p.x+(Math.abs(g.x-p.x)===2?Math.sign(g.x-p.x):0);firstY=p.y+(Math.abs(g.y-p.y)===2?Math.sign(g.y-p.y):0);}
        for(const f of foes) {
          if(!f.moving) continue;
          if(!fire&&cfg.intercept&&f.x===firstX&&f.y===firstY&&f.moving.x===p.x&&f.moving.y===p.y) {
            const start=f.moving.t1-ep[f.type]*(f.type==='E'?f.star+1:1);
            if(cfg.policy==='later'&&now>start+1) eventKill=f;
            else if(cfg.policy==='earlier'||cfg.policy==='both') score-=pv*2;
          }
          if(!fire&&f.moving.x===g.x&&f.moving.y===g.y&&travel>f.moving.t1-now+40&&travel<f.moving.t1-now+ec[f.type]-pad) {
            const final=f.type!=='R'&&f.type!=='C'&&(f.type!=='H'||distance(f,f.moving)>1);
            const reward=worth(f)*(final?1:0.25);
            if(reward>captureScore) {captureScore=reward;guaranteed=final;}
          }
        }
        if(eventKill) {
          captureScore=worth(eventKill)*1.2;guaranteed=true;
          r=exposure(p,g.x,g.y,travel,cool[ty],eventKill.id);
        }
        if(dead>=0) {
          let busyAtArrival=0;
          for(const f of foes) if(f.moving&&f.moving.t1>now+travel+40) {
            if(f.type==='S') busyAtArrival+=0.5;
            else if(!(f.type==='R'&&palace(f.x,f.y,enemy)&&eb.R)) busyAtArrival++;
          }
          guaranteed=now+travel+40<victim.cdEnd || busyAtArrival>=cfg.maxMov-1e-9;
          let probability=guaranteed?1:victim.type==='K'?0.12:victim.type==='A'||victim.type==='E'?0.68:0.20;
          captureScore=Math.max(captureScore,worth(victim)*probability);
        }
        if(protect&&ty!=='K'&&dead>=0&&!guaranteed&&victim.type!=='K'&&!flee) continue;
        // The king must not chase a piece that can thaw, leave, and counterattack.
        if(ty==='K'&&dead>=0&&!guaranteed&&!eventKill) continue;
        score+=captureScore;
        if(fire) {
          const locked=dead>=0&&now+travel+40<victim.cdEnd;
          if(protect&&dead>=0&&!locked&&victim.type!=='K'&&victim.type!=='A') continue;
          if(locked) r=exposure(p,p.x,p.y,0,travel+cool.C,dead);
          score+=35;
          score-=pv*r.risk*(1.25+defend*0.4);
          if(flee&&!locked) score-=pv*0.7;
          actions.push({p,g,score,fire,travel,dead,guaranteed,risk:r.risk,fdelta:0});
          continue;
        }
        score-=pv*r.risk*Math.max(0.8,ty==='K'?4:1.6+defend*0.6+hold*0.45+(protect?2.4:0));
        if(flee) score+=pv*1.4*Math.max(0.15,1-curDanger/(unit*1.5));
        /* A star-2/3 elephant is a walking 520/1300 material lead: getting it
           out of a threatened square is worth more than any positional gain. */
        if(flee&&ty==='E'&&p.star>1) score+=pv*0.8;
        const fdelta=feature(p,g.x,g.y,travel)-currentFeature;
        score+=fdelta;
        /* Sitting on a lead near the adjudication instant is worth more than
           one more speculative advance. Only forced replies still move. */
        if(!flee&&!guaranteed&&ty!=='K'&&(ty!=='E'||p.star>1)) {
          const depth=palDist(g.x,g.y,side);
          score-=hold*(ty==='S'?36:58+20*Math.max(0,travel/unit-1)+15*Math.max(0,depth-2));
          if(holdEnd&&lastContact>0) score-=holdEnd*(ty==='S'?35:70);
        }
        if(ty==='K') {
          if(!kingNeedsMove&&!(guaranteed&&captureScore>300)) continue;
          if(curDanger>2*(per.K+cool.K)+unit&&!captureScore) continue;
          // React before the danger enters the king's full move/cooldown cycle.
          if(r.risk>0.01&&r.first>=curDanger&&curDanger>unit*0.4) continue;
          score+=180000;
          if(curDanger<=unit*0.4) score+=1000000;
          score+=Math.min(4*unit,Math.max(-unit,r.first-travel-cool.K))/unit*12000;
          for(const d of dirs) {
            const x=g.x+d[0],y=g.y+d[1];
            if(palace(x,y,side)&&!occupied(x,y,p.id,dead)) score+=1800;
          }
          score-=distance(g,{x:4,y:home+forward})*1000;
          // A rook's visible destination is its next tile, not its final stop.
          // Moving onto that tile can produce a later, losing reciprocal clash.
          for(const f of foes) if(f.moving&&(f.type==='R'||f.type==='C')&&
            f.moving.x===g.x&&f.moving.y===g.y) score-=500000;
        } else if(ty==='A') {
          if(!flee&&!captureScore) continue;
          if(shields===1) score-=1500;
        } else if(ty==='C'&&!p.ammo&&!flee) {
          // Moving resets the reload; let the gun finish rather than chase its pad.
          score-=180;
        }
        const besideKing=distance(g,kingPosition)===1;
        if(ty!=='K'&&ty!=='A'&&besideKing) score-=exits<=1?1600:180;
        const clearing=clearsKing&&!besideKing;
        if(clearing) score+=kingEta<unit*4?70000:650;
        if(protect&&ty!=='K'&&ty!=='A'&&!clearing) {
          const retreat=palDist(p.x,p.y,side)-palDist(g.x,g.y,side);
          score+=retreat*(180+Math.min(500,materialLead*0.3));
          if(retreat>0&&r.risk<0.05) score+=120;
        }
        // Do not land on a reserved friendly destination.
        let conflict=false;
        for(const q of own) if(q.id!==p.id&&q.moving) {
          const dest=destinations[q.id]||q.moving;
          if(dest.x===g.x&&dest.y===g.y) {conflict=true;break;}
        }
        if(!conflict) actions.push({p,g,score,fire:false,travel,dead,guaranteed,clearing,
          risk:r.risk,fdelta});
      }
    }

    // Pair orders are atomic: two equally long flights into the same empty square.
    if(slots>=2) for(let i=0;i<available.length;i++) {
      const a=available[i]; if(a.type!=='E'||a.star>=3) continue;
      for(let j=i+1;j<available.length;j++) {
        const b=available[j]; if(b.type!=='E'||a.star!==b.star) continue;
        // Issue the outside elephant first: the palace elephant keeps the speed
        // bond active until both commands have captured identical flight times.
        const first=palace(a.x,a.y,side)&&!palace(b.x,b.y,side)?b:a;
        const second=first===a?b:a;
        const la=api.legal(a.id),lb=api.legal(b.id);
        for(const g of la) if(g.kind==='move'&&lb.some(h=>h.kind==='move'&&h.x===g.x&&h.y===g.y)) {
          const duration=(a.star+1)*per.E;
          const bk=sq(b.x,b.y),saved=board[bk];
          board[bk]=null;
          const r=exposure(a,g.x,g.y,duration,2*cool.E,-1);
          board[bk]=saved;
          if(r.risk>0.38) continue;   // never merge into a kill box
          const homeMerge=palace(g.x,g.y,side);
          const score=710+(elephantN>=cfg.eMax?180:0)+a.star*310+(homeMerge?145:0)-
            val(a)*r.risk*(4+hold*2);
          actions.push({p:first,g,score,travel:duration,pair:second,fire:false,
            risk:r.risk,fdelta:0});
        }
      }
    }
    const out=[],used=new Set(),claimed=new Set();
    let kingOrdered=false;
    const reserve=kingNeedsMove&&!king.moving;
    let palaceRLeft=own.filter(p=>p.type==='R'&&!p.moving&&palace(p.x,p.y,side)).length;
    /* ---- 炮架优先，保留非炮棋子的协同选择 ---- */
    const cannons=own.filter(q=>q.type==='C');
    const isScreen=(x,y)=>{
      if(!targetKing) return false;
      for(const c of cannons){
        if(c.y===y&&c.y===targetKing.y&&((x>c.x&&x<targetKing.x)||(x<c.x&&x>targetKing.x))) return true;
        if(c.x===x&&c.x===targetKing.x&&((y>c.y&&y<targetKing.y)||(y<c.y&&y>targetKing.y))) return true;
      }
      return false;
    };
    const filtered=actions.filter(a=>{
      if(a.pair) return true;                  // merges are joint orders
      if(a.p.type==='C') return true;              // 炮随便动
      if(a.p.type==='K') return true;              // 将的安全由原逻辑管
      if(a.dead>=0) return true;                   // 能白吃就吃
      if(isScreen(a.g.x,a.g.y)||isScreen(a.p.x,a.p.y)||a.clearing) return true;
      a.score-=70; // Allow coordinated clearance and defense outside the gun line.
      return true;
    });
    actions.length=0; for(const a of filtered) actions.push(a);

    /* Active variation (RULES v2.1 §七). Both sides have stopped for 12 game
       seconds with nothing in flight: take a safe, position-improving step.
       Never shuttle straight back, never gamble the king, never fire blind.
       If every candidate is unsafe the score stays at -1e9 and we wait. */
    if(stalled) {
      for(const a of actions) {
        if(a.fire||a.p.type==='K'||a.risk>0.15) { a.score=-1e9; continue; }
        let v=240+Math.max(0,a.fdelta)*0.6;
        if(a.p.type==='S') v+=90;
        else if(a.p.type==='A') v+=55;
        else if(a.p.type==='E') v+=20;
        else v-=40;
        if(a.pair) v+=120;
        if(lastVariation&&a.p.id===lastVariation.id) {
          if(a.g.x===lastVariation.from.x&&a.g.y===lastVariation.from.y) v-=1e6;
          else v-=60;
        }
        a.score=v+Math.max(-200,a.score*0.15);
      }
    }

    // Rank only after all branch filters and bonuses have been applied.
    actions.sort((a,b)=>b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    const preferred=Object.create(null);
    for(const a of actions) if(!(a.p.id in preferred)) preferred[a.p.id]=a.fire;
    actions.sort((a,b)=>Number(b.fire&&preferred[b.p.id])-Number(a.fire&&preferred[a.p.id])||
      b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    const floor=stalled?-1e8:0;
    for(const a of actions) {
      if(a.score<=floor||used.has(a.p.id)||claimed.has(sq(a.g.x,a.g.y))) continue;
      if(a.pair&&used.has(a.pair.id)) continue;
      const freeRook=!a.fire&&!a.pair&&a.p.type==='R'&&palace(a.p.x,a.p.y,side)&&
        ownBond.R&&palaceRLeft>0;
      const cost=a.fire?0:a.pair?2:a.p.type==='S'?0.5:freeRook?0:1;
      if(cost>slots+1e-9||(a.fire&&slots<1)) continue;
      if(a.p.type!=='K'&&!a.clearing&&reserve&&!kingOrdered&&slots-cost<1) continue;
      if(a.fire&&out.some(o=>o.x===a.g.x&&o.y===a.g.y)) continue;
      out.push({id:a.p.id,x:a.g.x,y:a.g.y,append:false});
      if(freeRook) palaceRLeft--;
      used.add(a.p.id);
      if(!a.fire) {claimed.add(sq(a.g.x,a.g.y));destinations[a.p.id]={x:a.g.x,y:a.g.y};}
      if(a.p.type==='K') kingOrdered=true;
      if(a.pair) {
        out.push({id:a.pair.id,x:a.g.x,y:a.g.y,append:false});used.add(a.pair.id);
        destinations[a.pair.id]={x:a.g.x,y:a.g.y};
      }
      slots-=cost;
    }
    if(stalled&&out.length) {
      const pick=out.find(o=>{const q=own.find(p=>p.id===o.id);return q&&q.type!=='C';})||out[0];
      const q=own.find(p=>p.id===pick.id);
      if(q) lastVariation={id:pick.id,from:{x:q.x,y:q.y},to:{x:pick.x,y:pick.y},t:now};
    }
    // Guns must be issued before movement fills the last slot (pump checks the cap).
    out.sort((a,b)=>(own.find(p=>p.id===b.id).type==='C'&&board[sq(b.x,b.y)]?1:0)-
      (own.find(p=>p.id===a.id).type==='C'&&board[sq(a.x,a.y)]?1:0));
    return out;
  }};
};


