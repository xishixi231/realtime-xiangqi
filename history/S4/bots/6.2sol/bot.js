/* 6.2sol. Window scheduler derived from the public cannon.js branch. */
module.exports = function windowBot(ctx) {
  const side = ctx.side, enemy = side === 'r' ? 'b' : 'r';
  const home = side === 'r' ? 9 : 0, forward = side === 'r' ? -1 : 1;
  const kinds = ['R','H','C','E','A','K','S'];
  const memory = Object.create(null), destinations = Object.create(null);
  const board = new Array(90).fill(null);
  const BIG = 1e12;
  const GAP = 120, TICK = 40;
  const round = ms => Math.ceil((ms-1e-7)/TICK)*TICK;
  const clamp = (v,lo,hi) => Math.max(lo,Math.min(hi,v));
  const sq = (x,y) => y*9+x;
  const distance = (a,b) => Math.abs(a.x-b.x)+Math.abs(a.y-b.y);
  const palace = (x,y,s) => x>=3 && x<=5 && (s==='r' ? y>=7 : y<=2);
  const palDist = (x,y,s) => Math.max(3-x,0,x-5)+Math.max(s==='r'?7-y:y-2,0);
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  const horseSteps=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops=new Uint8Array(90), hopQueue=new Uint8Array(90);
  let priorAlive=[], lastContact=0;

  return { interval: GAP, onTurn(api) {
    const now=api.t, cfg=api.cfg, unit=cfg.moveMs, pad=GAP+TICK;
    const shots=api.shots||[];
    const own=api.mine(), foes=api.foes(), ownBond=api.bonds();
    const king=own.find(p=>p.type==='K'), targetKing=foes.find(p=>p.type==='K');
    if (!king || !targetKing) return [];
    board.fill(null);
    let moving=0, foeMoving=0, shields=0, enemyShields=0, elephantN=0;
    let eShieldsAll=0, material=0, earliestFoe=BIG;
    const eb={C:false,H:false,E:0,R:false};
    for (const p of api.pieces) {
      if(!p.moving&&p.side===enemy&&palace(p.x,p.y,enemy)) {
        if(p.type==='E') eb.E=Math.max(eb.E,p.star);
        else if(p.type==='C'||p.type==='H'||p.type==='R') eb[p.type]=true;
      }
    }
    const basePer={},per={},cool={},ep={},ec={};
    for(const ty of kinds) {
      const r=api.rate(ty);
      basePer[ty]=unit*r.spd; per[ty]=round(basePer[ty]);
      cool[ty]=round(unit*cfg.cdRatio*r.cd);
      const base=cfg.types[eb.H&&ty==='R'?'H':eb.H&&ty==='H'?'R':ty];
      ep[ty]=round(unit*base.spd); ec[ty]=round(unit*cfg.cdRatio*base.cd);
    }
    if(eb.E) ep.E=round(unit*[0,0.70,0.58,0.46][eb.E]);
    for (const p of api.pieces) {
      if (!p.moving) board[sq(p.x,p.y)]=p;
      const old=memory[p.id];
      const m=p.moving;
      let free=false, leg=0, begin=now, first=now;
      if(m) {
        const same=old&&old.eta===m.t1;
        const prior=p.side===side?per:ep;
        leg=same?old.leg:m.t1-(old&&old.eta?round(old.eta):now);
        if(!old||!old.eta||leg<=0||leg>prior[p.type]+TICK) leg=prior[p.type];
        begin=same?old.begin:old&&old.eta&&round(old.eta)<=now?round(old.eta):m.t1-leg;
        first=old&&old.eta?old.first:begin;
        if(p.type==='R'&&palace(p.x,p.y,p.side)) {
          // A second palace rook has to remain after launch. Uncertain enemy
          // weights only affect estimates; own legs are tracked from our orders.
          free=same?old.free:p.side===side?
            !!(destinations[p.id]&&destinations[p.id].free&&destinations[p.id].start>=now-GAP):eb.R;
        }
      }
      const weight=m&&!free?(p.type==='S'?0.5:1):0;
      if(p.type!=='K'&&p.type!=='S') material+=(p.side===side?1:-1)*api.value(p.type,p.star);
      if (p.side===side) {
        moving+=weight;
        if(p.type==='A' && !p.moving) shields++;
        if(p.type==='E') elephantN++;
      } else {
        foeMoving+=weight;
        if(weight) earliestFoe=Math.min(earliestFoe,round(m.t1)-now);
        if(p.type==='A') {eShieldsAll++;if(!m) enemyShields++;}
      }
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
        seen:now,busy:p.busy,shotEnd,eta:m?m.t1:0,leg,begin,first,free};
      if(!p.moving&&!p.q&&p.side===side&&destinations[p.id]&&destinations[p.id].start<now) delete destinations[p.id];
    }
    const liveIds=new Set(api.pieces.map(p=>p.id));
    for(const p of priorAlive) if(!liveIds.has(p.id)) {
      const was=p.moving;
      const merged=p.type==='E'&&was&&api.pieces.some(q=>q.side===p.side&&q.type==='E'&&q.star===p.star+1&&q.x===was.x&&q.y===was.y);
      if(!merged) {lastContact=now;break;}
    }
    priorAlive=api.pieces;
    const val=p=>api.value(p.type,p.star);
    const defend=clamp((material-220)/950,0,1), press=clamp((270-material)/850,0,1);
    const finishBy=Math.min(cfg.maxMs,lastContact+cfg.drawMs);
    const frenzy=material<0?clamp(1-(finishBy-now)/Math.max(12000,unit*9),0,1):0;
    const enemyE=foes.filter(p=>p.type==='E').length;
    const hold=clamp((material-Math.max(0,cfg.eMax-enemyE)*200-380)/750,0,1);
    const holdEnd=material>0?clamp(1-(finishBy-now)/Math.max(5000,unit*4),0,1):0;
    const worth=p=>{
      const base=p.type==='K'?(eShieldsAll?950:50000):
        p.type==='A'?500:p.type==='C'?630:p.type==='S'?70+27*Math.min(p.revives||0,3):val(p);
      const pos=p.moving||p, d=palDist(pos.x,pos.y,side);
      return base+('RHCS'.includes(p.type)&&d<=3?520/(d+1):0);
    };
    const mineValue=p=>p.type==='K'?100000:p.type==='A'?950:p.type==='S'?30+18*Math.min(3,p.revives||0):
      p.type==='E'&&p.star===1?140:val(p)*(1+defend*0.30);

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
      if(f.moving) return round(f.moving.t1)-now+ec[f.type]+(f.type==='C'&&!f.ammo&&!walking?cfg.reloadMs:0);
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
      const w=f.type==='S'?0.5:1;
      if(foeMoving+w>cfg.maxMov&&!(f.type==='R'&&eb.R&&palace(f.x,f.y,enemy))) {
        r=Math.max(r,Math.min(earliestFoe,unit*2));
      }
      return r;
    }
    const arrivals=[];
    const info=foes.map(f=>{
      const m=f.moving,x=m?m.x:f.x,y=m?m.y:f.y;
      const routes=[];
      if(m) {
        const at=m.t1-now,jump=round(Math.max(TICK,memory[f.id].leg));
        routes.push({x,y,at,prob:1,
          stop:'RC'.includes(f.type)?0.43:f.type==='H'&&distance(f,m)===1?0.05:1});
        if(f.type==='R'||f.type==='C') {
          const dx=x-f.x,dy=y-f.y;
          for(let j=1;j<=8;j++) {
            const tx=x+j*dx,ty=y+j*dy;
            if(tx<0||tx>8||ty<0||ty>9) break;
            const oc=board[sq(tx,ty)];
            if(oc&&oc.side===enemy) break;
            routes.push({x:tx,y:ty,at:round(m.t1)-now+(j-1)*jump+memory[f.id].leg,
              prob:(oc?0.92:0.72)*Math.pow(0.78,j-1),stop:oc?0.85:0.34,id:f.id});
            if(oc) break;
          }
        } else if(f.type==='H'&&distance(f,m)===1) {
          const dx=x-f.x,dy=y-f.y;
          for(const s of [-1,1]) {
            const tx=x+dx+(dy?s:0),ty=y+dy+(dx?s:0);
            if(tx<0||tx>8||ty<0||ty>9) continue;
            const oc=board[sq(tx,ty)];
            if(oc&&oc.side===enemy) continue;
            routes.push({x:tx,y:ty,at:round(m.t1)-now+memory[f.id].leg,
              prob:oc?0.79:0.55,stop:1,id:f.id});
          }
        }
        for(const r of routes) arrivals.push({f,r});
      }
      return {p:f,x,y,routes,ready:ready(f,false),walkReady:ready(f,true)};
    });
    function horseLegCanLead(s,ax,ay,x,y,omit,dead) {
      const dx=x-ax,dy=y-ay;
      if(Math.abs(dx)+Math.abs(dy)!==1) return false;
      const xx=x+dx, yy=y+dy;
      for(let j=-1;j<=1;j+=2) {
        const bx=xx+(dy?j:0),by=yy+(dx?j:0);
        if(bx<0||bx>8||by<0||by>9) continue;
        const o=occupied(bx,by,omit,dead);
        if(!o||o.side!==s) return true;
      }
      return false;
    }
    // The opponent can wait until our landing before timing an attack.
    function exposure(p,x,y,land,cd,dead) {
      let risk=0, first=BIG, count=0, hard=BIG, source=null;
      const high=land+cd+pad;
      for(const f of info) {
        if(f.p.id===dead) continue;
        const ty=f.p.type;
        let eta=f.ready+attack(f.p,f.x,f.y,x,y,ep,eb.C,p.id,dead), certainty=1;
        if(ty==='H'&&land>0&&f.walkReady<land&&
           !occupied(x,y,p.id,dead)&&horseLegCanLead(enemy,f.x,f.y,x,y,p.id,dead)) {
          const a=Math.max(land+TICK,f.walkReady+ep.H);
          if(a<eta) {eta=a;certainty=f.p.moving?0.90*f.routes[0].stop:0.92;}
        }
        if(f.p.moving) {
          certainty=Math.min(certainty,f.routes[0].stop);
          for(const r of f.routes) {
            if(r.x===x&&r.y===y&&r.at>=land-TICK) {
              if(r.at<hard&&r.prob>=0.99) hard=r.at;
              if(r.at<eta) {eta=r.at;certainty=r.prob;}
            }
            if(r===f.routes[0]||r.at+ec[ty]>high||r.stop<0.3) continue;
            let rd=ty==='C'&&!f.p.ammo?cfg.reloadMs:0;
            const next=r.at+ec[ty]+rd;
            let a=next+attack(f.p,r.x,r.y,x,y,ep,eb.C,p.id,dead);
            let prob=r.prob*r.stop;
            if(ty==='H'&&land>0&&next<land&&!occupied(x,y,p.id,dead)&&horseLegCanLead(enemy,r.x,r.y,x,y,p.id,dead)) {
              a=Math.min(a,Math.max(land+TICK,next+ep.H));
              prob*=0.92;
            }
            if(a<eta) {eta=a;certainty=prob;}
          }
        }
        // A rook can turn a corner during the king's long landing cooldown.
        // Include the intermediate stop and its cooldown, with both rays clear.
        if(land>0&&p.type==='K'&&ty==='R'&&f.x!==x&&f.y!==y&&f.ready+ec.R<high) {
          for(const c of [{x:f.x,y},{x,y:f.y}]) {
            const at=occupied(c.x,c.y,p.id,dead);
            if(at&&at.side===enemy) continue;
            if(blockers(f.x,f.y,c.x,c.y,p.id,dead)===0&&
              blockers(c.x,c.y,x,y,p.id,dead)===0) {
              const a=f.ready+(Math.abs(f.x-x)+Math.abs(f.y-y))*ep.R+ec.R;
              if(a<eta) {eta=a;certainty=f.p.moving?0.30:0.68;}
            }
          }
        }
        // While our destination is empty, a cannon can start an ordinary move
        // there and capture on arrival, even without ammunition or a screen.
        if(land>0&&ty==='C'&&f.walkReady<land&&!board[sq(x,y)]&&
          (f.x===x||f.y===y)&&blockers(f.x,f.y,x,y,p.id,dead)===0&&
          (f.x!==x||f.y!==y)) {
          const a=Math.max(land+TICK,f.walkReady+(Math.abs(f.x-x)+Math.abs(f.y-y))*ep.C);
          if(a<eta) {eta=a;certainty=f.p.moving?0.25:0.56;}
        }
        if(eta<first) {first=eta;source=f.p;}
        if(eta<=high) {
          // Inside the cooldown the victim cannot dodge. Even an attack at
          // its very end matters, particularly for a rook or the king.
          const strength=certainty*clamp(0.50+0.58*(high-eta)/(cd+pad),0.50,1);
          risk=Math.max(risk,strength); count++;
        }
      }
      for(const sh of shots) if(sh.side===enemy&&sh.x===x&&sh.y===y) {
        const e=sh.t1-now;
        if(e>=land-TICK) {
          if(e<=high) {risk=1;count++;}
          hard=Math.min(hard,e);
          if(e<first) {first=e;source=null;}
        }
      }
      return {risk:Math.min(1.45,risk+(count>1?0.09*(count-1):0)),first,count,hard,source};
    }
    function danger(p) {return exposure(p,p.x,p.y,0,unit*2,-1);}
    const kingHaz=king.moving?{first:BIG,hard:BIG}:danger(king);
    const kingEta=kingHaz.first;
    const kingPosition=king.moving?king.moving:king;
    let exits=0;
    for(const d of dirs) {
      const x=kingPosition.x+d[0],y=kingPosition.y+d[1];
      if(palace(x,y,side)&&!board[sq(x,y)]) exits++;
    }
    const available=own.filter(p=>!p.moving&&!p.busy&&now>=p.cdEnd&&!p.q);
    let slots=Math.max(0,cfg.maxMov-moving);
    if(!available.length) return [];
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

    const front=home+2*forward, staging=front+3*forward;
    const gunN=own.filter(p=>p.type==='C'&&palace((p.moving||p).x,(p.moving||p).y,side)).length;
    const star2=own.filter(p=>p.type==='E'&&p.star===2);
    const star3=own.some(p=>p.type==='E'&&p.star===3);
    const threatAtHome=info.some(f=>f.p.type!=='E'&&f.p.type!=='K'&&palDist(f.x,f.y,side)<=2);
    const nearEnd=cfg.maxMs-now;
    const e2Plan=!star3&&cfg.maxMov>=2&&!threatAtHome&&nearEnd>8*unit;
    // Star two elephants preserve both coordinates modulo three and the
    // parity of their sum. Incompatible elephants cannot stage a merge.
    const matchE2=(a,b)=>(a.x-b.x)%3===0&&(a.y-b.y)%3===0&&((a.x+a.y-b.x-b.y)&1)===0;
    const gunSupport=own.filter(p=>p.type==='C'&&!p.moving&&p.ammo);
    function screenFeature(p,x,y,after) {
      if(!gunSupport.length||p.type==='C'||p.type==='K'||p.type==='A') return 0;
      let s=0;
      for(const c of gunSupport) {
        const column=c.x===x&&c.y!==y;
        const row=c.y===y&&c.x!==x;
        if(!column&&!row) continue;
        for(const f of info) {
          if(f.p.type==='S'||f.p.type==='E'&&f.p.star===1) continue;
          const dx=f.x-c.x,dy=f.y-c.y;
          if(dx&&dy) continue;
          if(!between(c.x,c.y,f.x,f.y,x,y)) continue;
          const b=blockers(c.x,c.y,f.x,f.y,p.id,-1);
          if(b===0&&!ownBond.C) s+=Math.min(360,worth(f.p))*0.16/(1+after/unit);
          if(b===1&&ownBond.C) s-=Math.min(400,worth(f.p))*0.19/(1+after/unit);
        }
      }
      return s;
    }
    function between(ax,ay,bx,by,x,y) {
      return ax===bx&&ax===x&&(y-ay)*(y-by)<0||ay===by&&ay===y&&(x-ax)*(x-bx)<0;
    }
    function feature(p,x,y,after) {
      let s=0;
      const ty=p.type;
      if(ty==='C') {
        if(palace(x,y,side)) s+=(gunN-(palace(p.x,p.y,side)?1:0)>0?105:590);
        if((x===1||x===7)&&y===(side==='r'?7:2)) s+=45;
        if(x===4&&y===front) s-=560;
      }
      if(ty==='E') {
        if(palace(x,y,side)) s+=p.star===1&&cfg.maxMov===1?165:85;
        if(p.star===1&&(x===2||x===6)&&y===home) {
          s-=(elephantN<cfg.eMax&&nearEnd>cfg.eSpawnMs+unit)?310:55;
        }
        if(p.star===1&&x===4&&y===front&&cfg.maxMov>=2&&elephantN<cfg.eMax&&
           own.some(q=>q.id!==p.id&&q.type==='E'&&q.star===1&&!q.moving&&q.y===home)) s-=160;
        if(p.star===2&&y===staging&&(x===1||x===7)&&e2Plan) {
          const peer=star2.find(q=>q.id!==p.id&&matchE2({x,y},q.moving||q));
          const pos=peer&&(peer.moving||peer);
          if((pos||!star2.some(q=>q.id!==p.id))&&(!pos||pos.y!==staging||pos.x!==x))
            s+=pos&&pos.y===staging&&pos.x===8-x?840:385;
        }
        if(p.star===3&&palace(x,y,side)) s+=420;
      }
      if(ty==='R'||ty==='H'||ty==='S') {
        const d=palDist(x,y,enemy);
        s-=d*(ty==='S'?29+press*13+frenzy*34:10+press*17+frenzy*41);
        if(ty==='S'&&!p.turned&&y===(9-home)) s-=42;
        if(ty==='S'&&p.turned) s-=distance({x,y},targetKing.moving||targetKing)*26;
        s-=Math.abs(x-4)*(ty==='S'?11:3);
        if(ty==='R'&&defend) s-=defend*palDist(x,y,side)*13;
        if(ty!=='S'&&hold) s-=hold*30*Math.max(0,palDist(x,y,side)-3);
        if(!enemyShields&&ty==='H') s-=horseHops[sq(x,y)]*90;
        if(!enemyShields&&ty==='S') s-=distance({x,y},targetKing.moving||targetKing)*60;
      }
      if(ty==='A'||ty==='K') return s;
      s+=screenFeature(p,x,y,after);
      for(const f of info) {
        const a=attack(p,x,y,f.x,f.y,per,ownBond.C||ty==='C'&&palace(x,y,side),p.id,-1);
        if(a>=BIG) continue;
        let v=worth(f.p);
        if(f.p.type==='K') v=enemyShields?600:1600;
        if(f.p.type==='A') v=650;
        const chance=(f.p.cdEnd-now>after+a?1:f.p.moving?0.5:0.36);
        s+=v*chance/(1+a/unit+after/(unit*4))*(0.86-defend*0.23+press*0.25+0.48*frenzy);
      }
      return s;
    }

    function escapeWindow(v) {
      const w=v.type==='S'?0.5:1, m=memory[v.id];
      let end=v.cdEnd-now;
      if(v.busy) end=Math.max(end,(m.shotEnd>now?m.shotEnd-now:0)+ec.C);
      if(foeMoving+w>cfg.maxMov&&!(v.type==='R'&&eb.R&&palace(v.x,v.y,enemy))) end=Math.max(end,earliestFoe);
      return Math.max(0,round(end));
    }
    function cannonDuel(p,x,y,land) {
      if(p.type!=='C') return 0;
      let danger=0;
      for(const f of info) {
        if(f.p.type!=='C'||f.x!==x&&f.y!==y) continue;
        const dist=Math.abs(f.x-x)+Math.abs(f.y-y);
        if(!dist) continue;
        const b=blockers(f.x,f.y,x,y,p.id,-1);
        if(b!==1&&(b!==0||!eb.C)) continue;
        const delay=Math.max(0,f.ready-land);
        danger=Math.max(danger,(f.p.moving?0.40:1)*(b?0.70:1)*
          clamp(1.27-(delay+dist*basePer.C/cfg.shotSpeed)/(4.7*unit),0.16,1));
      }
      return danger;
    }
    const escapeCounts=Object.create(null);
    function exitsOf(v) {
      if(escapeCounts[v.id]===undefined) {
        let n=0;
        for(const a of api.legal(v.id)) if(a.kind==='move'||a.kind==='cap') n++;
        escapeCounts[v.id]=n;
      }
      return escapeCounts[v.id];
    }
    function reverseCap(v,p) {
      if(v.type==='C') return false;
      return attack(v,v.x,v.y,p.x,p.y,ep,eb.C,-1,-1)<BIG;
    }
    function edgeRisk(p,g,travel,dead) {
      const ty=p.type;
      if(!'RCH'.includes(ty)||travel<=per[ty]) return 0;
      const steps=ty==='H'?2:distance(p,g);
      const dx=Math.sign(g.x-p.x),dy=Math.sign(g.y-p.y);
      let px=p.x,py=p.y,risk=0;
      for(let i=1;i<=steps;i++) {
        const x=ty==='H'&&i===1?p.x+(Math.abs(g.x-p.x)===2?dx:0):ty==='H'?g.x:p.x+i*dx;
        const y=ty==='H'&&i===1?p.y+(Math.abs(g.y-p.y)===2?dy:0):ty==='H'?g.y:p.y+i*dy;
        const begin=(i-1)*per[ty], end=i*per[ty];
        const o=board[sq(x,y)];
        if(i>1&&cfg.intercept&&o&&o.side===enemy&&escapeWindow(o)<end-TICK&&
           (attack(o,x,y,px,py,ep,eb.C,p.id,-1)<BIG||o.type==='C'||
            o.type==='H'&&horseLegCanLead(enemy,x,y,px,py,p.id,-1))) {
          risk=Math.max(risk,cfg.policy==='later'?0.86:cfg.policy==='both'?0.61:0.32);
        }
        for(const {f,r} of arrivals) {
          if(r.x===x&&r.y===y&&i<steps&&Math.abs(r.at-end)<=TICK) risk=Math.max(risk,0.50*r.prob);
          if(!cfg.intercept||i<2||r.x!==px||r.y!==py||r.at<=begin||r.at>=end||f.id===dead) continue;
          if(f.moving.x===px&&f.moving.y===py&&f.x===x&&f.y===y) risk=Math.max(risk,0.80*r.prob);
        }
        px=x;py=y;
      }
      return risk;
    }
    const kingUnderFire=kingHaz.hard<BIG;
    const kingQuickFire=kingHaz.source&&kingHaz.source.type==='C'&&kingEta<=GAP*2+TICK;
    const kingNeedsMove=kingUnderFire||kingQuickFire||
      (kingEta<=Math.max(GAP*3,unit*(shields?0.59:1.15))&&kingHaz.source&&
       (distance(king,kingHaz.source)<=3||kingHaz.source.moving));
    const protectUrgency=shields?0.75:1.6;
    const invasionValue=q=>{
      const z=q.moving||q, d=palDist(z.x,z.y,side);
      return (q.type==='S'?245:q.type==='H'?430:q.type==='R'||q.type==='C'?370:85)*
        protectUrgency*(1+defend)*Math.max(0,(3-d)/3);
    };

    const actions=[];
    const gunCover=[];
    for(const p of own) {
      if(p.type!=='C'||p.moving) continue;
      const h=danger(p);
      const thaw=p.busy?Math.max(0,memory[p.id].shotEnd-now)+cool.C:Math.max(0,round(p.cdEnd-now));
      if(h.first<BIG&&(h.hard<BIG||h.source&&h.source.type==='C')&&
         h.first>=thaw&&h.first<=thaw+2.6*unit) {
        gunCover.push({p,at:Math.max(thaw,h.first-pad),hit:h.first,hard:h.hard<BIG});
      }
    }
    for(const p of available) {
      const ty=p.type,pv=mineValue(p),haz=ty==='K'?kingHaz:danger(p),curDanger=haz.first;
      const fleeingShot=haz.hard<BIG;
      const flee=fleeingShot||curDanger<Math.max(2*GAP,unit*0.62);
      const clearsKing=ty!=='K'&&!king.moving&&distance(p,king)===1&&exits===0;
      const currentFeature=feature(p,p.x,p.y,0);
      const duelHere=cannonDuel(p,p.x,p.y,0);
      const legal=api.legal(p.id);
      for(const g of legal) {
        const fire=g.kind==='fire'||g.kind==='shoot';
        if(fire&&!p.ammo) continue;
        const victim=board[sq(g.x,g.y)];
        const travel=fire?distance(p,g)*basePer.C/cfg.shotSpeed:
          ty==='H'?2*per.H:ty==='E'?Math.abs(g.x-p.x)*per.E:
          ty==='R'||ty==='C'?distance(p,g)*per[ty]:per[ty];
        const dead=victim&&victim.side===enemy?victim.id:-1;
        let r=exposure(p,fire?p.x:g.x,fire?p.y:g.y,fire?0:travel,fire?travel+cool.C:cool[ty],fire?-1:dead);
        let score=-42+frenzy*19-travel/unit*(11+defend*7), guaranteed=false, captureScore=0;
        let eventKill=null;
        // First leg is what participates in a reciprocal collision.
        let firstX=g.x,firstY=g.y;
        if(!fire&&(ty==='R'||ty==='C')) {firstX=p.x+Math.sign(g.x-p.x);firstY=p.y+Math.sign(g.y-p.y);}
        if(!fire&&ty==='H') {firstX=p.x+(Math.abs(g.x-p.x)===2?Math.sign(g.x-p.x):0);firstY=p.y+(Math.abs(g.y-p.y)===2?Math.sign(g.y-p.y):0);}
        if(!fire) {
          for(const {f,r:ar} of arrivals) {
            if(cfg.intercept&&f.x===firstX&&f.y===firstY&&f.moving.x===p.x&&f.moving.y===p.y&&
               distance(p,{x:firstX,y:firstY})===1&&ar.x===p.x&&ar.y===p.y&&f.moving.t1>now) {
              const start=memory[f.id].begin;
              if(cfg.policy==='later'&&now>start+1) eventKill=f;
              else if(cfg.policy==='earlier'||cfg.policy==='both'||now<=start+1) score-=pv*2;
            }
            if(ar.x!==g.x||ar.y!==g.y) continue;
            const stay=round(ar.at)+(ar.stop>=0.9?ec[f.type]:Math.min(ep[f.type],ec[f.type]));
            if(travel>=ar.at+TICK&&travel<stay-TICK) {
              const reward=(worth(f)+invasionValue(f))*ar.prob*(ar.stop>=0.9?1:ar.stop<0.1?0.025:0.48);
              if(reward>captureScore) {captureScore=reward;guaranteed=ar.prob===1&&ar.stop===1;}
            }
          }
          if(eventKill&&!enemyShields&&eventKill.type==='K') score+=200000;
        }
        if(eventKill) {
          captureScore=(worth(eventKill)+invasionValue(eventKill))*1.17;guaranteed=true;
          r=exposure(p,firstX,firstY,per[ty],cool[ty],eventKill.id);
        }
        if(dead>=0) {
          const lock=escapeWindow(victim);
          const trapped=lock>travel+TICK;
          let probability=trapped?1:victim.type==='K'?0.018:victim.type==='A'?0.60:victim.type==='E'?0.52:0.20;
          if(!trapped&&exitsOf(victim)===0) probability=Math.max(probability,0.72);
          if(fire&&!trapped&&travel-lock<GAP*2) probability=Math.max(probability,victim.type==='K'?0.15:0.50);
          if(!fire&&!trapped&&cfg.intercept&&distance(p,g)===1&&reverseCap(victim,p)) {
            score-=pv*(cfg.policy==='later'?1.05:cfg.policy==='both'?0.62:0.02);
            probability*=0.46;
          }
          if(trapped) guaranteed=true;
          captureScore=Math.max(captureScore,(worth(victim)+invasionValue(victim))*probability);
        }
        // The king must not chase a piece that can thaw, leave, and counterattack.
        if(ty==='K'&&dead>=0&&!guaranteed&&!eventKill) continue;
        score+=captureScore*(guaranteed?1:1-0.35*hold);
        if(fire) {
          const locked=dead>=0&&escapeWindow(victim)>travel+TICK;
          if(locked) r=exposure(p,p.x,p.y,0,travel+cool.C,dead);
          score+=20;
          score-=pv*r.risk*(1.35+defend*0.4);
          if(victim&&victim.type==='C'&&locked) score+=pv*0.92;
          if(!locked) score-=18+travel/unit*20+pv*duelHere*0.25;
          if(victim&&victim.type==='K'&&!locked&&enemyShields) score-=30;
          if(flee&&(!locked||haz.hard<travel)) score-=pv*0.95;
          if(fleeingShot&&haz.hard<travel+cool.C) score-=pv*1.65;
          actions.push({p,g,score,fire,travel,dead,guaranteed});
          continue;
        }
        const crossRisk=eventKill?0:edgeRisk(p,g,travel,dead);
        score-=pv*Math.max(r.risk,crossRisk)*(ty==='K'?3.6:1.52+defend*0.55+hold*0.44-frenzy*0.42);
        if(flee) score+=pv*(fleeingShot?2.6:0.76)*Math.max(0.33,1-curDanger/(unit*2));
        score+=feature(p,g.x,g.y,travel)-currentFeature;
        if(ty==='C') {
          const duelThere=cannonDuel(p,g.x,g.y,travel);
          const canTrade=p.ammo&&duelThere>0&&duelHere>0&&Math.abs(p.x-g.x)+Math.abs(p.y-g.y)===1;
          score-=pv*(duelThere-duelHere)*(canTrade?0.25:1.08);
          if(duelThere>0&&duelHere<0.1&&!p.ammo) score-=pv*duelThere*0.25;
        }
        if(!flee&&!guaranteed&&ty!=='K'&&(ty!=='E'||p.star>1)) {
          const depth=palDist(g.x,g.y,side);
          score-=hold*(ty==='S'?36:58+20*Math.max(0,travel/unit-1)+15*Math.max(0,depth-2));
          if(holdEnd&&lastContact>0) score-=holdEnd*(ty==='S'?70:155);
        }
        if(ty==='K') {
          if(!kingNeedsMove&&(!guaranteed||captureScore<300)) continue;
          if(!kingUnderFire&&r.risk>0.28&&curDanger>GAP*2) continue;
          if(kingNeedsMove) score+=350000;
          if(!shields&&r.risk>0.23&&r.first<travel+cool.K) {
            // Stay put if a speculative check would make us run into a
            // faster forced hit. A visible projectile still has to be dodged.
            if(!kingUnderFire&&haz.hard===BIG&&curDanger>GAP&&r.risk>0.63) continue;
            score-=55000+r.risk*80000;
          }
          score+=Math.min(4*unit,Math.max(-unit,r.first-travel-cool.K))/unit*16000;
          let escapeQuality=0;
          for(const d of dirs) {
            const x=g.x+d[0],y=g.y+d[1];
            if(!palace(x,y,side)||occupied(x,y,p.id,dead)) continue;
            score+=1800;
            if(!shields) {
              const r2=exposure(p,x,y,travel+cool.K+per.K+TICK,cool.K,dead);
              escapeQuality=Math.max(escapeQuality,1-Math.min(1,r2.risk));
            }
          }
          if(!shields) score+=escapeQuality*15500;
          score-=distance(g,{x:4,y:home+forward})*1000;
          // A rook's visible destination is its next tile, not its final stop.
          // Moving onto that tile can produce a later, losing reciprocal clash.
          for(const f of foes) if(f.moving&&(f.type==='R'||f.type==='C')&&
            f.moving.x===g.x&&f.moving.y===g.y) score-=500000;
        } else if(ty==='A') {
          if(!flee&&!captureScore) continue;
          if(shields===1) {
            if(!king.moving&&kingEta<Math.max(travel,unit*2)) continue;
            score-=780;
          }
        } else if(ty==='C'&&!p.ammo&&!flee) {
          // Moving resets the reload; let the gun finish rather than chase its pad.
          score-=180;
        }
        const besideKing=distance(g,kingPosition)===1;
        if(ty!=='K'&&ty!=='A'&&besideKing) score-=exits<=1?1250:100;
        const clearing=clearsKing&&!besideKing;
        if(clearing) score+=kingEta<unit*4?70000:650;
        // Do not land on a reserved friendly destination.
        let conflict=false;
        for(const q of own) if(q.id!==p.id&&q.moving) {
          const dest=destinations[q.id]||q.moving;
          if(dest.x===g.x&&dest.y===g.y||q.moving.x===firstX&&q.moving.y===firstY) {conflict=true;break;}
        }
        if(!conflict) actions.push({p,g,score,fire:false,travel,dead,guaranteed,clearing,firstX,firstY,clash:!!eventKill});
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
          if(r.risk>0.38) continue;
          const homeMerge=palace(g.x,g.y,side);
          const score=710+(elephantN>=cfg.eMax?180:0)+a.star*310+(homeMerge?145:0)-val(a)*r.risk*(4+hold*2);
          actions.push({p:first,g,score,travel:duration,pair:second,fire:false,firstX:g.x,firstY:g.y});
        }
      }
    }
    const out=[],used=new Set(),claimed=new Set(),paths=new Set(),arriving=[];
    let kingOrdered=false;
    const palaceRooks=own.filter(p=>p.type==='R'&&!p.moving&&palace(p.x,p.y,side));
    for(const p of own) if(p.moving&&!memory[p.id].free) {
      const d=destinations[p.id];
      arriving.push({time:d?Math.max(round(p.moving.t1)-now,d.end-now):round(p.moving.t1)-now,weight:p.type==='S'?0.5:1});
    }
    const initialRisk=king.moving?exposure(king,kingPosition.x,kingPosition.y,round(king.moving.t1)-now,cool.K,-1):kingHaz;
    const shieldStill=shields;
    actions.sort((a,b)=>b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    const preferred=Object.create(null);
    for(const a of actions) if(!(a.p.id in preferred)) preferred[a.p.id]=a.fire;
    actions.sort((a,b)=>Number(b.fire&&preferred[b.p.id])-Number(a.fire&&preferred[a.p.id])||
      b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    for(const a of actions) {
      if(a.score<=0) continue;
      const key=sq(a.g.x,a.g.y), start=sq(a.p.x,a.p.y);
      if(used.has(a.p.id)||claimed.has(key)) continue;
      if(a.pair&&used.has(a.pair.id)) continue;
      if(!a.fire&&(paths.has(key)||paths.has(sq(a.firstX,a.firstY)))) continue;
      const isFree=a.p.type==='R'&&palace(a.p.x,a.p.y,side)&&palaceRooks.some(q=>q.id!==a.p.id&&!used.has(q.id));
      const cost=a.fire||isFree?0:a.pair?2:a.p.type==='S'?0.5:1;
      if(cost>slots+1e-9||(a.fire&&slots<1)) continue;
      if(!a.fire&&a.p.type!=='K'&&!kingOrdered) {
        if(a.p.type==='A'&&shieldStill<=1+out.filter(o=>own.some(p=>p.id===o.id&&p.type==='A')).length&&kingEta<2*unit) continue;
        const b=board[start], ps=a.pair?sq(a.pair.x,a.pair.y):-1, b2=ps>=0?board[ps]:null;
        board[start]=null; if(ps>=0) board[ps]=null;
        const h=king.moving?exposure(king,kingPosition.x,kingPosition.y,round(king.moving.t1)-now,cool.K,-1):danger(king);
        board[start]=b; if(ps>=0) board[ps]=b2;
        const saved=h.source&&a.clash&&a.firstX===h.source.x&&a.firstY===h.source.y;
        if(!saved&&h.first<initialRisk.first-GAP&&
           h.first<Math.max(0,king.cdEnd-now)+(king.moving?cool.K:2*GAP)&&!a.clearing) continue;
        if(!saved&&slots-cost<1&&cost>0) {
          const deadline=Math.max(0,h.first-2*GAP);
          let freed=slots-cost+(a.travel+TICK<=deadline?cost:0);
          for(const q of arriving) if(q.time<=deadline) freed+=q.weight;
          if(freed<1&&h.first<Math.max(a.travel,per.K+cool.K+unit)&&
              (!king.moving||h.first>round(king.moving.t1)-now)) continue;
        }
      }
      if(cost&&slots-cost<1&&a.p.type!=='K'&&!a.clash&&!a.guaranteed&&a.score<2500) {
        let blocked=false;
        for(const c of gunCover) {
          if(a.p.id===c.p.id||used.has(c.p.id)||a.travel<=c.at) continue;
          if(!c.hard&&a.score>300) continue;
          let freed=slots-cost;
          for(const q of arriving) if(q.time<=c.at) freed+=q.weight;
          if(freed<1) {blocked=true;break;}
        }
        if(blocked) continue;
      }
      if(a.fire) {
        const screen=blockers(a.p.x,a.p.y,a.g.x,a.g.y,-1,-1);
        if(screen>1||screen===0&&(!(ownBond.C)||!own.some(q=>q.type==='C'&&!q.moving&&board[sq(q.x,q.y)]===q&&palace(q.x,q.y,side)))) continue;
      }
      out.push({id:a.p.id,x:a.g.x,y:a.g.y,append:false});
      used.add(a.p.id);
      claimed.add(key);
      if(!a.fire) {
        paths.add(sq(a.firstX,a.firstY));
        destinations[a.p.id]={x:a.g.x,y:a.g.y,start:now,end:now+a.travel,free:isFree};
        board[start]=null;
        if(cost) arriving.push({time:a.travel,weight:cost});
      }
      if(a.p.type==='K') kingOrdered=true;
      if(a.pair) {
        out.push({id:a.pair.id,x:a.g.x,y:a.g.y,append:false});used.add(a.pair.id);
        destinations[a.pair.id]={x:a.g.x,y:a.g.y,start:now,end:now+a.travel,free:false};
        board[sq(a.pair.x,a.pair.y)]=null;
      }
      slots-=cost;
    }
    return out;
  }};
};


