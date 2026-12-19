/* gpt6.3astra | v2.1 | second half
 * Derived from the supplied hg window scheduler, including its cannon
 * screen heuristic. All deadlines are in game time. The occupancy map
 * contains stationary pieces only. Distances in a moving snapshot describe
 * the visible leg, while destinations tracks our own complete orders.
 */
module.exports = function astra(ctx) {
  const M=Math;
  const side = ctx.side, enemy = side === 'r' ? 'b' : 'r';
  const home = side === 'r' ? 9 : 0, forward = side === 'r' ? -1 : 1;
  const kinds = ['R','H','C','E','A','K','S'];
  const memory = Object.create(null), destinations = Object.create(null);
  let quiet=null;
  const board = new Array(90).fill(null);
  const BIG = 1e12;
  const sq = (x,y) => y*9+x;
  const distance = (a,b) => M.abs(a.x-b.x)+M.abs(a.y-b.y);
  const palace = (x,y,s) => x>=3 && x<=5 && (s==='r' ? y>=7 : y<=2);
  const palDist = (x,y,s) => M.max(3-x,0,x-5)+M.max(s==='r'?7-y:y-2,0);
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  const horseSteps=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops=new Uint8Array(90), hopQueue=new Uint8Array(90);

  let lastAction=0,hopOrigin=-1;
  const interval=120;
  const trail=new Map();
  return { interval, onTurn(api) {
    const now=api.t, cfg=api.cfg, unit=cfg.moveMs, pad=160;
    const shots=api.shots||[];
    const own=api.mine(), foes=api.foes(), ownBond=api.bonds();
    const active=shots.length||api.pieces.some(p=>p.moving);
    for(const p of api.pieces) {
      const prev=memory[p.id];
      if((p.moving&&!prev?.moving)||(p.busy&&!prev?.busy)) lastAction=now-interval;
    }
    const vary=!active&&now-lastAction>=12000;
    // A settled position with no ticking cooldown or reload cannot change
    // evaluation until an arrival, spawn, phase boundary or idle deadline.
    const settled=!active&&now>M.max(4*unit,cfg.eSpawnMs)&&api.pieces.every(p=>
      p.cdEnd<=now&&!p.q&&!p.busy&&(p.type!=='C'||p.ammo));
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
          if(p.type==='E') eb.E=M.max(eb.E,p.star);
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
        moving:!!p.moving,seen:now,busy:p.busy,shotEnd};
    }
    const per={}, cool={}, ep={}, ec={};
    for(const ty of kinds) {
      const r=api.rate(ty);
      per[ty]=unit*r.spd; cool[ty]=unit*cfg.cdRatio*r.cd;
      const base=cfg.types[eb.H&&ty==='R'?'H':eb.H&&ty==='H'?'R':ty];
      ep[ty]=unit*base.spd; ec[ty]=unit*cfg.cdRatio*base.cd;
    }
    if(eb.E) ep.E=unit*[0,0.70,0.58,0.42][eb.E];
    const val=p=>api.value(p.type,p.star);
    const worth=p=>{
      const base=p.type==='K'?(enemyShields?2400:40000):
        p.type==='A'?1500:p.type==='C'?850:val(p);
      const pos=p.moving||p, d=palDist(pos.x,pos.y,side);
      return base+('RHC'.includes(p.type)&&d<=2?1000/(d+1):0);
    };
    const mineValue=p=>p.type==='K'?120000:p.type==='A'?1500:val(p);
    // Living and reviving soldiers have equal adjudication value.
    // Both armies start with the same count; omit that constant from both.
    let myMaterial=0,foeMaterial=0;
    for(const p of own) if(p.type!=='K'&&p.type!=='S') myMaterial+=val(p);
    for(const p of foes) if(p.type!=='K'&&p.type!=='S') foeMaterial+=val(p);
    const materialLead=myMaterial-foeMaterial;
    const timeFrac=now/((cfg.maxMs||600000)*1.15);
    const protect=materialLead>0&&(timeFrac>0.82||(timeFrac>0.62&&materialLead>=500)||
      (timeFrac>0.42&&materialLead>=1200));

    if(settled&&!vary) {
      if(quiet&&quiet.protect===protect&&quiet.a.length===api.pieces.length&&
        quiet.a.every((q,i)=>{const p=api.pieces[i];return p.id===q.id&&p.x===q.x&&p.y===q.y&&p.star===q.star;})) return [];
      quiet={protect,a:api.pieces};
    } else quiet=null;

    function occupied(x,y,omit,dead) {
      const p=board[sq(x,y)];
      return p && p.id!==omit && p.id!==dead ? p : null;
    }
    function blockers(ax,ay,bx,by,omit,dead) {
      if(ax!==bx&&ay!==by&&M.abs(ax-bx)!==M.abs(ay-by)) return 99;
      const dx=M.sign(bx-ax),dy=M.sign(by-ay),n=M.max(M.abs(bx-ax),M.abs(by-ay));
      let count=0;
      for(let j=1;j<n;j++) if(occupied(ax+dx*j,ay+dy*j,omit,dead)) count++;
      return count;
    }
    // Returns actual transit time for an attack, or infinity if geometry blocks it.
    function attack(p,ax,ay,bx,by,rates,direct,omit,dead) {
      const dx=bx-ax,dy=by-ay,xx=M.abs(dx),yy=M.abs(dy),ty=p.type;
      if(!xx&&!yy) return BIG;
      if(ty==='R'||ty==='C') {
        if(dx&&dy) return BIG;
        const b=blockers(ax,ay,bx,by,omit,dead);
        if(ty==='R') return b===0?(xx+yy)*rates.R:BIG;
        return b===1||(b===0&&direct)?(xx+yy)*rates.C/cfg.shotSpeed:BIG;
      }
      if(ty==='H') {
        if(xx+yy!==3||M.min(xx,yy)!==1) return BIG;
        if(occupied(ax+(xx===2?M.sign(dx):0),ay+(yy===2?M.sign(dy):0),omit,dead)) return BIG;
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
      if(f.moving) return f.moving.t1-now+ec[f.type]+(f.type==='C'&&!walking&&!f.ammo?cfg.reloadMs/3:0);
      let r=M.max(0,f.cdEnd-now);
      if(f.busy) {
        let flight=M.max(0,memory[f.id].shotEnd-now);
        if(!flight) for(const sh of shots) if(sh.side===enemy) flight=M.max(flight,sh.t1-now);
        const fast=(f.x===1||f.x===7)&&f.y===(enemy==='r'?7:2);
        return flight+ec.C+(walking?0:cfg.reloadMs/(fast?3:1));
      }
      if(f.type==='C'&&!f.ammo&&!walking) {
        const onPad=(f.x===1||f.x===7)&&f.y===(enemy==='r'?7:2);
        const reload=cfg.reloadMs/(onPad?3:1);
        const m=memory[f.id];
        r+=M.max(0,reload-(m.rest>=0?now-m.rest:0));
      }
      return r;
    }
    const info=foes.map(f=>({p:f,x:f.moving?f.moving.x:f.x,y:f.moving?f.moving.y:f.y,
      ready:ready(f,false),walkReady:ready(f,true)}));
    // A palace-bound enemy cannon can enable its partner immediately on
    // landing, even while its own weapon is cooling.
    let directAt=eb.C?0:BIG;
    if(!eb.C) for(const f of info) if(f.p.type==='C'&&f.p.moving&&palace(f.x,f.y,enemy))
      directAt=M.min(directAt,f.p.moving.t1-now);
    // A window can be hit even if the enemy could have reached it earlier and waits.
    function exposure(p,x,y,land,cd,dead,firing=false) {
      let risk=0, first=BIG, count=0;
      for(const f of info) {
        if(f.p.id===dead) continue;
        // A shell cannot be aimed at a vacant square. A cannon can
        // still intercept it by walking there before we arrive.
        const earliest=f.p.type==='C'?M.max(f.ready,land):f.ready;
        let eta=earliest+attack(f.p,f.x,f.y,x,y,ep,eb.C,p.id,dead);
        if(p.type==='K'&&f.p.type==='C'&&!eb.C&&directAt<BIG)
          eta=M.min(eta,M.max(f.ready,directAt,land)+attack(f.p,f.x,f.y,x,y,ep,true,p.id,dead));
        // A rook can turn a corner during the king's long landing cooldown.
        // Include the intermediate stop and its cooldown, with both rays clear.
        if(((land>0&&p.type==='K')||firing)&&
           f.p.type==='R'&&f.x!==x&&f.y!==y) {
          for(const c of [{x:f.x,y},{x,y:f.y}]) {
            const at=occupied(c.x,c.y,p.id,dead);
            if(at&&at.side===enemy) continue;
            if(blockers(f.x,f.y,c.x,c.y,p.id,dead)===0&&
              blockers(c.x,c.y,x,y,p.id,dead)===0) {
              eta=M.min(eta,f.ready+(M.abs(f.x-x)+M.abs(f.y-y))*ep.R+ec.R);
            }
          }
        }
        // While our destination is empty, a cannon can start an ordinary move
        // there and capture on arrival, even without ammunition or a screen.
        if(land>0&&(p.type==='K'||p.type==='R'||p.type==='C'||p.type==='E')&&f.p.type==='C'&&f.walkReady<land&&!board[sq(x,y)]&&
          (f.x===x||f.y===y)&&blockers(f.x,f.y,x,y,p.id,dead)===0&&
          (f.x!==x||f.y!==y)) {
          eta=M.min(eta,M.max(land+40,f.walkReady+(M.abs(f.x-x)+M.abs(f.y-y))*ep.C));
        }
        const m=f.p.moving;
        // A horse may move through an empty square before the king lands.
        if(p.type==='K'&&land>0&&f.p.type==='H'&&f.walkReady<land&&
           M.abs(f.x-x)+M.abs(f.y-y)===1&&f.walkReady+ep.H<=land+cd+pad)
          eta=M.min(eta,M.max(land+40,f.walkReady+ep.H));
        if(m&&m.x===x&&m.y===y) {
          const e=m.t1-now;
          if(e>=land-40&&e<=land+cd+pad) eta=M.min(eta,e);
          if(p.type==='K'&&f.ready<land&&distance(p,m)===1) eta=M.min(eta,land);
        }
        if(m&&(f.p.type==='R'||f.p.type==='C')) {
          const dx=M.sign(m.x-f.p.x),dy=M.sign(m.y-f.p.y);
          const tx=dx?x:m.x,ty=dy?y:m.y;
          const n=(tx-f.p.x)*dx+(ty-f.p.y)*dy;
          if(n>=1&&blockers(f.p.x,f.p.y,tx,ty,p.id,dead)===0) {
            const at=m.t1-now+(n-1)*ep[f.p.type];
            if(tx===x&&ty===y) {
              if(at>=land-40) eta=M.min(eta,at);
            } else if(!occupied(tx,ty,p.id,dead)) {
              eta=M.min(eta,at+ec[f.p.type]+attack(f.p,tx,ty,x,y,ep,eb.C,p.id,dead));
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
              if(at>=land-40) eta=M.min(eta,at);
              if(p.type==='K'&&at+ec.H<land) eta=M.min(eta,land);
            }
            eta=M.min(eta,at+ec.H+attack(f.p,tx,ty,x,y,ep,eb.C,p.id,dead));
          }
        }
        if(eta<first) first=eta;
        if(eta<=land+cd+pad) {
          const strength=M.min(1,M.max(0.15,(land+cd+pad-eta)/(cd+pad)));
          risk=M.max(risk,strength); count++;
        }
      }
      for(const sh of shots) if(sh.side===enemy&&sh.x===x&&sh.y===y) {
        const e=sh.t1-now;
        if(e>=land-40&&e<=land+cd+pad) {risk=1;count++;first=M.min(first,e);}
      }
      return {risk:M.min(1.5,risk+(count>1?0.12*(count-1):0)),first,count};
    }
    const threats=Object.create(null);
    function danger(p) {
      if(threats[p.id]===undefined) threats[p.id]=exposure(p,p.x,p.y,0,unit*2,-1).first;
      return threats[p.id];
    }
    // Only committed attacks require evasion. Potential attacks constrain slot use.
    function incoming(p) {
      let t=BIG;
      for(const sh of shots) if(sh.side===enemy&&sh.x===p.x&&sh.y===p.y) t=M.min(t,sh.t1-now);
      for(const f of foes) if(f.moving) {
        const m=f.moving;
        if(m.x===p.x&&m.y===p.y) t=M.min(t,m.t1-now);
        else if((f.type==='R'||f.type==='C')&&distance(m,p)===1&&
          m.x*2===p.x+f.x&&m.y*2===p.y+f.y&&ep[f.type]<240)
          t=M.min(t,m.t1-now+ep[f.type]);
      }
      return t;
    }
    const horseVolley=own.filter(p=>p.type==='H'&&!p.moving&&incoming(p)<BIG).length>1;
    // Leaving on the second leg alone lets the horse use its next knee
    // square to catch our king in cooldown. Read the first leg as a fork.
    const fork=!king.moving&&foes.some(f=>{
      const m=f.moving;
      if(f.type!=='H'||!m||distance(f,m)!==1) return false;
      const dx=m.x-f.x,dy=m.y-f.y;
      return dx?king.x===m.x+dx&&M.abs(king.y-m.y)===1:
        king.y===m.y+dy&&M.abs(king.x-m.x)===1;
    });
    const kingHit=king.moving?BIG:incoming(king);
    const kingEta=king.moving?BIG:danger(king);
    const kingPosition=king.moving?king.moving:king;
    let exits=0;
    for(const d of dirs) {
      const x=kingPosition.x+d[0],y=kingPosition.y+d[1];
      if(palace(x,y,side)&&!board[sq(x,y)]) exits++;
    }
    const available=own.filter(p=>!p.moving&&!p.busy&&now>=p.cdEnd&&!p.q);
    let slots=M.max(0,cfg.maxMov-moving);
    const freeRookReady=ownBond.R&&available.some(p=>p.type==='R'&&palace(p.x,p.y,side));
    if(!available.length||(!slots&&!freeRookReady)) return [];
    const k=targetKing.moving||targetKing;
    if(hopOrigin!==sq(k.x,k.y)) {
      hopOrigin=sq(k.x,k.y);
      horseHops.fill(99);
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
        s-=M.abs(x-4)*3;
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

    // In fast games a fixed extra decision of delay can erase the entire
    // countershot window. Round each leg to the 40 ms simulation step.
    const approach=80*M.ceil(per.C/40);
    const salvo=interval*M.ceil((approach+cool.C)/interval);
    const margin=2*per.C/cfg.shotSpeed;
    const deploy=margin<3*interval?salvo+40-approach:cool.C+180;
    const actions=[];
    const single=cfg.maxMov===1;
    const exposedVolley=single&&cool.C+interval>=2*per.C-margin;
    const observe=exposedVolley&&(side==='b'||7*per.C/cfg.shotSpeed+interval>=2*per.C);
    if(now===0&&observe) return [];
    if(now===(observe?interval:0)&&(single||cfg.maxMov===2&&7*per.C/cfg.shotSpeed+pad<2*per.E)&&(!observe||shots.length||!active)) {
      return own.filter(p=>p.type==='C'&&p.ammo).flatMap(p=>api.legal(p.id)
        .filter(g=>g.kind==='fire'&&board[sq(g.x,g.y)]?.type==='H')
        .map(g=>({id:p.id,x:g.x,y:g.y})));
    }
    const centerY=home+2*forward;
    const es=own.filter(p=>p.type==='E');
    const gOf=p=>p.moving||p;
    const atCenter=g=>g.x===4&&g.y===centerY;
    const wings=es.filter(e=>e.star===2&&gOf(e).y===home+5*forward);
    // The advanced elephant can only return via the palace centre.
    // When the enemy rook gains this file, cancel staging before it is trapped.
    const endangered=wings.find(e=>foes.some(f=>
        f.type==='C'&&f.moving&&f.x!==f.moving.x&&
          2*f.moving.x-f.x===gOf(e).x&&M.abs(f.y-gOf(e).y)<=4||
        f.type==='C'&&gOf(f).x===gOf(e).x&&distance(gOf(f),gOf(e))<=4&&
           (eb.C||f.moving)&&blockers(gOf(f).x,gOf(f).y,gOf(e).x,gOf(e).y,-1,-1)<=1||
        f.type==='R'&&gOf(f).x===gOf(e).x&&distance(gOf(f),gOf(e))<=5||
        f.type==='H'&&(attack(f,gOf(f).x,gOf(f).y,gOf(e).x,gOf(e).y,ep,false,-1,-1)<BIG||
          f.moving&&(distance(f.moving,gOf(e))===0||
             distance(f,f.moving)===1&&distance(f,gOf(e))===3&&distance(f.moving,gOf(e))===2))));
    const needPairs=cfg.maxMov>=2&&es.filter(e=>e.star>=2).length<3;
    const centerPiece=es.find(p=>atCenter(gOf(p)));
    const homePair=es.filter(p=>p.star===1&&!p.moving&&p.y===home).length===2;
    const eye=g=>g.y===home+forward&&M.abs(g.x-4)===1;
    const staging=cfg.maxMov>=2&&needPairs&&!centerPiece&&es.some(e=>e.star===1&&e.y===home);
    const outer=es.find(e=>e.star===1&&!e.moving&&e.y===centerY&&M.abs(e.x-4)===4);
    const stuck=outer&&centerPiece&&centerPiece.star===1&&!centerPiece.moving&&
        es.some(e=>e.star===1&&e.y===home&&!e.moving&&M.abs(outer.x-e.x)===2);
    const canWing=(x,y)=>!foes.some(p=>p.type==='C'&&gOf(p).x===x&&
        blockers(gOf(p).x,gOf(p).y,x,y,-1,-1)<=1);
    // When both wings are free, keep the home pair intact for a second
    // central merge. The two upgraded wings can then meet in our palace.
    const doubleWing=cfg.maxMov>=2&&!endangered&&homePair&&!outer&&
      now<cfg.drawMs&&[1,7].every(x=>canWing(x,home+5*forward)&&
        !foes.some(p=>p.type==='R'&&gOf(p).x===x))&&
      !es.some(e=>e.star>=3);
    const assembling=doubleWing&&wings.length===2&&
      M.max(...wings.map(e=>e.moving?e.moving.t1+cool.E:e.cdEnd),now)+3*unit<cfg.drawMs;
    const pathOpen=es.some(e=>e.star===2||e.moving&&atCenter(e.moving))&&
      !es.some(e=>e.star===3)&&now<cfg.drawMs&&
      es.filter(e=>e.star>1).length<=2&&enemyShields===2&&foes.filter(p=>p.type==='C').length===2;
    // Clear a single friendly obstruction only if the opposite route is
    // also denied. A soldier advancing along that line may still obstruct it.
    const unjam=new Set();
    if(centerPiece?.star===2&&!centerPiece.moving&&needPairs&&!endangered) {
      for(const s of [-1,1]) {
        const x=4+s*3,y=home+forward*5;
        if(!canWing(x,y)||canWing(8-x,y)) continue;
        const a=board[sq(4+s,centerY+forward)],b=board[sq(4+2*s,centerY+2*forward)];
        const q=a||b;
        if(!(a&&b)&&q&&q.side===side&&'RCHS'.includes(q.type)) unjam.add(q.id);
      }
    }
    function economy(p,g,r) {
      if(endangered) {
        if(p===endangered&&atCenter(g)) return 4500;
        if(atCenter(g)) return -5000;
        if(atCenter(p)&&p.star===1&&!r.count) return 1800;
      }
      if(p.star===1&&doubleWing&&centerPiece?.star===2) return -5000;
      if(p.star===3) return -4000;
      if(p.star===2) {
        if(atCenter(p)&&elephantN===1&&now+3*per.E<cfg.eSpawnMs) return -2000;
        if(atCenter(p)&&needPairs&&r.count===0&&canWing(g.x,g.y)&&
            !foes.some(f=>f.type==='R'&&gOf(f).x===g.x)) return 2800;
        if(p.y===home&&r.count===0&&elephantN<cfg.eMax) return 1500;
        return -3000;
      }
      if(cfg.maxMov===1) return p.y===home&&elephantN<cfg.eMax?500:-500;
      if(homePair&&needPairs&&!centerPiece&&!outer) return -2000;
      if(stuck&&M.abs(outer.x-g.x)>4&&!r.count&&
         (atCenter(p)&&g.y===home||p.y===home&&g.y===centerY)) return 1700;
      if(outer&&!centerPiece&&atCenter(g)&&M.abs(p.x-outer.x)===2) return 2350;
      if(centerPiece&&centerPiece.star===2&&p.y===home&&es.every(e=>e.star===1||atCenter(gOf(e)))) return 1300;
      if(!centerPiece&&atCenter(g)&&es.some(e=>e.id!==p.id&&e.star===1&&gOf(e).y===centerY)) return 1850;
      if(p.y===home&&elephantN<cfg.eMax) {
        if(atCenter(g)&&!centerPiece) return 800;
        if(!es.some(e=>e!==p&&e.y===centerY&&e.x!==4&&e.star===1)) return 520;
        return 180;
      }
      return -750;
    }
    const flights=foes.filter(f=>f.moving);
    for(const p of available) {
      const ty=p.type,pv=mineValue(p);
      const hit=incoming(p);
      // For a king the cooldown can exceed a pursuer's entire next move.
      // Start on the first visible commitment to outrun the follow-up.
      const flee=ty==='K'&&fork||hit<=M.max(180,unit*.24)||hit<BIG&&(ty==='K'||ty==='H'&&horseVolley);
      const clearsKing=ty!=='K'&&!king.moving&&distance(p,king)===1&&exits===0;
      const currentFeature=feature(p,p.x,p.y,0);
      const legal=api.legal(p.id);
      for(const g of legal) {
        const fire=g.kind==='fire'||g.kind==='shoot';
        if(fire&&!p.ammo) continue;
        if(ty==='C'&&cfg.maxMov>=3&&now<deploy) continue;
        const victim=board[sq(g.x,g.y)];
        const travel=fire?distance(p,g)*per.C/cfg.shotSpeed:
          ty==='H'?2*per.H:ty==='E'?M.abs(g.x-p.x)*per.E:
          ty==='R'||ty==='C'?distance(p,g)*per[ty]:per[ty];
        const dead=victim&&victim.side===enemy?victim.id:-1;
        let r=exposure(p,fire?p.x:g.x,fire?p.y:g.y,fire?0:travel,fire?travel+cool.C:cool[ty],fire?-1:dead,fire);
        let score=-32-travel/unit*8, guaranteed=false, captureScore=0;
        let eventKill=null;
        // First leg is what participates in a reciprocal collision.
        let firstX=g.x,firstY=g.y;
        if(!fire&&(ty==='R'||ty==='C')) {firstX=p.x+M.sign(g.x-p.x);firstY=p.y+M.sign(g.y-p.y);}
        if(!fire&&ty==='H') {firstX=p.x+(M.abs(g.x-p.x)===2?M.sign(g.x-p.x):0);firstY=p.y+(M.abs(g.y-p.y)===2?M.sign(g.y-p.y):0);}
        for(const f of flights) {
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
          const lockedUntil=ready(victim,true);
          guaranteed=travel+40<lockedUntil || (busyAtArrival+(victim.type==='S' ? 0.5 : 1)>cfg.maxMov&&!(victim.type==='R'&&palace(g.x,g.y,enemy)));
          if(!fire&&!guaranteed&&cfg.intercept&&cfg.policy!=='earlier') {
            const back=attack(victim,g.x,g.y,p.x,p.y,ep,false,p.id,dead);
            if(back<BIG&&victim.type!=='C'||'RC'.includes(ty)&&'RC'.includes(victim.type)) score-=pv*3;
          }
          let probability=guaranteed?1:victim.type==='K'?0.008:victim.type==='A'?0.20:0.04;
          captureScore=M.max(captureScore,worth(victim)*probability);
        }
        // A horse's leg and each intermediate rook/cannon tile also make
        // captures. Intercept an announced landing and continue to safety.
        let sweep=0;
        if(!fire&&('RCH'.includes(ty))) {
          const n=ty==='H'?2:distance(p,g);
          const dx=firstX-p.x,dy=firstY-p.y;
          for(const f of flights) {
            const m=f.moving;
            const k=(m.x-p.x)*dx+(m.y-p.y)*dy;
            if(k<1||k>=n||m.x!==p.x+k*dx||m.y!==p.y+k*dy) continue;
            const at=k*per[ty]+(k-1)*20;
            if(m.t1-now+35>=at||at+k*20+40>=m.t1-now+ec[f.type]) continue;
            const certain=!('RC'.includes(f.type)||f.type==='H'&&distance(f,m)===1);
            const value=worth(f)*(certain?1.25:0.12);
            if(value>sweep) sweep=value;
            if(certain) guaranteed=true;
          }
        }
        captureScore+=sweep;
        if(protect&&ty!=='K'&&dead>=0&&!guaranteed&&victim.type!=='K'&&!flee) continue;
        // The king must not chase a piece that can thaw, leave, and counterattack.
        if(ty==='K'&&dead>=0&&!guaranteed&&!eventKill&&!flee) continue;
        score+=captureScore;
        if(fire) {
          const locked=guaranteed;
          if(protect&&dead>=0&&!locked&&victim.type!=='K'&&victim.type!=='A') continue;
          if(locked) r=exposure(p,p.x,p.y,0,travel+cool.C,dead,true);
          if(hit<travel+cool.C+pad&&!locked) continue;
          if(!locked&&victim&&victim.type==='C') continue;
          if(!locked&&r.count) continue;
          if(!locked&&victim&&victim.type==='H'&&!palace(victim.x,victim.y,enemy)) continue;
          score+=35;
          score-=pv*(r.count?1.5:0);
          if(flee&&!locked) score-=pv*0.7;
          actions.push({p,g,score,fire,travel,dead,guaranteed});
          continue;
        }
        // Palace control cannot compensate for a cannon lost on arrival.
        if(ty==='C'&&r.count&&!flee&&!captureScore) continue;
        if(ty!=='K'&&r.count&&!flee&&!guaranteed) score-=pv*2;
        if(hit<BIG&&!flee&&!eventKill&&!guaranteed&&r.count) continue;
        score-=pv*r.risk*(ty==='K'?4:1.6+(protect?2.4:0));
        if(flee&&ty!=='K') score+=pv*4+600;
        if(eventKill) score+=2000;
        score+=feature(p,g.x,g.y,travel)-currentFeature;
        if(ty==='K') {
          if(!flee&&!eventKill&&!(guaranteed&&!r.count)) continue;
          score+=3000000;
          if(eventKill) score+=350000;
          if(victim&&!guaranteed&&ready(victim,true)<travel+pad) {
            // A horse can reverse the king's edge with just its first leg.
            const counter='RCH'.includes(victim.type)||
              attack(victim,g.x,g.y,p.x,p.y,ep,false,p.id,victim.id)<BIG;
            if(counter) score-=1300000;
          }
          if(!eventKill) {
            for(const f of info) if(f.p.type==='S'&&distance(f,g)===2&&f.walkReady+2*ep.S+ec.S<travel+cool.K+pad)
              score-=60000;
          }
          if(r.count) score-=150000;
          score+=M.min(4*unit,M.max(-unit,r.first-travel-cool.K))/unit*12000;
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
          if(shields===1&&(kingHit<per.A||king.moving||king.cdEnd>now)&&!flee) continue;
        } else if(ty==='C'&&!p.ammo&&!flee) {
          // Moving resets the reload; let the gun finish rather than chase its pad.
          score-=180;
        }
        if(observe&&now===interval&&ty==='C'&&palace(g.x,g.y,side)&&distance(p,g)===2&&
           !foes.some(f=>f.type==='C'&&f.moving&&f.x===p.x)) score+=5000;
        if(ty==='C'&&cfg.maxMov>=3&&now>=deploy&&now<deploy+interval&&palace(g.x,g.y,side)&&distance(p,g)===2) score+=4000;
        if(!flee&&ty==='C'&&!fire&&ownBond.C&&!palace(p.x,p.y,side)) score-=1600;
        if(ty==='C'&&!flee&&!fire&&p.y===centerY&&palace(g.x,g.y,side)&&own.some(e=>e.type==='C'&&e.moving&&palace(gOf(e).x,gOf(e).y,side))) score-=2000;
        if(!flee&&!guaranteed&&ty==='E') score+=economy(p,g,r);
        if(!flee&&ty!=='E'&&atCenter(g)) score-=1800;
        // Convert a lead into a palace attack. Free the horse legs and send
        // the knights on routes that reduce the number of hops to the king.
        if(!flee&&!r.count&&!protect&&now>M.max(unit*4,cfg.eSpawnMs)&&
           !pathOpen&&(cfg.maxMov>=3||cfg.maxMov===2&&materialLead>=600)&&(materialLead>=250||!enemyShields||foes.filter(e=>e.type==='C').length<2)) {
          const dist=palDist(g.x,g.y,enemy), gain=palDist(p.x,p.y,enemy)-dist;
          if(ty==='S'&&!p.turned&&gain>0) score+=160+gain*65-(p.revives||0)*28;
          if(ty==='H') {
            const hops=horseHops[sq(p.x,p.y)]-horseHops[sq(g.x,g.y)];
            score+=gain*110+hops*105+(dist<=2?80:0);
            if(attack(p,g.x,g.y,gOf(targetKing).x,gOf(targetKing).y,per,false,p.id,-1)<BIG) score+=550;
          }
          if(ty==='R'&&p.y===home&&g.y===home&&M.abs(p.x-4)===4&&distance(p,g)===1) score+=310;
          if(ty==='R'&&gain>0&&dist<=3&&travel<=unit*4) score+=gain*55;
        }
        if(staging&&'HCR'.includes(ty)&&eye(p)&&!eye(g)&&!atCenter(g)&&!r.count&&!flee) {
          if(es.some(e=>e.star===1&&e.y===home&&M.abs(e.x-p.x)===1)) score+=2400;
        }
        if(!guaranteed&&eye(g)&&needPairs&&ty!=='K') score-=flee?280:900;
        if(pathOpen&&!flee&&!guaranteed&&ty!=='E'&&M.abs(g.x-4)===M.abs(g.y-centerY)&&
           M.abs(g.x-4)>0&&M.abs(g.x-4)<=2) score-=1400;
        if(unjam.has(p.id)&&!flee&&!r.count&&!eye(g)&&!atCenter(g)&&
           M.abs(g.x-4)!==M.abs(g.y-centerY)) score+=2300;
        const besideKing=distance(g,kingPosition)===1;
        if(ty!=='K'&&ty!=='A'&&besideKing) score-=exits<=1?1600:180;
        const clearing=clearsKing&&!besideKing;
        if(clearing) score+=kingEta<unit*4?70000:650;
        if(protect&&ty!=='K'&&ty!=='A'&&!clearing) {
          const retreat=palDist(p.x,p.y,side)-palDist(g.x,g.y,side);
          score+=retreat*(180+M.min(500,materialLead*0.3));
          if(retreat>0&&r.risk<0.05) score+=120;
        }
        // Do not land on a reserved friendly destination.
        let conflict=false;
        for(const q of own) if(q.id!==p.id&&q.moving) {
          const dest=destinations[q.id]||q.moving;
          if(dest.x===g.x&&dest.y===g.y) {conflict=true;break;}
        }
        if(!conflict) actions.push({p,g,score,fire:false,travel,dead,guaranteed,clearing});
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
          if((assembling||endangered)&&a.star===1&&atCenter(g)) continue;
          const duration=(a.star+1)*per.E;
          const bk=sq(b.x,b.y),saved=board[bk];
          board[bk]=null;
          const r=exposure(a,g.x,g.y,duration,2*cool.E,-1);
          board[bk]=saved;
          if(r.count||es.some(p=>p.moving&&distance(p.moving,g)===0)) continue;
          if(g.y===home+4*forward&&foes.some(f=>f.type==='S'&&gOf(f).x===g.x&&distance(gOf(f),g)<2)) continue;
          const score=(a.star===2?8000:atCenter(g)?4800:g.y===home?3300:2000)+(elephantN>=cfg.eMax?250:0)+a.star*100-val(a)*r.risk*3;
          actions.push({p:first,g,score,travel:duration,pair:second,fire:false});
        }
      }
    }
    const out=[],used=new Set(),claimed=new Set();
    let kingOrdered=false;
    const urgent=own.filter(p=>!p.moving&&p.type!=='S'&&incoming(p)<BIG&&p.cdEnd<now+incoming(p));
    const release=own.filter(p=>p.moving&&p.type!=='S').map(p=>p.moving.t1-now+
      ('RC'.includes(p.type)&&destinations[p.id]?distance(p.moving,destinations[p.id])*per[p.type]:0));
    // Time until a full slot is actually free, including two half-cost
    // soldiers. A queued or stalled mover is never credited early.
    const commitments=[];
    for(const q of own) if(q.moving){
      const end=destinations[q.id]||q.moving;
      let legs='RC'.includes(q.type)?distance(end,q.moving):q.type==='H'&&distance(end,q.moving)>0?1:0;
      commitments.push({eta:q.moving.t1-now+legs*(per[q.type]+40),cost:q.type==='S' ? 0.5 : 1});
    }
    function unlocked(a,cost) {
      let left=slots-cost;
      if(left>=1) return 0;
      const all=commitments.concat({eta:a.travel+40*distance(a.p,a.g),cost}).sort((u,v)=>u.eta-v.eta);
      for(const f of all) if((left+=f.cost)>=1) return f.eta;
      return BIG;
    }
    let slotDeadline=M.min(kingEta,...urgent.map(incoming));
    // A visible enemy battery can make a guaranteed capture if the last
    // slot stays busy past its flight. Include the next leg after landing.
    for(const q of own) if('RHCA'.includes(q.type)&&!q.moving&&!q.busy){
      const eta=danger(q);
      if(eta>q.cdEnd-now) slotDeadline=M.min(slotDeadline,eta);
    }
    // A firing gun uses no travel weight, but still needs one open
    // launch slot. Protect a pending countershot until the gun cools.
    let batteryDue=BIG;
    for(const gun of own) if(gun.type==='C'&&gun.ammo) {
      const loc=gun.moving?destinations[gun.id]:gun;
      if(!loc||!palace(loc.x,loc.y,side)) continue;
      const when=gun.moving?gun.moving.t1-now+distance(loc,gun.moving)*per.C+cool.C:M.max(0,gun.cdEnd-now);
      for(const f of info) if(f.p.type==='C'&&f.p.busy&&
          when+attack(gun,loc.x,loc.y,f.x,f.y,per,true,gun.id,-1)+40<f.walkReady)
        batteryDue=M.min(batteryDue,when);
    }
    slotDeadline=M.min(slotDeadline,batteryDue);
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
    for(const a of actions) {
      if(a.p.type==='C'||a.p.type==='K'||a.dead>=0||a.clearing) continue;
      if(!isScreen(a.g.x,a.g.y)&&!isScreen(a.p.x,a.p.y)) a.score-=70;
    }

    // Rank only after all branch filters and bonuses have been applied.
    actions.sort((a,b)=>b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    const preferred=Object.create(null);
    for(const a of actions) if(!(a.p.id in preferred)) preferred[a.p.id]=a.fire;
    actions.sort((a,b)=>Number(b.fire&&preferred[b.p.id])-Number(a.fire&&preferred[a.p.id])||
      b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    for(const a of actions) {
      if(a.score<=0||used.has(a.p.id)||claimed.has(sq(a.g.x,a.g.y))) continue;
      if(a.pair&&used.has(a.pair.id)) continue;
      if(vary&&!a.fire&&!a.pair&&!a.guaranteed&&!a.clearing&&trail.get(a.p.id)?.[0]===sq(a.g.x,a.g.y)) continue;
      const freeRook=!a.fire&&!a.pair&&a.p.type==='R'&&palace(a.p.x,a.p.y,side)&&
        ownBond.R&&palaceRLeft>0;
      const cost=a.fire?0:a.pair?2:a.p.type==='S'?0.5:freeRook?0:1;
      if(cost>slots+1e-9||(a.fire&&slots<1)) continue;
      if(cost&&!a.guaranteed&&a.p.type!=='K'&&!a.clearing&&!urgent.includes(a.p)&&urgent.length) {
        const demands=urgent.filter(p=>!used.has(p.id)&&incoming(p)<=a.travel+pad);
        if(slots-cost<demands.length&&demands.length>=2) continue;
        // An escape can occupy the final slot just before our countershot.
        if(batteryDue+pad<a.travel&&demands.some(p=>incoming(p)<=batteryDue+pad)&&
           slots-cost<=demands.length&&cfg.maxMov>=3) continue;
      }
      if(cost&&slots-cost<1&&a.p.type!=='K'&&!a.clearing) {
        const openAt=unlocked(a,cost)+pad;
        const mate=a.guaranteed&&a.dead===targetKing.id&&!enemyShields;
        if(!kingOrdered&&kingEta<=openAt&&!mate) continue;
        if(!a.guaranteed&&!urgent.includes(a.p)) {
          if(cfg.maxMov>=3&&openAt>=slotDeadline) continue;
          // With only one or two slots, allow a spawn cycle when neither
          // the king nor a battery can be taken during the elephant flight.
          const develop=cfg.maxMov<=2&&a.p.type==='E'&&kingEta>a.travel+pad&&
            !urgent.length&&!own.some(q=>q.type==='C'&&!q.moving&&danger(q)<=a.travel+pad);
          if(!develop&&!kingOrdered&&M.min(...release,a.travel)+pad>=slotDeadline) continue;
        }
      }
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
      if(cost>=1) release.push(a.travel);
      if(cost>0) commitments.push({eta:a.travel+40*distance(a.p,a.g),cost});
      slots-=cost;
    }
    // Stalemate breaker independent of the normal score thresholds.
    // Search even low-priority moves, including palace pieces and elephants.
    if(!out.length&&vary) {
      let choice=null,best=-BIG;
      for(const p of available) {
        const ty=p.type,past=trail.get(p.id)||[];
        const before=feature(p,p.x,p.y,0);
        for(const g of api.legal(p.id)) {
          if(g.kind==='shoot'||g.kind==='fire') {
            const lock=distance(p,g)*per.C/cfg.shotSpeed+cool.C;
            if(p.ammo&&danger(p)>lock+pad&&best<-1800) {
              best=-1800;choice={id:p.id,x:g.x,y:g.y};
            }
            continue;
          }
          if(past[0]===sq(g.x,g.y)) continue;
          const d=distance(p,g);
          const t=per[ty]*(ty==='E'?p.star+1:ty==='H'?2:'RC'.includes(ty)?d:1);
          const legs=ty==='H'?2:'RC'.includes(ty)?d:1;
          const settled=legs*40*M.ceil(t/legs/40);
          const freeAt=interval*M.ceil(settled/interval);
          if(ty!=='K'&&slots<2&&freeAt>=kingEta) continue;
          const v=board[sq(g.x,g.y)];
          if(v&&ready(v,true)<t+40&&attack(v,g.x,g.y,p.x,p.y,ep,false,p.id,v.id)<BIG) continue;
          const risk=exposure(p,g.x,g.y,t,cool[ty],v?v.id:-1);
          if(risk.count) continue;
          if(ty!=='K'&&distance(g,king)===1&&exits<=1) continue;
          let gain=feature(p,g.x,g.y,t)-before;
          if(ty==='S') gain+=p.turned?120:420;
          if(pathOpen&&ty!=='E'&&M.abs(g.x-4)===M.abs(g.y-centerY)&&M.abs(g.x-4)<=2) gain-=1250;
          if(ty==='H') gain+=100;
          if(ty==='A'||ty==='K') gain-=1300;
          if(ty==='E') gain-=p.star*350;
          if(past.includes(sq(g.x,g.y))) gain-=800;
          // Avoid committing the only slot under a ready gun.
          // Both sides see the same initial snapshot. A reaction to this
          // move can only start on a later decision, not on this tick.
          if(slots<2&&slotDeadline<settled-40&&danger(p)>slotDeadline) continue;
          if(gain>best) {best=gain;choice={id:p.id,x:g.x,y:g.y};}
        }
      }
      if(choice){out.push(choice);destinations[choice.id]=choice;}
    }
    if(out.length) {lastAction=now;quiet=null;}
    for(const o of out) {
      const p=own.find(q=>q.id===o.id);
      if(p.type!=='C'||!board[sq(o.x,o.y)]) trail.set(p.id,[sq(p.x,p.y),...(trail.get(p.id)||[]).slice(0,3)]);
    }
    // Launch the short flights before the elephant granting their speed
    // bonus departs. Shots must still be the first orders of the batch.
    function priority(o) {
      const p=own.find(q=>q.id===o.id);
      if(p.type==='C'&&board[sq(o.x,o.y)]) return -1;
      return p.type==='E'&&atCenter(p)?1:0;
    }
    out.sort((a,b)=>priority(a)-priority(b));
    return out;
  }};
};
