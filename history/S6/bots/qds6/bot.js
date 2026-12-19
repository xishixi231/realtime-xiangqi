/* ============================================================================
   这是你的程序。程序部分只改这一个文件；作品说明填写在同目录的 meta.json。
   这是赛季 6 统一基模（hg），可以直接在本文件上改。

   跑一下看看：
     node clock.js
    node runner/cli.js check --bot bots/submissions/qds6/bot.js

   想看它和别人打：
     node runner/cli.js spar --bot bots/submissions/qds6/bot.js --games 6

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
  /* lastContact: last time any piece vanished (capture/merge). It anchors the
     engine's no-capture draw clock, which decides when material adjudication hits. */
  let lastContact = 0, prevLive = new Set(), quietSince = -1;
  const sq = (x,y) => y*9+x;
  const distance = (a,b) => Math.abs(a.x-b.x)+Math.abs(a.y-b.y);
  const palace = (x,y,s) => x>=3 && x<=5 && (s==='r' ? y>=7 : y<=2);
  const palDist = (x,y,s) => Math.max(3-x,0,x-5)+Math.max(s==='r'?7-y:y-2,0);
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  const horseSteps=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops=new Uint8Array(90), hopQueue=new Uint8Array(90);

  return { interval: 120, onTurn(api) {
    const now=api.t, cfg=api.cfg, unit=cfg.moveMs, pad=160;
    /* A single movement slot turns every long order into a board-wide tempo
       lock; upper-half league data: maxMov=1 games were 3W-21L. Under tight
       slots only short, immediate actions earn their occupancy. */
    const tight=cfg.maxMov<1.5;
    const shots=api.shots||[];
    const own=api.mine(), foes=api.foes(), ownBond=api.bonds();
    const present=new Set();
    for(const p of api.pieces) {present.add(p.id);known.set(p.id,{type:p.type,side:p.side});}
    for(const id of prevLive) if(!present.has(id)) {lastContact=now;break;}
    prevLive=present;
    const boardQuiet=!shots.length&&api.pieces.every(q=>!q.moving&&!q.busy);
    if(!boardQuiet) quietSince=-1; else if(quietSince<0) quietSince=now;
    for(const s of [side,enemy]) for(const id of pending[s]) if(present.has(id)) pending[s].delete(id);
    for(const [id,rec] of known) if(rec.type==='S'&&!present.has(id)) pending[rec.side].add(id);
    const king=own.find(p=>p.type==='K'), targetKing=foes.find(p=>p.type==='K');
    if (!king || !targetKing) return [];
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
        p.type==='A'?1500:p.type==='C'?850:
        p.type==='S'?70+27*Math.min(3,p.revives||0):val(p);
      const pos=p.moving||p, d=palDist(pos.x,pos.y,side);
      return base+('RHC'.includes(p.type)&&d<=2?1000/(d+1):0);
    };
    const mineValue=p=>p.type==='K'?120000:p.type==='A'?1500:
      p.type==='S'?55+18*Math.min(3,p.revives||0):
      p.type==='E'&&p.star===1?150:val(p);
    let myMaterial=0,foeMaterial=pending[enemy].size*100;
    for(const p of own) if(p.type!=='K') myMaterial+=val(p);
    for(const p of foes) if(p.type!=='K') foeMaterial+=val(p);
    myMaterial+=pending[side].size*100;
    const materialLead=myMaterial-foeMaterial;
    /* The engine ends a quiet game after drawMs without a capture; match.js then
       awards the material lead. So when ahead we time the quiet, when behind we
       must force contact before that deadline. */
    const enemyE=foes.filter(p=>p.type==='E').length;
    const finishBy=Math.min(cfg.maxMs||600000,(lastContact||0)+cfg.drawMs);
    const clampv=(v,lo,hi)=>v<lo?lo:v>hi?hi:v;
    const defend=clampv((materialLead-200)/900,0,1);
    const press=clampv((280-materialLead)/800,0,1);
    const hold=clampv((materialLead-Math.max(0,cfg.eMax-enemyE)*200-420)/700,0,1);
    const holdEnd=materialLead>0?clampv(1-(finishBy-now)/Math.max(5000,unit*4),0,1):0;
    const frenzy=materialLead<0?clampv(1-(finishBy-now)/Math.max(12000,unit*9),0,1):0;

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
    /* Can this enemy piece step to (tx,ty) in one leg? Used to detect the
       reciprocal-swap clash: it leaves later than us, so under policy 'later'
       it wins the collision and our piece dies. */
    function canOneLeg(f,tx,ty,omit) {
      if(tx<0||tx>8||ty<0||ty>9) return false;
      const dx=tx-f.x,dy=ty-f.y,xx=Math.abs(dx),yy=Math.abs(dy);
      if(!xx&&!yy) return false;
      if(f.type==='R'||f.type==='C') {
        if(dx&&dy) return false;
        if(occupied(tx,ty,omit,-1)) return false;
        return blockers(f.x,f.y,tx,ty,omit,-1)===0;
      }
      if(f.type==='H') {
        if(xx+yy!==3||Math.min(xx,yy)!==1) return false;
        const lx=xx===2?f.x+Math.sign(dx):f.x, ly=yy===2?f.y+Math.sign(dy):f.y;
        return !occupied(lx,ly,omit,-1)&&!occupied(tx,ty,omit,-1);
      }
      if(f.type==='A') return xx===1&&yy===1&&palace(tx,ty,f.side)&&!occupied(tx,ty,omit,-1);
      if(f.type==='K') return xx+yy===1&&palace(tx,ty,f.side)&&!occupied(tx,ty,omit,-1);
      if(f.type==='S') {
        const d=f.turned?(f.side==='r'?1:-1):(f.side==='r'?-1:1);
        const cross=f.turned||(f.side==='r'?f.y<=4:f.y>=5);
        return ((dx===0&&dy===d)||(cross&&yy===0&&xx===1))&&!occupied(tx,ty,omit,-1);
      }
      return false;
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
          /* Any arrival inside the landing-cooldown window is a real capture,
             not a fraction of one. Tapering this let pieces land in danger. */
          risk=Math.max(risk,1); count++;
        }
      }
      for(const sh of shots) if(sh.side===enemy&&sh.x===x&&sh.y===y) {
        const e=sh.t1-now;
        if(e>=land-40&&e<=land+cd+pad) {risk=1;count++;first=Math.min(first,e);}
      }
      return {risk:Math.min(1.5,risk+(count>1?0.12*(count-1):0)),first,count};
    }
    function danger(p) {return exposure(p,p.x,p.y,0,unit*2,-1).first;}
    /* Time until an already-committed enemy action reaches this square:
       a flying shell, or a piece whose published destination is here. */
    function incoming(p) {
      let first=BIG;
      for(const sh of shots) if(sh.side===enemy&&sh.x===p.x&&sh.y===p.y) first=Math.min(first,sh.t1-now);
      for(const f of foes) if(f.moving&&f.moving.x===p.x&&f.moving.y===p.y) first=Math.min(first,f.moving.t1-now);
      return first;
    }
    function nearestFoe(a) {
      let m=BIG;
      for(const f of foes) {const q=f.moving||f,d=distance(q,a); if(d<m) m=d;}
      return m;
    }
    const kingPosition=king.moving?king.moving:king;
    const kingEta=king.moving?BIG:danger(king);
    const kingReady=king.moving?Math.max(0,king.moving.t1-now)+cool.K:Math.max(0,king.cdEnd-now);
    /* Forecast the entire next escape cycle, not just the current tick:
       a threat that arrives while the king is still cooling is already fatal. */
    const kingForecast=exposure(king,kingPosition.x,kingPosition.y,
      king.moving?Math.max(40,king.moving.t1-now):40,
      Math.max(cool.K,kingReady),-1).first;
    let exits=0;
    for(const d of dirs) {
      const x=kingPosition.x+d[0],y=kingPosition.y+d[1];
      if(palace(x,y,side)&&!board[sq(x,y)]) exits++;
    }
    const available=own.filter(p=>!p.moving&&!p.busy&&now>=p.cdEnd&&!p.q);
    let slots=Math.max(0,cfg.maxMov-moving);
    const freeRookReady=ownBond.R&&available.some(p=>p.type==='R'&&palace(p.x,p.y,side)&&
      own.some(q=>q.id!==p.id&&q.type==='R'&&!q.moving&&palace(q.x,q.y,side)));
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
        /* Pad reload is x3 and the pads sit off the palace files where enemy
           direct-fire cannons aim. Keep guns cheap to reposition, alive, and
           reloading; the direct-fire bond is a bonus, not a reason to sit
           in a known firing lane. */
        if(palace(x,y,side)) s+=ownBond.C?120:150;
        if((x===1||x===7)&&y===(side==='r'?7:2)) s+=140;
      }
      if(ty==='E') {
        /* Elephant economy: an empty home square ticks a free 12s spawn, and
           every spawned elephant is adjudication material. Never park a 1-star
           elephant on a home square while spawn slots are open. */
        const spawnHome=(x===2||x===6)&&y===home;
        if(palace(x,y,side)) s+=110;
        if(p.star===1) {
          if(spawnHome&&elephantN<cfg.eMax) s-=tight?60:700;
          else if(!spawnHome) s+=tight?10:60;
        } else {
          s+=(palDist(p.x,p.y,side)-palDist(x,y,side))*30;
          if(side==='r'?y<=4:y>=5) s+=120;
        }
      }
      if(ty==='R'||ty==='H'||ty==='S') {
        s-=palDist(x,y,enemy)*(ty==='S'?28:20);
        s-=Math.abs(x-4)*3;
        if(!enemyShields&&ty==='H') s-=horseHops[sq(x,y)]*90;
        if(!enemyShields&&ty==='S') s-=distance({x,y},targetKing.moving||targetKing)*60;
      }
      if(ty==='A'||ty==='K') return s;
      for(const f of info) {
        const a=attack(p,x,y,f.x,f.y,per,ownBond.C||ty==='C'&&palace(x,y,side),p.id,-1);
        if(a>=BIG) continue;
        let v=worth(f.p);
        if(f.p.type==='K') v=enemyShields?900:4000;
        if(f.p.type==='A') v=650;
        const chance=(f.p.cdEnd-now>after+a?1:f.p.moving?0.5:0.35);
        s+=v*chance/(1+a/unit+after/(unit*4));
      }
      return s;
    }

    const actions=[];
    for(const p of available) {
      const ty=p.type,pv=mineValue(p),curDanger=danger(p);
      const hard=incoming(p);
      const valuable=ty==='C'||ty==='R'||ty==='H';
      /* Any shell already aimed at this square will land unless we leave:
         moving vacates the square immediately, so a committed shot is a
         nearly free dodge trigger for every valuable static piece.
         With one slot, a loaded gun with a clear line is already lethal
         (upper-half maxMov=1 losses were mostly direct-fire snipes), so
         guns and rooks dodge pre-aimed lines there too. */
      const flee=curDanger<unit*((tight&&(ty==='C'||ty==='R'))?1.8:0.45)||hard<unit*0.5||
        (hard<BIG&&(valuable||ty==='A'||(ty==='E'&&p.star>1)));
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
        let score=-32-travel/unit*8, guaranteed=false, captureScore=0;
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
        }
        if(dead>=0) {
          let busyAtArrival=0;
          for(const f of foes) if(f.moving&&f.moving.t1>now+travel+40) {
            if(f.type==='S') busyAtArrival+=0.5;
            else if(!(f.type==='R'&&palace(f.x,f.y,enemy)&&eb.R)) busyAtArrival++;
          }
          /* Walking-ready: a target that is airborne lands, cools down, and
             only then can run; a reloading cannon cannot shoot while walking. */
          guaranteed=travel+80<ready(victim,true)||busyAtArrival>=cfg.maxMov-1e-9;
          /* A ready target can still step away, but most bots do not dodge a
             shell they only see in flight; 30% keeps guns busy on real value. */
          let probability=guaranteed?1:victim.type==='K'?0.12:victim.type==='A'||victim.type==='E'?0.68:0.30;
          captureScore=Math.max(captureScore,worth(victim)*probability);
        }
        /* Reciprocal swap: an adjacent defender that starts later than our
           final leg can step into our previous square, collide, and win under
           the 'later' policy. Treat that as a lost piece, not a capture. */
        let counterSwap=false;
        if(!fire&&cfg.intercept&&dead>=0&&!eventKill&&cfg.policy!=='both') {
          const wait=ready(victim,true);
          const lastLegStart=Math.max(0,travel-per[ty]);
          const backX=(ty==='R'||ty==='C')?g.x-Math.sign(g.x-p.x):ty==='H'?firstX:p.x;
          const backY=(ty==='R'||ty==='C')?g.y-Math.sign(g.y-p.y):ty==='H'?firstY:p.y;
          const laterStarts=cfg.policy==='later'?wait+60>=lastLegStart:wait+60<=lastLegStart;
          if(laterStarts&&canOneLeg(victim,backX,backY,p.id)) counterSwap=true;
        }
        if(counterSwap) {guaranteed=false;captureScore=0;}
        let r=exposure(p,fire?p.x:g.x,fire?p.y:g.y,fire?0:travel,
          fire?travel+cool.C:cool[ty],eventKill?eventKill.id:guaranteed?dead:-1);
        if(eventKill&&ty==='H') r=exposure(p,firstX,firstY,per.H,cool.H,eventKill.id);
        if(counterSwap) r.risk=Math.max(r.risk,1.1);
        if(defend>0.45&&ty!=='K'&&dead>=0&&!guaranteed&&victim.type!=='K'&&!flee) continue;
        // The king must not chase a piece that can thaw, leave, and counterattack.
        if(ty==='K'&&dead>=0&&!guaranteed&&!eventKill) continue;
        score+=captureScore;
        if(fire) {
          const locked=dead>=0&&travel+80<ready(victim,true);
          if(defend>0.55&&dead>=0&&!locked&&victim.type!=='K'&&victim.type!=='A') continue;
          if(locked) r=exposure(p,p.x,p.y,0,travel+cool.C,dead);
          score+=35;
          score-=pv*r.risk*1.25;
          if(flee&&!locked) score-=pv*0.7;
          if(press>0.02) score+=pv*press*0.25;
          actions.push({p,g,score,fire,travel,dead,guaranteed});
          continue;
        }
        score-=pv*r.risk*(ty==='K'?4:1.55+defend*2.2-press*0.55);
        if(counterSwap) score-=pv*0.6;
        if(flee) score+=pv*(tight?2.6:1.4)*Math.max(0.15,1-Math.min(hard,curDanger)/(unit*1.5));
        score+=feature(p,g.x,g.y,travel)-currentFeature;
        if(tight){
          /* Non-capture flights hold the only slot; charge them by duration. */
          if(dead<0&&ty!=='S') score-=travel/unit*(ty==='E'?120:55);
          if(ty==='S'&&dead<0) score+=35;
        }
        if(ty==='K') {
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
        if(ty!=='K'&&ty!=='A'&&!clearing) {
          if(defend>0.01) {
            const retreat=palDist(p.x,p.y,side)-palDist(g.x,g.y,side);
            score+=retreat*(140+defend*260);
            if(retreat>0&&r.risk<0.05) score+=80;
          }
          /* Ahead near the adjudication deadline: do not walk into contact. */
          if(holdEnd>0&&hold>0&&dead<0&&nearestFoe(g)<nearestFoe(p))
            score-=holdEnd*hold*(ty==='S'?55:140);
          if(frenzy>0.02&&dead>=0) score+=captureScore*frenzy*0.5;
        }
        // Do not land on a reserved friendly destination.
        let conflict=false;
        for(const q of own) if(q.id!==p.id&&q.moving) {
          const dest=destinations[q.id]||q.moving;
          if(dest.x===g.x&&dest.y===g.y) {conflict=true;break;}
        }
        if(!conflict) actions.push({p,g,score,fire:false,travel,dead,guaranteed,clearing,risk:r.risk,escape:flee});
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
          if(r.risk>0.35) continue;
          const score=1100+(elephantN>=cfg.eMax?300:0)+a.star*180-val(a)*r.risk*3;
          actions.push({p:first,g,score,travel:duration,pair:second,fire:false});
        }
      }
    }
    const out=[],used=new Set(),claimed=new Set();
    let kingOrdered=false;
    const reserve=!king.moving&&kingForecast<kingReady+per.K+cool.K+unit;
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
      if(a.p.type==='C') return true;              // 炮随便动
      if(a.p.type==='K') return true;              // 将的安全由原逻辑管
      if(a.dead>=0) return true;                   // 能白吃就吃
      if(isScreen(a.g.x,a.g.y)||isScreen(a.p.x,a.p.y)||a.clearing) return true;
      a.score-=70; // Allow coordinated clearance and defense outside the gun line.
      return true;
    });
    actions.length=0; for(const a of filtered) actions.push(a);

    /* ---- Elephant school ----
       The initial pair merges at the school square; spawned 1-star elephants
       must stage where a future pair merge is reachable, and a 2-star elephant
       parked on the school square has to step forward to free it.
       With one movement slot the school's long elephant flights cost more
       tempo than the spawns are worth, so it is disabled. */
    const school={x:4,y:home+2*forward};
    const stage=[{x:2,y:home+4*forward},{x:6,y:home+4*forward}];
    const idleE1=own.filter(q=>q.type==='E'&&q.star===1&&!q.moving&&now>=q.cdEnd&&!q.q).length;
    const schoolHolder=board[sq(school.x,school.y)];
    if(!tight) for(const a of actions) {
      if(a.p.type!=='E'||a.fire||a.pair) continue;
      if(a.p.star===1) {
        if(a.g.x===school.x&&a.g.y===school.y) a.score-=180;
        for(const st of stage) if(a.g.x===st.x&&a.g.y===st.y) a.score+=260;
        if(a.g.x===2||a.g.x===6) if(a.g.y===school.y) a.score+=40;
      } else {
        if(schoolHolder&&schoolHolder.id===a.p.id&&idleE1>=2&&a.risk<0.5) a.score+=900;
        if(a.p.star>=2&&a.risk<0.45) a.score+=70;
      }
    }

    // Rank only after all branch filters and bonuses have been applied.
    actions.sort((a,b)=>b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    const preferred=Object.create(null);
    for(const a of actions) if(!(a.p.id in preferred)) preferred[a.p.id]=a.fire;
    actions.sort((a,b)=>Number(b.fire&&preferred[b.p.id])-Number(a.fire&&preferred[a.p.id])||
      b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    for(const a of actions) {
      /* With one slot an idle board is a losing board: let threatened pieces
         take a slightly negative but safe escape rather than eat the shot. */
      if((a.score<=0&&!(tight&&a.escape&&(a.risk||0)<0.5))||
        used.has(a.p.id)||claimed.has(sq(a.g.x,a.g.y))) continue;
      if(a.pair&&used.has(a.pair.id)) continue;
      /* The engine only frees a palace rook from the slot cap when another
         friendly rook still stands in the palace at launch time. */
      const freeRook=!a.fire&&!a.pair&&a.p.type==='R'&&palace(a.p.x,a.p.y,side)&&ownBond.R&&
        own.some(q=>q.id!==a.p.id&&q.type==='R'&&!q.moving&&palace(q.x,q.y,side));
      const cost=a.fire?0:a.pair?2:a.p.type==='S'?0.5:freeRook?0:1;
      if(cost>slots+1e-9||(a.fire&&slots<1)) continue;
      if(a.p.type!=='K'&&!a.clearing&&reserve&&!kingOrdered&&slots-cost<1&&
        a.travel+pad>=Math.max(kingReady,kingForecast-240)) continue;
      /* Do not take the last slot from an idle piece that is about to be hit
         and can still step away in time. */
      if(cost>0&&slots-cost<1&&own.some(q=>q.id!==a.p.id&&!used.has(q.id)&&!q.moving&&!q.q&&
        now>=q.cdEnd&&'RHCA'.includes(q.type)&&
        incoming(q)<a.travel+240&&Math.max(0,q.cdEnd-now)+160<incoming(q)&&
        api.legal(q.id).some(h=>h.kind==='move'))) continue;
      if(a.fire&&out.some(o=>o.x===a.g.x&&o.y===a.g.y)) continue;
      out.push({id:a.p.id,x:a.g.x,y:a.g.y,append:false});
      used.add(a.p.id);
      if(!a.fire) {claimed.add(sq(a.g.x,a.g.y));destinations[a.p.id]={x:a.g.x,y:a.g.y};}
      if(a.p.type==='K') kingOrdered=true;
      if(a.pair) {
        out.push({id:a.pair.id,x:a.g.x,y:a.g.y,append:false});used.add(a.pair.id);
        destinations[a.pair.id]={x:a.g.x,y:a.g.y};
      }
      slots-=cost;
    }
    /* v2.1 active-repositioning duty: after 12s with nothing in flight from
       either side, the rules require a safe improving move if one exists.
       Pick the least risky move that actually gains ground (no shuffling). */
    if(!out.length&&boardQuiet&&quietSince>=0&&now-quietSince>=11500) {
      let best=null;
      for(const p of available) {
        if(p.type==='K') continue;
        const foeNow=nearestFoe(p);
        const legal=api.legal(p.id);
        for(const g of legal) {
          if(g.kind!=='move'&&g.kind!=='cap') continue;
          const travel=p.type==='H'?2*per.H:p.type==='E'?Math.abs(g.x-p.x)*per.E:
            (p.type==='R'||p.type==='C')?distance(p,g)*per[p.type]:per[p.type];
          const rr=exposure(p,g.x,g.y,travel,cool[p.type],-1);
          if(rr.risk>0.45) continue;
          let s=(foeNow-nearestFoe(g))*100-rr.risk*200;
          if(p.type==='S') {
            const fwd=p.turned?(side==='r'?1:-1):(side==='r'?-1:1);
            if(Math.sign(g.y-p.y)===fwd) s+=90;
            if(!p.turned&&(side==='r'?p.y>4:p.y<5)&&(side==='r'?g.y<=4:g.y>=5)) s+=120;
          }
          if(s<=0) continue;
          if(!best||s>best.s) best={p,g,s};
        }
      }
      if(best) out.push({id:best.p.id,x:best.g.x,y:best.g.y,append:false});
    }
    // Guns must be issued before movement fills the last slot (pump checks the cap).
    out.sort((a,b)=>(own.find(p=>p.id===b.id).type==='C'&&board[sq(b.x,b.y)]?1:0)-
      (own.find(p=>p.id===a.id).type==='C'&&board[sq(a.x,a.y)]?1:0));
    return out;
  }};
};


