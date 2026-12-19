/* 6.2astra | Elephant economy and timed counterplay.
 * Based on the public elephant window scheduler, balance revision 2026-11-18.
 * All internal time offsets below are relative to the current game snapshot. */
module.exports = function windowBot(ctx) {
  const side = ctx.side, enemy = side === 'r' ? 'b' : 'r';
  const home = side === 'r' ? 9 : 0, forward = side === 'r' ? -1 : 1;
  const kinds = ['R','H','C','E','A','K','S'];
  const memory = Object.create(null), destinations = Object.create(null);
  const board = new Array(90).fill(null);
  const {abs,min,max,sign,pow}=Math;
  const rays=new Array(8100);
  for(let k=0;k<90;k++) {
    rays[k*90+k]=[];
    for(const dx of [-1,0,1]) for(const dy of [-1,0,1]) if(dx||dy) {
      let x=k%9+dx,y=(k/9|0)+dy; const path=[];
      while(x>=0&&x<=8&&y>=0&&y<=9) {
        const dst=y*9+x;rays[k*90+dst]=path.slice();path.push(dst);x+=dx;y+=dy;
      }
    }
  }
  const BIG = 1e12;
  const sq = (x,y) => y*9+x;
  const distance = (a,b) => abs(a.x-b.x)+abs(a.y-b.y);
  const palace = (x,y,s) => x>=3 && x<=5 && (s==='r' ? y>=7 : y<=2);
  const palDist = (x,y,s) => max(3-x,0,x-5)+max(s==='r'?7-y:y-2,0);
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  const horseSteps=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops=new Uint8Array(90), hopQueue=new Uint8Array(90);

  // Square sequences for each elephant jump. The geometry never changes.
  const elephantPaths=Array.from({length:4},()=>Array.from({length:90},()=>[]));
  for(let star=1;star<=3;star++) for(let origin=0;origin<90;origin++) {
    for(const dx of [-1,1]) for(const dy of [-1,1]) {
      const x=origin%9+dx*(star+1),y=(origin/9|0)+dy*(star+1);
      if(x<0||x>8||y<0||y>9||star===1&&(side==='r'?y<5:y>4)) continue;
      const path=[];
      for(let i=1;i<=star+1;i++) path.push(origin+i*(dx+9*dy));
      elephantPaths[star][origin].push(path);
    }
  }
  let nextFarmRead=0, lastFarmPlan=null;
  function planSchool(api,cfg,school,actions) {
    let bestPlan=null;
    const fixed=new Uint8Array(90);
    for(const q of api.pieces) if(q.type!=='E'||q.side!==side) {
      const g=q.moving||q; fixed[sq(g.x,g.y)]=1;
    }
    const houses=[sq(2,home),sq(6,home)], values=[0,200,520,1200];
    const root=school.map(p=>p.star*90+sq(p.x,p.y));
    const realValue=root.reduce((sum,code)=>sum+values[code/90|0],0);
    const startMoves=actions.filter(a=>a.p.type==='E' && !a.stand && a.g.kind==='move' &&
      a.risk<0.52 && a.score>-BIG/2);
    let bestScore=75;
    let frontier=[{units:root, value:realValue, score:0, first:null}];
    let visits=0;
    search: for(let depth=0;depth<4 && frontier.length;depth++) {
      const next=new Map();
      for(const node of frontier) {
        const units=node.units, busy=fixed.slice(), options=[];
        for(const code of units) busy[code%90]=1;
        for(let i=0;i<units.length;i++) {
          const code=units[i],star=code/90|0;
          for(const path of elephantPaths[star][code%90]) {
            if(path.some(k=>busy[k])) continue;
            const dst=path[path.length-1];
            options.push({i,j:-1,star,dst});
            if(star<3) for(let j=0;j<i;j++) {
              if((units[j]/90|0)!==star) continue;
              if(elephantPaths[star][units[j]%90].some(q=>q[q.length-1]===dst&&!q.some(k=>busy[k])))
                options.push({i,j,star,dst});
            }
          }
        }
        for(const o of options) {
          if(++visits>170) break search;
          let first=node.first;
          if(!depth) {
            const id=school[o.i].id, mate=o.j<0?-1:school[o.j].id;
            first=startMoves.find(a=>sq(a.g.x,a.g.y)===o.dst && (mate<0?
              !a.pair&&a.p.id===id:a.pair&&((a.p.id===id&&a.pair.id===mate)||(a.p.id===mate&&a.pair.id===id))));
            if(!first) continue;
          }
          const after=units.slice(); after[o.i]=(o.star+Number(o.j>=0))*90+o.dst;
          if(o.j>=0) after.splice(o.j,1);
          let newValue=node.value+(o.j>=0?values[o.star+1]-2*values[o.star]:0);
          for(const h of houses) if(after.length<cfg.eMax && !fixed[h] && !after.some(q=>q%90===h)){
            after.push(90+h);newValue+=values[1];
          }
          const gain=newValue-node.value;
          const stepCost=35+(o.star+1)*7+(o.j>=0?16:0);
          const score=node.score+(gain-stepCost)/pow(1.48,depth)-
            (!depth?first.risk*values[o.star+Number(o.j>=0)]*1.4:0);
          if(score>bestScore) {
            bestScore=score;
            bestPlan={id:first.p.id, mate:first.pair?first.pair.id:-1,
              x:first.g.x,y:first.g.y,score};
          }
          if(depth===3) continue;
          const key=after.sort((a,b)=>a-b).join(',');
          const seen=next.get(key);
          if(!seen||score>seen.score) next.set(key,{units:after,value:newValue,score,first});
        }
      }
      frontier=[...next.values()].sort((a,b)=>b.score-a.score).slice(0,4);
    }
    return bestPlan;
  }
  let quietKey='', quietUntil=0, lastWasEmpty=false;
  let previousRoster='', lastExchange=0;
  return { interval: 120, onTurn(api) {
    const now=api.t, cfg=api.cfg, unit=cfg.moveMs, pad=160;
    const shots=api.shots||[];
    const own=api.mine(), foes=api.foes(), ownBond=api.bonds();
    const king=own.find(p=>p.type==='K'), targetKing=foes.find(p=>p.type==='K');
    if (!king || !targetKing) return [];
    // Fire before scarce launch slots fill. Then see the first enemy
    // commitments before choosing which pieces will occupy our slots.
    if(now===0) {
      if(cfg.maxMov>2) return [];
      const volley=[];
      for(const gun of own) if(gun.type==='C' && gun.ammo) {
        for(const g of api.legal(gun.id)) if(g.kind==='fire' && api.at(g.x,g.y)?.type==='H') {
          volley.push({id:gun.id,x:g.x,y:g.y,append:false}); break;
        }
      }
      return volley;
    }
    // A settled board will give exactly the same choices until a cooldown,
    // reload, birth, attack or the stagnation threshold changes.
    const quiet=!shots.length && api.pieces.every(q=>!q.moving && !q.busy && now>=q.cdEnd);
    let fingerprint='';
    if(quiet) {
      for(const q of api.pieces) fingerprint+=q.id+':'+sq(q.x,q.y)+':'+q.star+Number(q.ammo)+'|';
      if(lastWasEmpty && fingerprint===quietKey && now<quietUntil) return [];
    }
    lastWasEmpty=false;
    board.fill(null);
    let moving=0, foeMoving=0, shields=0, enemyShields=0, elephantN=0;
    const eb={C:false,H:false,E:0};
    for (const p of api.pieces) {
      if (!p.moving) board[sq(p.x,p.y)]=p;
      if (p.side===side) {
        if(p.moving) moving+=p.type==='S'?0.5:1;
        if(p.type==='A' && !p.moving) shields++;
        if(p.type==='E') elephantN++;
      } else {
        if(p.moving) foeMoving+=p.type==='S'?0.5:1;
        if(p.type==='A' && !p.moving) enemyShields++;
        if(!p.moving && palace(p.x,p.y,enemy)) {
          if(p.type==='C') eb.C=true;
          if(p.type==='H') eb.H=true;
          if(p.type==='E') eb.E=max(eb.E,p.star);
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
    const kingLoc=king.moving||king;
    const worth=p=>{
      const base=p.type==='K'?(enemyShields?2400:40000):
        p.type==='A'?(enemyShields===1?680:430):p.type==='C'?1100:p.type==='S'?70:val(p);
      const pos=p.moving||p, d=palDist(pos.x,pos.y,side);
      const royalDistance=distance(pos,kingLoc);
      const intruder='RHC'.includes(p.type) || p.type==='E'&&p.star>1;
      const guard=intruder&&d<=2?1200/(d+1)+1300/max(1,royalDistance):0;
      return base+guard;
    };
    const mineValue=p=>p.type==='K'?120000:p.type==='A'?(shields===1?900:600):p.type==='C'?850:p.type==='S'?55:val(p);

    const school=own.filter(p=>p.type==='E');
    const centerY=home+2*forward, hatch=sq(4,centerY);
    const homeSquare=(x,y)=>y===home&&(x===2||x===6);
    const originalPair=school.filter(p=>p.star===1&&homeSquare(p.x,p.y)&&!p.moving);
    const homePair=originalPair.length===2;
    // Soldiers revive at full adjudication value on both sides. A material
    // deadlock calls for a pawn probe before the no-capture clock expires.
    let balance=0;
    const roster=[];
    for(const q of api.pieces) {
      if(q.type!=='K'&&q.type!=='S') balance+=(q.side===side?1:-1)*val(q);
      roster.push(q.id);
    }
    const rosterKey=roster.join(',');
    if(rosterKey!==previousRoster){lastExchange=now;previousRoster=rosterKey;}
    const stalled=(now-lastExchange)/cfg.drawMs;
    const probe=balance<0 && (stalled>0.35 || balance< -300&&now>unit*6 ||
      cfg.maxMs-now<unit*12);
    function occupied(x,y,omit,dead) {
      const p=board[sq(x,y)];
      return p && p.id!==omit && p.id!==dead ? p : null;
    }
    function blockers(ax,ay,bx,by,omit,dead) {
      const path=rays[sq(ax,ay)*90+sq(bx,by)];
      if(!path) return 99;
      let count=0;
      for(let i=0;i<path.length;i++) {
        const q=board[path[i]]; if(q&&q.id!==omit&&q.id!==dead) count++;
      }
      return count;
    }
    // Returns actual transit time for an attack, or infinity if geometry blocks it.
    function attack(p,ax,ay,bx,by,rates,direct,omit,dead) {
      const dx=bx-ax,dy=by-ay,xx=abs(dx),yy=abs(dy),ty=p.type;
      if(!xx&&!yy) return BIG;
      if(ty==='R'||ty==='C') {
        if(dx&&dy) return BIG;
        const b=blockers(ax,ay,bx,by,omit,dead);
        if(ty==='R') return b===0?(xx+yy)*rates.R:BIG;
        return b===1||(b===0&&direct)?(xx+yy)*rates.C/cfg.shotSpeed:BIG;
      }
      if(ty==='H') {
        if(xx+yy!==3||min(xx,yy)!==1) return BIG;
        if(occupied(ax+(xx===2?sign(dx):0),ay+(yy===2?sign(dy):0),omit,dead)) return BIG;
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
      if(f.moving) return f.moving.t1-now+ec[f.type]+(f.type==='C'&&!walking&&!f.ammo?cfg.reloadMs:0);
      let r=max(0,f.cdEnd-now);
      if(f.busy) {
        let flight=max(0,memory[f.id].shotEnd-now);
        if(!flight) for(const sh of shots) if(sh.side===enemy) flight=max(flight,sh.t1-now);
        const fast=(f.x===1||f.x===7)&&f.y===(enemy==='r'?7:2);
        return flight+ec.C+(walking?0:cfg.reloadMs/(fast?3:1));
      }
      if(f.type==='C'&&!f.ammo&&!walking) {
        const onPad=(f.x===1||f.x===7)&&f.y===(enemy==='r'?7:2);
        const reload=cfg.reloadMs/(onPad?3:1);
        const m=memory[f.id];
        r+=max(0,reload-(m.rest>=0?now-m.rest:0));
      }
      return r;
    }
    const info=foes.map(f=>({p:f,x:f.moving?f.moving.x:f.x,y:f.moving?f.moving.y:f.y,
      ready:ready(f,false),walkReady:ready(f,true)}));
    // Only observed flights force a piece to leave. In particular a waiting
    // king is immune to speculative threats as long as a slot is available.
    const incoming=new Float64Array(90).fill(BIG);
    for(const sh of shots) if(sh.side===enemy) {
      const i=sq(sh.x,sh.y); incoming[i]=min(incoming[i],sh.t1-now);
    }
    for(const f of foes) if(f.moving) {
      const m=f.moving, i=sq(m.x,m.y);
      incoming[i]=min(incoming[i],m.t1-now);
    }
    function canReverse(f,fromX,fromY,toX,toY) {
      const dx=toX-fromX,dy=toY-fromY;
      if(f.type==='R'||f.type==='C') return abs(dx)+abs(dy)===1;
      if(f.type==='H') {
        if(abs(dx)+abs(dy)!==1) return false;
        for(const sign of [-1,1]) {
          const x=fromX+2*dx+(dy?sign:0), y=fromY+2*dy+(dx?sign:0);
          if(x>=0&&x<=8&&y>=0&&y<=9&&board[sq(x,y)]?.side!==f.side) return true;
        }
        return false;
      }
      return attack(f,fromX,fromY,toX,toY,ep,eb.C,-1,-1)<BIG;
    }
    function transitLeft(p,goal) {
      const m=p.moving;
      if(!m) return 0;
      if(!goal) return m.t1-now;
      const steps=p.type==='H'?Number(distance(m,goal)>0):p.type==='R'||p.type==='C'?distance(m,goal):0;
      return max(0,m.t1-now)+steps*per[p.type]+steps*40;
    }
    const ourRelease=own.filter(p=>p.moving).map(p=>({
      at:transitLeft(p,destinations[p.id]), cost:p.type==='S'?0.5:1
    }));
    const foeRelease=foes.filter(p=>p.moving).map(p=>({
      at:max(0,p.moving.t1-now), cost:p.type==='S'?0.5:1
    }));
    function spaceAt(free,releases,at) {
      let n=free;
      for(const v of releases) if(v.at<=at) n+=v.cost;
      return n;
    }
    function escapeDelay(p) {
      let t=ready(p,true), cost=p.type==='S'?0.5:1;
      if(p.type==='R'&&palace(p.x,p.y,enemy)) return t;
      if(cfg.maxMov-foeMoving>=cost) return t;
      let next=BIG;
      for(const v of foeRelease) if(spaceAt(cfg.maxMov-foeMoving,foeRelease,v.at)>=cost)
        next=min(next,v.at);
      return max(t,next);
    }
    // A window can be hit even if the enemy could have reached it earlier and waits.
    function exposure(p,x,y,land,cd,dead) {
      let risk=0, first=BIG, count=0;
      for(const f of info) {
        if(f.p.id===dead) continue;
        let eta=(f.p.type==='C'?max(land,f.ready):f.ready)+attack(f.p,f.x,f.y,x,y,ep,eb.C,p.id,dead);
        // A rook can turn a corner during the king's long landing cooldown.
        // Include the intermediate stop and its cooldown, with both rays clear.
        if(land>0&&p.type==='K'&&f.p.type==='R'&&f.x!==x&&f.y!==y) {
          for(const c of [{x:f.x,y},{x,y:f.y}]) {
            const at=occupied(c.x,c.y,p.id,dead);
            if(at&&at.side===enemy) continue;
            if(blockers(f.x,f.y,c.x,c.y,p.id,dead)===0&&
              blockers(c.x,c.y,x,y,p.id,dead)===0) {
              eta=min(eta,f.ready+(abs(f.x-x)+abs(f.y-y))*ep.R+ec.R);
            }
          }
        }
        // While our destination is empty, a cannon can start an ordinary move
        // there and capture on arrival, even without ammunition or a screen.
        if(land>0&&p.type==='K'&&f.p.type==='C'&&f.walkReady<land&&!board[sq(x,y)]&&
          (f.x===x||f.y===y)&&blockers(f.x,f.y,x,y,p.id,dead)===0&&
          (f.x!==x||f.y!==y)) {
          eta=min(eta,max(land+40,f.walkReady+(abs(f.x-x)+abs(f.y-y))*ep.C));
        }
        const m=f.p.moving;
        if(m&&m.x===x&&m.y===y) {
          const e=m.t1-now;
          if(e>=land-40&&e<=land+cd+pad) {
            eta=min(eta,e); if(land>0 && e<=land+cd+40) risk=max(risk,1);
          }
          if(p.type==='K'&&f.ready<land&&distance(p,m)===1) eta=min(eta,land);
        }
        if(m&&(f.p.type==='R'||f.p.type==='C')) {
          const dx=sign(m.x-f.p.x),dy=sign(m.y-f.p.y);
          const tx=dx?x:m.x,ty=dy?y:m.y;
          const n=(tx-f.p.x)*dx+(ty-f.p.y)*dy;
          if(n>=1&&blockers(f.p.x,f.p.y,tx,ty,p.id,dead)===0) {
            const at=m.t1-now+(n-1)*ep[f.p.type];
            if(tx===x&&ty===y) {
              if(at>=land-40) eta=min(eta,at);
            } else if(!occupied(tx,ty,p.id,dead)) {
              eta=min(eta,at+ec[f.p.type]+attack(f.p,tx,ty,x,y,ep,eb.C,p.id,dead));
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
              if(at>=land-40) eta=min(eta,at);
              if(p.type==='K'&&at+ec.H<land) eta=min(eta,land);
            }
            eta=min(eta,at+ec.H+attack(f.p,tx,ty,x,y,ep,eb.C,p.id,dead));
          }
        }
        // The first, orthogonal leg of a horse move can itself eat a
        // landing piece. The snapshot only lists the final L-shaped target.
        if(p.type==='K' && land>0 && f.p.type==='H' && abs(f.x-x)+abs(f.y-y)===1 &&
          canReverse(f.p,f.x,f.y,x,y)) eta=min(eta,max(land,f.ready+ep.H));
        if(eta<first) first=eta;
        if(eta<=land+cd+pad) {
          const strength=min(1,max(0.15,(land+cd+pad-eta)/(cd+pad)));
          risk=max(risk,strength); count++;
        }
      }
      for(const sh of shots) if(sh.side===enemy&&sh.x===x&&sh.y===y) {
        const e=sh.t1-now;
        if(e>=land-40&&e<=land+cd+pad) {risk=1;count++;first=min(first,e);}
      }
      return {risk:min(1.5,risk+(count>1?0.12*(count-1):0)),first,count};
    }
    function danger(p) {return exposure(p,p.x,p.y,0,unit*2,-1).first;}
    const kingEta=king.moving?BIG:danger(king);
    const kingPosition=king.moving?king.moving:king;
    let exits=0;
    for(const d of dirs) {
      const x=kingPosition.x+d[0],y=kingPosition.y+d[1];
      if(palace(x,y,side)&&!board[sq(x,y)]) exits++;
    }
    const available=own.filter(p=>!p.moving&&!p.busy&&now>=p.cdEnd&&!p.q);
    let slots=max(0,cfg.maxMov-moving);
    if(!available.length||!slots) return [];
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
        if(palace(x,y,side)) s+=ownBond.C?180:1050;
        if((x===1||x===7)&&y===(side==='r'?7:2)) s+=45;
      }
      if(ty==='E') {
        if(palace(x,y,side)) s+=100;
        if(p.star===1&&(x===2||x===6)&&y===home) s-=220;
      }
      if(ty==='R'||ty==='H'||ty==='S') {
        s-=palDist(x,y,enemy)*(ty==='S'?28:20);
        s-=abs(x-4)*3;
        if(!enemyShields&&ty==='H') s-=horseHops[sq(x,y)]*90;
        if(!enemyShields&&ty==='S') s-=distance({x,y},targetKing.moving||targetKing)*60;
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
      const impact=incoming[sq(p.x,p.y)];
      const threatened=impact<BIG;
      const flee=threatened;
      const clearsKing=ty!=='K'&&!king.moving&&distance(p,king)===1&&exits===0;
      const currentFeature=feature(p,p.x,p.y,0);
      const legal=api.legal(p.id);
      let bestAmbush=null;
      for(const g of legal) {
        const fire=g.kind==='fire'||g.kind==='shoot';
        if(fire&&!p.ammo) continue;
        const victim=board[sq(g.x,g.y)];
        const travel=fire?distance(p,g)*per.C/cfg.shotSpeed:
          ty==='H'?2*per.H:ty==='E'?abs(g.x-p.x)*per.E:
          ty==='R'||ty==='C'?distance(p,g)*per[ty]:per[ty];
        const dead=victim&&victim.side===enemy?victim.id:-1;
        let r=exposure(p,fire?p.x:g.x,fire?p.y:g.y,fire?0:travel,fire?travel+cool.C:cool[ty],fire?-1:dead);
        let score=-32-travel/unit*8, guaranteed=false, captureScore=0;
        let eventKill=null, timedVictim=null;
        // First leg is what participates in a reciprocal collision.
        let firstX=g.x,firstY=g.y;
        if(!fire&&(ty==='R'||ty==='C')) {firstX=p.x+sign(g.x-p.x);firstY=p.y+sign(g.y-p.y);}
        if(!fire&&ty==='H') {firstX=p.x+(abs(g.x-p.x)===2?sign(g.x-p.x):0);firstY=p.y+(abs(g.y-p.y)===2?sign(g.y-p.y):0);}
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
            if(reward>captureScore) {captureScore=reward;guaranteed=final;timedVictim=final?f:null;}
          }
        }
        if(timedVictim) r=exposure(p,g.x,g.y,travel,cool[ty],timedVictim.id);
        if(!fire && !flee && ty!=='K' && !victim) for(const f of info) {
          const m=f.p.moving;
          if(!m || m.x!==g.x || m.y!==g.y || f.p.type==='R'||f.p.type==='C'||
            f.p.type==='H'&&distance(f.p,m)===1) continue;
          const wait=m.t1-now+100-travel, value=worth(f.p);
          if(wait<=0||wait>unit*1.15 || value<390 || ec[f.p.type]<250) continue;
          const risk=exposure(p,g.x,g.y,travel+wait,cool[ty],f.p.id).risk;
          const merit=value/(1+wait/unit)-pv*risk*1.2;
          if(merit>250 && (!bestAmbush||merit>bestAmbush.score)) {
            bestAmbush={p,g,score:merit,wait,travel,stand:true,fire:false,guaranteed:true};
          }
        }
        // If the defender can reverse the last edge after we start, the
        // later starter wins. A rook cannot safely rush a ready rook.
        if(!fire && !eventKill && victim && victim.side===enemy && cfg.intercept && cfg.policy!=='earlier') {
          let prevX=p.x,prevY=p.y;
          if(ty==='R'||ty==='C') {prevX=g.x-sign(g.x-p.x);prevY=g.y-sign(g.y-p.y);}
          if(ty==='H') { prevX=firstX;prevY=firstY; }
          const unlock=ready(victim,true);
          if(unlock+120<travel && canReverse(victim,g.x,g.y,prevX,prevY))
            score-=pv*(ty==='K'?10:2.4);
        }
        if(eventKill) {
          captureScore=worth(eventKill)*1.2;guaranteed=true;
          r=exposure(p,g.x,g.y,travel,cool[ty],eventKill.id);
        }
        if(dead>=0) {
          const escape=escapeDelay(victim);
          guaranteed=travel+40<escape;
          let probability=guaranteed?1:victim.type==='K'?0.12:victim.type==='A'||victim.type==='E'?0.47:0.16;
          if(!guaranteed && escape>0) probability+=0.23*min(1,escape/travel);
          captureScore=max(captureScore,worth(victim)*probability);
        }
        // The king must not chase a piece that can thaw, leave, and counterattack.
        if(ty==='K'&&dead>=0&&!guaranteed&&!eventKill) continue;
        score+=captureScore;
        if(fire) {
          const locked=dead>=0&&travel+40<escapeDelay(victim);
          if(locked) r=exposure(p,p.x,p.y,0,travel+cool.C,dead);
          score+=35;
          score-=pv*r.risk*1.25;
          if(flee&&impact<travel+cool.C+pad) score-=pv*3;
          if(dead>=0&&victim.type==='C'&&victim.busy) score+=locked?350:100;
          actions.push({p,g,score,fire,travel,dead,guaranteed});
          continue;
        }
        score-=pv*r.risk*(ty==='K'?4:2.0);
        if(flee) score+=pv*3.4/(1+impact/(3*unit));
        score+=feature(p,g.x,g.y,travel)-currentFeature;
        if(ty==='K') {
          // Keep a cold king available to counter a committed attacker.
          if(!threatened && !eventKill && !(dead>=0&&victim.type==='K'&&!enemyShields&&guaranteed)) continue;
          if(!eventKill && shields && r.risk>0.38 && !guaranteed) continue;
          if(eventKill && r.risk>0.16 && impact>max(160,unit*0.22)) continue;
          if(!eventKill && impact>max(160,unit*0.22) && !(guaranteed&&r.risk===0)) continue;
          // Wait for a clean window. Moving early gives hunters an entire cooldown
          // to aim at the published landing square. Imminent danger overrides this.
          if(r.risk>0.01 && !eventKill && impact>max(160,unit*0.22)) continue;
          score+=180000;
          if(impact<=max(160,unit*0.22)) score+=1000000;
          score+=min(4*unit,max(-unit,r.first-travel-cool.K))/unit*12000;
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
        // Do not land on a reserved friendly destination.
        let conflict=false;
        for(const q of own) if(q.id!==p.id&&q.moving) {
          const dest=destinations[q.id]||q.moving;
          if(dest.x===g.x&&dest.y===g.y) {conflict=true;break;}
        }
        if(!conflict) actions.push({p,g,score,fire:false,travel,dead,guaranteed,clearing,victimId:eventKill?eventKill.id:dead,risk:r.risk});
      }
      if(bestAmbush) actions.push(bestAmbush);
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
          if(r.risk>0.6) continue; // Do not merge into an exposed landing.
          const score=650+(elephantN>=cfg.eMax?250:0)+a.star*100-val(a)*r.risk*3;
          actions.push({p:first,g,score,travel:duration,pair:second,fire:false,risk:r.risk});
        }
      }
    }
    const out=[],used=new Set(),claimed=new Set();
    let kingOrdered=false;
    const reserve=kingEta<per.K+cool.K+unit && !king.moving;
    const kingImpact=incoming[sq(king.x,king.y)];
    const kingDeadline=max(0,min(kingEta,kingImpact)-pad);
    const directDanger=new Set();
    if(reserve) for(const f of info) {
      const m=f.p.moving;
      if(m&&m.x===king.x&&m.y===king.y || f.ready+attack(f.p,f.x,f.y,king.x,king.y,ep,eb.C,king.id,-1)<=kingEta+pad)
        directDanger.add(f.p.id);
    }
    // Keep the common meeting square clear. A new pair needs two launch
    // slots and two clear diagonals, even after the first upgrade.
    const large=school.filter(p=>p.star>=2);
    const middle=board[hatch];
    const farm = cfg.maxMov>=2;
    const wantHatch=farm && (!middle||middle.side===side&&middle.type==='E') &&
      (homePair || school.length<cfg.eMax || large.length>=2);
    const parked=large.filter(p=>!p.moving&&p.star===2&&p.y===home+5*forward&&(p.x===1||p.x===7));
    const reservedPair=school.some(p=>p.moving&&p.moving.x===4&&p.moving.y===centerY);
    const passage=new Int16Array(90);
    if(farm && large.some(p=>p.star===2) && !large.some(p=>p.star===3)) {
      for(const wingX of [1,7]) {
        const mid=board[hatch], wing=board[sq(wingX,home+5*forward)];
        if(!mid && !wing || mid && (mid.side!==side||mid.type!=='E'||mid.star!==2)) continue;
        if(wing && (wing.side!==side||wing.type!=='E'||wing.star!==2)) continue;
        const sign=wingX===1?-1:1;
        for(let n=1;n<=2;n++) passage[sq(4+sign*n,centerY+forward*n)]=1;
      }
    }
    for(const a of actions) {
      const p=a.p,g=a.g,kind=p.type,end=sq(g.x,g.y);
      if(a.stand) continue;
      if(kind==='S'&&!a.fire) {
        if(passage[sq(p.x,p.y)]&&!passage[end]) a.score+=520;
        if(passage[end]) a.score-=170;
        if(probe) {
          const toward=distance(p,targetKing.moving||targetKing)-distance(g,targetKing.moving||targetKing);
          a.score+=max(0,toward)*155+(!p.turned&&g.y!==p.y?45:0);
        }
      }
      if(a.pair) {
        if(p.star===1 && end===hatch && large.filter(q=>q.star===2 && (q.moving?(destinations[q.id]||q.moving):q).y===home+5*forward).length>=2) {
          // Give the two wings time to finish their cooldown and meet here.
          a.score-=2200;
        }
        if(own.some(q=>q.moving&&q.moving.x===g.x&&q.moving.y===g.y)) {a.score=-BIG;continue;}
        a.score+=p.star===2?1750:700;
        continue;
      }
      if(a.fire) continue;
      if(!a.guaranteed&&incoming[sq(p.x,p.y)]===BIG && kind!=='E'&&kind!=='K'&&!a.clearing){
        if(kind==='R'||kind==='H') a.score-=(probe?0.28:1)*(200+max(0,a.travel/unit-1)*65);
        if(kind==='C' && !a.fire) a.score-=260;
      }
      if(kind!=='E') {
        if(wantHatch && end===hatch && !a.guaranteed) a.score-=1100;
        // Retain one palace gun and the other pad gun. The second palace
        // entry has no marginal direct-fire benefit and ties up another slot.
        if(kind==='C'&&palace(g.x,g.y,side)&&!palace(p.x,p.y,side)) {
          if(own.some(q=>q.id!==p.id&&q.type==='C'&&palace((q.moving?(destinations[q.id]||q.moving):q).x,
            (q.moving?(destinations[q.id]||q.moving):q).y,side))) a.score-=900;
        }
        continue;
      }
      if(p.star===1) {
        // Once the original pair can meet, don't separate it while its
        // common square or one of its slots is temporarily busy.
        if(farm && homePair && homeSquare(p.x,p.y)&&!a.guaranteed)
          a.score-=1150;
        if(homeSquare(p.x,p.y)&&elephantN<cfg.eMax && (!farm || !homePair))
          a.score+=340;
        if(farm&&end===hatch && !a.guaranteed) a.score-=240;
      } else {
        if(!a.guaranteed && incoming[sq(p.x,p.y)]===BIG) a.score-=150;
        if(farm&&p.star===2&&sq(p.x,p.y)===hatch&&g.y===home+5*forward) {
          if((homePair||school.length<cfg.eMax||parked.length) && !reservedPair) {
            a.score+=parked.length?1550:1030;
          }
        }
        if(p.star===2 && parked.includes(p)&& end===hatch && (homePair||large.length===1) && !a.guaranteed)
          a.score-=1250;
        if(p.star===2 && parked.includes(p)&& parked.length===2 && !a.guaranteed) a.score-=450;
        if(p.star===3 && !a.guaranteed && incoming[sq(p.x,p.y)]===BIG) a.score-=280;
      }
    }

    // Search only the elephants, keeping other pieces fixed. Each node is
    // a formation after one move or joint merge and eventual home respawns.
    // The ordinary combat scheduler remains in charge of executing the plan.
    if(farm && balance<900 && now>unit*3 && !school.some(p=>p.moving)) {
      if(now>=nextFarmRead) {
        nextFarmRead=now+max(600,unit*0.45);
        lastFarmPlan=planSchool(api,cfg,school,actions);
      }
      if(lastFarmPlan) for(const a of actions) if(a.p.id===lastFarmPlan.id && a.g.x===lastFarmPlan.x &&
        a.g.y===lastFarmPlan.y && (a.pair?a.pair.id:-1)===lastFarmPlan.mate && a.risk<0.52) {
        a.score=max(a.score,min(950,lastFarmPlan.score+160));
      }
    }

    // Rank only after all branch filters and bonuses have been applied.
    actions.sort((a,b)=>b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    const preferred=Object.create(null);
    for(const a of actions) if(!(a.p.id in preferred)) preferred[a.p.id]=a.fire;
    actions.sort((a,b)=>Number(b.fire&&preferred[b.p.id])-Number(a.fire&&preferred[a.p.id])||
      b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    const threatenedPieces=own.filter(q=>!q.moving && incoming[sq(q.x,q.y)]<BIG &&
      max(0,q.cdEnd-now)<incoming[sq(q.x,q.y)] && (q.type!=='S'||q.star>1));
    let enteringGun=false;
    for(const a of actions) {
      if(a.p.type==='C'&&!a.fire && enteringGun&&palace(a.g.x,a.g.y,side)&&!palace(a.p.x,a.p.y,side)) continue;
      if(a.score<=0||used.has(a.p.id)||claimed.has(sq(a.g.x,a.g.y))) continue;
      if(a.pair&&used.has(a.pair.id)) continue;
      if(a.stand) {
        const need=a.p.type==='S'?0.5:1;
        if(slots<need || (reserve && slots-need<1)) continue;
        used.add(a.p.id);claimed.add(sq(a.g.x,a.g.y));slots-=need;
        continue;
      }
      const cost=a.fire?0:a.pair?2:a.p.type==='S'?0.5:1;
      if(cost>slots+1e-9||(a.fire&&slots<1)) continue;
      if(a.p.type!=='K' && !a.fire && reserve && !kingOrdered && slots-cost<1) {
        const rescue=a.guaranteed && directDanger.size===1 && directDanger.has(a.victimId) &&
          a.travel+pad<kingEta;
        const release=spaceAt(slots-cost,ourRelease,kingDeadline)+(a.travel+80<=kingDeadline?cost:0);
        if(release<1 && !rescue && !(a.clearing && !exits)) continue;
      }
      // The launch is reversible only after the next friendly landing. Keep
      // enough capacity for a threatened piece to depart before impact.
      if(cost>0 && threatenedPieces.some(q=>{
        if(used.has(q.id)||q.id===a.p.id||a.pair&&q.id===a.pair.id) return false;
        const limit=max(0,incoming[sq(q.x,q.y)]-pad);
        const future=spaceAt(slots-cost,ourRelease,limit)+(a.travel+40<=limit?cost:0);
        return future<1 && (q.type==='K' || !a.guaranteed && (a.pair || a.score<3*mineValue(q)));
      })) continue;
      if(a.fire&&out.some(o=>o.x===a.g.x&&o.y===a.g.y)) continue;
      out.push({id:a.p.id,x:a.g.x,y:a.g.y,append:false});
      used.add(a.p.id);
      if(!a.fire) {claimed.add(sq(a.g.x,a.g.y));destinations[a.p.id]={x:a.g.x,y:a.g.y};}
      if(a.p.type==='K') kingOrdered=true;
      if(a.pair) {
        out.push({id:a.pair.id,x:a.g.x,y:a.g.y,append:false});used.add(a.pair.id);
        destinations[a.pair.id]={x:a.g.x,y:a.g.y};
      }
      if(!a.fire&&a.p.type==='C'&&palace(a.g.x,a.g.y,side)) enteringGun=true;
      if(cost>0) ourRelease.push({at:a.travel+40,cost});
      slots-=cost;
    }
    // Guns must be issued before movement fills the last slot (pump checks the cap).
    out.sort((a,b)=>(own.find(p=>p.id===b.id).type==='C'&&board[sq(b.x,b.y)]?1:0)-
      (own.find(p=>p.id===a.id).type==='C'&&board[sq(a.x,a.y)]?1:0));
    if(quiet&&!out.length){lastWasEmpty=true;quietKey=fingerprint;quietUntil=now+min(800,unit*0.2);}
    return out;
  }};
};
