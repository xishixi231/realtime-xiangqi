/* ============================================================================
   这是你的程序。程序部分只改这一个文件；作品说明填写在同目录的 meta.json。
   这是赛季 6 统一基模（hg），可以直接在本文件上改。

   跑一下看看：
     node clock.js
    node runner/cli.js check --bot bots/submissions/step5/bot.js

   想看它和别人打：
     node runner/cli.js spar --bot bots/submissions/step5/bot.js --games 6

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
  const GAP = 120, TICK = 40;
  const round = ms => Math.ceil((ms-1e-7)/TICK)*TICK;
  const clamp = (v,lo,hi) => Math.max(lo,Math.min(hi,v));
  let priorAlive = [], lastExchange = 0, lastAction = 0, quietSince = 0;
  let hadTransit = false, lastMoves = Object.create(null);
  const sq = (x,y) => y*9+x;
  const distance = (a,b) => Math.abs(a.x-b.x)+Math.abs(a.y-b.y);
  const palace = (x,y,s) => x>=3 && x<=5 && (s==='r' ? y>=7 : y<=2);
  const palDist = (x,y,s) => Math.max(3-x,0,x-5)+Math.max(s==='r'?7-y:y-2,0);
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  const horseSteps=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops=new Uint8Array(90), hopQueue=new Uint8Array(90);

  return { interval: 160, onTurn(api) {
    const now=api.t, cfg=api.cfg, unit=cfg.moveMs, pad=GAP+TICK;
    const shots=api.shots||[];
    const own=api.mine(), foes=api.foes(), ownBond=api.bonds();
    const present=new Set();
    for(const p of api.pieces) {present.add(p.id);known.set(p.id,{type:p.type,side:p.side});}
    for(const s of [side,enemy]) for(const id of pending[s]) if(present.has(id)) pending[s].delete(id);
    for(const [id,rec] of known) if(rec.type==='S'&&!present.has(id)) pending[rec.side].add(id);
    const king=own.find(p=>p.type==='K'), targetKing=foes.find(p=>p.type==='K');
    if (!king || !targetKing) return [];
    const transit=shots.length>0||api.pieces.some(p=>p.moving);
    if(transit) {lastAction=now;quietSince=0;}
    else if(!hadTransit) quietSince=quietSince||now;
    hadTransit=transit;
    const stagnant=!transit&&now-Math.max(lastAction,quietSince)>=12000;
    const liveIds=new Set(api.pieces.map(p=>p.id));
    for(const p of priorAlive) if(!liveIds.has(p.id)) {
      const merged=p.type==='E'&&p.moving&&api.pieces.some(q=>q.side===p.side&&q.type==='E'&&q.star===p.star+1&&q.x===p.moving.x&&q.y===p.moving.y);
      if(!merged) {lastExchange=now;break;}
    }
    priorAlive=api.pieces;
    board.fill(null);
    let moving=0, foeMoving=0, earliestFoe=BIG, shields=0, enemyShields=0, elephantN=0;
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
        if(p.moving) {
          foeMoving+=p.type==='S'?0.5:1;
          earliestFoe=Math.min(earliestFoe,Math.max(TICK,round(p.moving.t1)-now));
        }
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
          if(start<=now+TICK&&start>=(old?old.seen:now-GAP)-TICK&&start>latest) {
            latest=start;shotEnd=sh.t1;
          }
        }
      }
      const sig=p.moving?p.x+','+p.y+'>'+p.moving.x+','+p.moving.y+':'+p.moving.t1:'';
      memory[p.id]={rest:resting ? (old&&old.rest>=0?old.rest:now) : -1,
        seen:now,busy:p.busy,shotEnd,sig,moveSeen:sig&&old&&old.sig===sig?old.moveSeen:now};
    }
    const per={}, cool={}, ep={}, ec={}, raw={};
    for(const ty of kinds) {
      const r=api.rate(ty);
      raw[ty]=unit*r.spd; per[ty]=round(raw[ty]); cool[ty]=round(unit*cfg.cdRatio*r.cd);
      const base=cfg.types[eb.H&&ty==='R'?'H':eb.H&&ty==='H'?'R':ty];
      ep[ty]=round(unit*base.spd); ec[ty]=round(unit*cfg.cdRatio*base.cd);
    }
    if(eb.E) ep.E=round(unit*[0,0.70,0.58,0.42][eb.E]);
    const val=p=>api.value(p.type,p.star);
    let myMaterial=0,foeMaterial=pending[enemy].size*100;
    for(const p of own) if(p.type!=='K') myMaterial+=val(p);
    for(const p of foes) if(p.type!=='K') foeMaterial+=val(p);
    myMaterial+=pending[side].size*100;
    const materialLead=myMaterial-foeMaterial;
    const defend=clamp((materialLead-220)/950,0,1);
    const press=clamp((270-materialLead)/850,0,1);
    const finishBy=Math.min(cfg.maxMs||600000,lastExchange+(cfg.drawMs||90000));
    const frenzy=press>0?clamp(1-(finishBy-now)/Math.max(12000,unit*9),0,1):0;
    const enemyE=foes.filter(p=>p.type==='E').length;
    const hold=clamp((materialLead-Math.max(0,(cfg.eMax||4)-enemyE)*200-380)/750,0,1);
    const holdEnd=materialLead>0?clamp(1-(finishBy-now)/Math.max(5000,unit*4),0,1):0;
    const invasionValue=q=>{
      const z=q.moving||q,d=palDist(z.x,z.y,side);
      return (q.type==='S'?245:q.type==='H'?430:q.type==='R'||q.type==='C'?370:85)*
        (shields?0.75:1.6)*(1+defend)*Math.max(0,(3-d)/3);
    };
    const worth=p=>{
      const base=p.type==='K'?(enemyShields?2400:40000):
        p.type==='A'?1500:p.type==='C'?850:p.type==='S'?70+27*Math.min(p.revives||0,3):val(p);
      const pos=p.moving||p, d=palDist(pos.x,pos.y,side);
      return base+('RHC'.includes(p.type)&&d<=2?1000/(d+1):0)+invasionValue(p);
    };
    const mineValue=p=>p.type==='K'?120000:p.type==='A'?1500:p.type==='S'?55+18*Math.min(p.revives||0,3):
      p.type==='E'?val(p)*(p.star>=3?1.35:p.star===2?1.15:1)*(1+defend*0.18):val(p)*(1+defend*0.18);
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
      if(f.moving) return round(f.moving.t1)-now+ec[f.type];
      let r=Math.max(0,round(f.cdEnd)-now);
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
      const weight=f.type==='S'?0.5:1;
      if(cfg.maxMov-foeMoving+1e-9<weight&&!(f.type==='R'&&eb.R&&palace(f.x,f.y,enemy)))
        r=Math.max(r,Math.min(earliestFoe,unit*2));
      return r;
    }
    function escapeDelay(f) {
      const weight=f.type==='S'?0.5:1;
      let r=ready(f,true);
      if(cfg.maxMov-foeMoving+1e-9<weight&&!(f.type==='R'&&eb.R&&palace(f.x,f.y,enemy)))
        r=Math.max(r,earliestFoe);
      return r;
    }
    const info=foes.map(f=>({p:f,x:f.moving?f.moving.x:f.x,y:f.moving?f.moving.y:f.y,
      ready:ready(f,false),walkReady:ready(f,true)}));
    // A window can be hit even if the enemy could have reached it earlier and waits.
    function exposure(p,x,y,land,cd,dead) {
      let risk=0, first=BIG, hard=BIG, count=0, source=null;
      const high=land+cd+pad;
      for(const f of info) {
        if(f.p.id===dead) continue;
        let eta=f.ready+attack(f.p,f.x,f.y,x,y,ep,eb.C,p.id,dead);
        if(land>0&&p.type==='K'&&f.p.type==='R'&&f.x!==x&&f.y!==y) {
          for(const c of [{x:f.x,y},{x,y:f.y}]) {
            const at=occupied(c.x,c.y,p.id,dead);
            if(at&&at.side===enemy) continue;
            if(blockers(f.x,f.y,c.x,c.y,p.id,dead)===0&&blockers(c.x,c.y,x,y,p.id,dead)===0)
              eta=Math.min(eta,f.ready+(Math.abs(f.x-x)+Math.abs(f.y-y))*ep.R+ec.R);
          }
        }
        if(land>0&&p.type==='K'&&f.p.type==='C'&&f.walkReady<land&&!board[sq(x,y)]&&
          (f.x===x||f.y===y)&&blockers(f.x,f.y,x,y,p.id,dead)===0&&(f.x!==x||f.y!==y))
          eta=Math.min(eta,Math.max(land+TICK,f.walkReady+(Math.abs(f.x-x)+Math.abs(f.y-y))*ep.C));
        const m=f.p.moving;
        if(m&&m.x===x&&m.y===y) {
          const e=round(m.t1)-now;
          if(e>=land-TICK&&e<=high) {eta=Math.min(eta,e);hard=Math.min(hard,e);source=f.p;}
          if(p.type==='K'&&f.ready<land&&distance(p,m)===1) eta=Math.min(eta,land);
        }
        if(m&&(f.p.type==='R'||f.p.type==='C')) {
          const dx=Math.sign(m.x-f.p.x),dy=Math.sign(m.y-f.p.y);
          const tx=dx?x:m.x,ty=dy?y:m.y;
          const n=(tx-f.p.x)*dx+(ty-f.p.y)*dy;
          if(n>=1&&blockers(f.p.x,f.p.y,tx,ty,p.id,dead)===0) {
            const at=round(m.t1)-now+(n-1)*ep[f.p.type];
            if(tx===x&&ty===y) {if(at>=land-TICK) eta=Math.min(eta,at);}
            else if(!occupied(tx,ty,p.id,dead)) eta=Math.min(eta,at+ec[f.p.type]+attack(f.p,tx,ty,x,y,ep,eb.C,p.id,dead));
          }
        }
        if(m&&f.p.type==='H'&&distance(f.p,m)===1) {
          const dx=m.x-f.p.x,dy=m.y-f.p.y;
          for(const sign of [-1,1]) {
            const tx=f.p.x+2*dx+(dy?sign:0),ty=f.p.y+2*dy+(dx?sign:0);
            if(tx<0||tx>8||ty<0||ty>9) continue;
            const at=round(m.t1)-now+ep.H;
            if(tx===x&&ty===y) {
              if(at>=land-TICK) eta=Math.min(eta,at);
              if(p.type==='K'&&at+ec.H<land) eta=Math.min(eta,land);
            }
            eta=Math.min(eta,at+ec.H+attack(f.p,tx,ty,x,y,ep,eb.C,p.id,dead));
          }
        }
        if(eta<first) {first=eta;source=f.p;}
        if(eta<=high) {
          const strength=Math.min(1,Math.max(0.15,(high-eta)/Math.max(TICK,cd+pad)));
          risk=Math.max(risk,strength); count++;
        }
      }
      for(const sh of shots) if(sh.side===enemy&&sh.x===x&&sh.y===y) {
        const e=sh.t1-now;
        if(e>=land-TICK&&e<=high) {risk=1;count++;first=Math.min(first,e);hard=Math.min(hard,e);source=null;}
      }
      return {risk:Math.min(1.5,risk+(count>1?0.12*(count-1):0)),first,hard,count,source};
    }
    function danger(p) {return exposure(p,p.x,p.y,0,unit*2,-1);}
    function canReverse(f,fromX,fromY,toX,toY) {
      const dx=toX-fromX,dy=toY-fromY;
      if(f.type==='R'||f.type==='C') return Math.abs(dx)+Math.abs(dy)===1;
      if(f.type==='H') {
        if(Math.abs(dx)+Math.abs(dy)!==1) return false;
        for(const s of [-1,1]) {
          const x=fromX+2*dx+(dy?s:0),y=fromY+2*dy+(dx?s:0);
          if(x>=0&&x<=8&&y>=0&&y<=9&&(!board[sq(x,y)]||board[sq(x,y)].side!==f.side)) return true;
        }
        return false;
      }
      return attack(f,fromX,fromY,toX,toY,ep,eb.C,-1,-1)<BIG;
    }
    function edgeRisk(p,g,travel,dead) {
      const ty=p.type;
      if(!'RCH'.includes(ty)||travel<=per[ty]) return 0;
      const steps=ty==='H'?2:distance(p,g),dx=Math.sign(g.x-p.x),dy=Math.sign(g.y-p.y);
      let px=p.x,py=p.y,risk=0;
      for(let i=1;i<=steps;i++) {
        const x=ty==='H'&&i===1?p.x+(Math.abs(g.x-p.x)===2?dx:0):ty==='H'?g.x:p.x+i*dx;
        const y=ty==='H'&&i===1?p.y+(Math.abs(g.y-p.y)===2?dy:0):ty==='H'?g.y:p.y+i*dy;
        const end=i*per[ty],o=board[sq(x,y)];
        if(i>1&&cfg.intercept&&o&&o.side===enemy&&o.id!==dead&&escapeDelay(o)<end-TICK&&canReverse(o,x,y,px,py))
          risk=Math.max(risk,cfg.policy==='later'?0.86:cfg.policy==='both'?0.61:0.32);
        px=x;py=y;
      }
      return risk;
    }
    const kingHaz=king.moving?{first:BIG,hard:BIG,source:null}:exposure(king,king.x,king.y,0,unit*2,-1);
    const kingPosition=king.moving?king.moving:king;
    const kingReady=king.moving?Math.max(TICK,round(king.moving.t1)-now)+cool.K:Math.max(0,round(king.cdEnd)-now);
    const kingForecast=exposure(king,kingPosition.x,kingPosition.y,
      king.moving?Math.max(TICK,round(king.moving.t1)-now):TICK,Math.max(cool.K,kingReady),-1).first;
    const kingEta=king.moving?kingForecast:kingHaz.first;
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

    const homeStar1=own.filter(p=>p.type==='E'&&p.star===1&&!p.moving&&p.y===home&&(p.x===2||p.x===6)).length;
    const gunSupport=own.filter(p=>p.type==='C'&&!p.moving&&p.ammo);
    function between(ax,ay,bx,by,x,y) {
      return ax===bx&&ax===x&&(y-ay)*(y-by)<0||ay===by&&ay===y&&(x-ax)*(x-bx)<0;
    }
    function screenFeature(p,x,y,after) {
      if(!gunSupport.length||p.type==='C'||p.type==='K'||p.type==='A') return 0;
      let s=0;
      for(const c of gunSupport) for(const f of info) {
        if(f.p.type==='S'||f.p.type==='E'&&f.p.star===1) continue;
        if(c.x!==x&&c.y!==y) continue;
        if(!between(c.x,c.y,f.x,f.y,x,y)) continue;
        const b=blockers(c.x,c.y,f.x,f.y,p.id,-1);
        if(b===0&&!ownBond.C) s+=Math.min(360,worth(f.p))*0.16/(1+after/unit);
        if(b===1&&ownBond.C) s-=Math.min(400,worth(f.p))*0.19/(1+after/unit);
      }
      return s;
    }
    function feature(p,x,y,after) {
      let s=0;
      const ty=p.type;
      if(ty==='C') {
        if(palace(x,y,side)) s+=ownBond.C?180:1050;
        if((x===1||x===7)&&y===(side==='r'?7:2)) s+=45;
      }
      if(ty==='E') {
        const front=home+2*forward,staging=front+3*forward;
        if(palace(x,y,side)) s+=p.star>=3?360:p.star===2?120:100;
        if(p.star===1&&(x===2||x===6)&&y===home) s+=homeStar1>=2?320:-220;
        // The centre square is the spawn-pair rendezvous. A merged elephant
        // must vacate it so the next pair can upgrade, then the two wings can
        // meet there again for a star-three merge.
        if(p.star===2&&x===4&&y===front) s-=720;
        if(p.star===2&&(x===1||x===7)&&y===staging) s+=280;
      }
      if(ty==='R'||ty==='H'||ty==='S') {
        if(ty==='S'&&p.turned) s-=distance({x,y},targetKing.moving||targetKing)*(34+press*20+frenzy*30)-palDist(x,y,enemy)*8;
        else s-=palDist(x,y,enemy)*(ty==='S'?28+press*12+frenzy*30:16+press*14+frenzy*30);
        s-=Math.abs(x-4)*(ty==='S'?7:3);
        if(!enemyShields&&ty==='H') s-=horseHops[sq(x,y)]*90;
        if(!enemyShields&&ty==='S'&&!p.turned) s-=distance({x,y},targetKing.moving||targetKing)*60;
      }
      if(ty==='A'||ty==='K') return s;
      s+=screenFeature(p,x,y,after);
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
      const ty=p.type,pv=mineValue(p),haz=ty==='K'?kingHaz:danger(p),curDanger=haz.first;
      const flee=haz.hard<BIG||curDanger<Math.max(2*GAP,unit*0.62);
      const clearsKing=ty!=='K'&&!king.moving&&distance(p,king)===1&&exits===0;
      const currentFeature=feature(p,p.x,p.y,0);
      const legal=api.legal(p.id);
      for(const g of legal) {
        const fire=g.kind==='fire'||g.kind==='shoot';
        if(fire&&!p.ammo) continue;
        const victim=board[sq(g.x,g.y)];
        const travel=fire?distance(p,g)*raw.C/cfg.shotSpeed:
          ty==='H'?2*per.H:ty==='E'?Math.abs(g.x-p.x)*per.E:
          ty==='R'||ty==='C'?distance(p,g)*per[ty]:per[ty];
        const dead=victim&&victim.side===enemy?victim.id:-1;
        let r=exposure(p,fire?p.x:g.x,fire?p.y:g.y,fire?0:travel,fire?travel+cool.C:cool[ty],fire?-1:dead);
        let score=-36-travel/unit*(9+defend*5)+frenzy*16, guaranteed=false, captureScore=0;
        let eventKill=null;
        let firstX=g.x,firstY=g.y;
        if(!fire&&(ty==='R'||ty==='C')) {firstX=p.x+Math.sign(g.x-p.x);firstY=p.y+Math.sign(g.y-p.y);}
        if(!fire&&ty==='H') {firstX=p.x+(Math.abs(g.x-p.x)===2?Math.sign(g.x-p.x):0);firstY=p.y+(Math.abs(g.y-p.y)===2?Math.sign(g.y-p.y):0);}
        for(const f of foes) {
          if(!f.moving) continue;
          if(!fire&&cfg.intercept&&f.x===firstX&&f.y===firstY&&f.moving.x===p.x&&f.moving.y===p.y) {
            const start=f.moving.t1-ep[f.type]*(f.type==='E'?f.star+1:1);
            if(cfg.policy==='later'&&now>start+1) eventKill=f;
            else if(cfg.policy==='earlier'||cfg.policy==='both'||now<=start+1) score-=pv*2;
          }
          if(!fire&&f.moving.x===g.x&&f.moving.y===g.y&&travel>round(f.moving.t1)-now+TICK&&travel<round(f.moving.t1)-now+ec[f.type]-pad) {
            const final=f.type!=='R'&&f.type!=='C'&&(f.type!=='H'||distance(f,f.moving)>1);
            const reward=worth(f)*(final?1:0.25);
            if(reward>captureScore) {captureScore=reward;guaranteed=final;}
          }
        }
        if(eventKill) {
          captureScore=worth(eventKill)*1.2;guaranteed=true;
          r=exposure(p,firstX,firstY,per[ty],cool[ty],eventKill.id);
        }
        if(dead>=0) {
          const escape=escapeDelay(victim);
          guaranteed=travel+TICK<escape;
          let probability=guaranteed?1:victim.type==='K'?0.08:victim.type==='A'||victim.type==='E'?0.58:0.18;
          if(!guaranteed&&escape>0) probability+=0.20*Math.min(1,escape/Math.max(TICK,travel));
          captureScore=Math.max(captureScore,worth(victim)*probability);
        }
        if(!fire&&!eventKill&&dead>=0&&cfg.intercept&&cfg.policy!=='earlier') {
          let prevX=p.x,prevY=p.y;
          if(ty==='R'||ty==='C') {prevX=g.x-Math.sign(g.x-p.x);prevY=g.y-Math.sign(g.y-p.y);}
          if(ty==='H') {prevX=firstX;prevY=firstY;}
          if(escapeDelay(victim)+TICK<travel&&canReverse(victim,g.x,g.y,prevX,prevY)) {
            score-=pv*(ty==='K'?10:2.4);captureScore*=0.46;
          }
        }
        if(protect&&ty!=='K'&&dead>=0&&!guaranteed&&victim.type!=='K'&&!flee) continue;
        // The king must not chase a piece that can thaw, leave, and counterattack.
        if(ty==='K'&&dead>=0&&!guaranteed&&!eventKill) continue;
        score+=captureScore*(guaranteed?1:1-0.35*hold);
        if(fire) {
          const locked=dead>=0&&travel+TICK<escapeDelay(victim);
          if(protect&&dead>=0&&!locked&&victim.type!=='K'&&victim.type!=='A') continue;
          if(locked) r=exposure(p,p.x,p.y,0,travel+cool.C,dead);
          score+=35;
          score-=pv*r.risk*(1.25+defend*0.35);
          if(flee&&(!locked||haz.hard<travel+cool.C)) score-=pv*0.9;
          if(dead>=0&&victim.type==='C'&&locked) score+=pv*0.75;
          actions.push({p,g,score,fire,travel,dead,guaranteed,risk:r.risk,firstX,firstY});
          continue;
        }
        const crossRisk=eventKill?0:edgeRisk(p,g,travel,dead);
        const elephantRisk=ty==='E'?(p.star>=3?2.1:p.star===2?1.7:1.15):1;
        score-=pv*Math.max(r.risk,crossRisk)*(ty==='K'?4:1.6+defend*0.45+hold*0.44+(protect?2.4:0))*elephantRisk;
        if(flee) score+=pv*(haz.hard<BIG?2.2:1.4)*Math.max(0.15,1-curDanger/(unit*1.5));
        score+=feature(p,g.x,g.y,travel)-currentFeature;
        if(!flee&&!guaranteed&&ty!=='K'&&(ty!=='E'||p.star>1)) {
          const depth=palDist(g.x,g.y,side);
          score-=hold*(ty==='S'?36:58+20*Math.max(0,travel/unit-1)+15*Math.max(0,depth-2));
          if(holdEnd&&lastExchange>0) score-=holdEnd*(ty==='S'?70:155);
        }
        if(ty==='K') {
          if(curDanger>2*(per.K+cool.K)+unit&&!captureScore&&!stagnant) continue;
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
        const prev=lastMoves[p.id];
        if(stagnant&&prev&&now-prev.at<12000&&p.x===prev.to.x&&p.y===prev.to.y&&g.x===prev.from.x&&g.y===prev.from.y) score-=180;
        let conflict=false;
        for(const q of own) if(q.id!==p.id&&q.moving) {
          const dest=destinations[q.id]||q.moving;
          if(dest.x===g.x&&dest.y===g.y||q.moving.x===firstX&&q.moving.y===firstY) {conflict=true;break;}
        }
        if(!conflict) actions.push({p,g,score,fire:false,travel,dead,guaranteed,clearing,risk:r.risk,firstX,firstY});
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
          if(r.risk>(a.star>=2?0.28:0.36)) continue;
          const homeMerge=palace(g.x,g.y,side);
          const score=820+(elephantN>=cfg.eMax?220:0)+a.star*240+(homeMerge?180:0)-val(a)*r.risk*((a.star>=2?4.2:3.2)+defend);
          actions.push({p:first,g,score,travel:duration,pair:second,fire:false,risk:r.risk,firstX:g.x,firstY:g.y});
        }
      }
    }
    const out=[],used=new Set(),claimed=new Set(),paths=new Set();
    let kingOrdered=false;
    const reserve=kingEta<kingReady+per.K+cool.K+unit;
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
      if(a.p.type==='C'||a.p.type==='K') return true;
      if(a.dead>=0) return true;
      if(isScreen(a.g.x,a.g.y)||isScreen(a.p.x,a.p.y)||a.clearing) return true;
      a.score-=70;
      return true;
    });
    actions.length=0; for(const a of filtered) actions.push(a);

    // Rank only after all branch filters and bonuses have been applied.
    actions.sort((a,b)=>b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    const preferred=Object.create(null);
    for(const a of actions) if(!(a.p.id in preferred)) preferred[a.p.id]=a.fire;
    actions.sort((a,b)=>Number(b.fire&&preferred[b.p.id])-Number(a.fire&&preferred[a.p.id])||
      b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    for(const a of actions) {
      if(a.score<=0||used.has(a.p.id)||claimed.has(sq(a.g.x,a.g.y))) continue;
      if(a.pair&&used.has(a.pair.id)) continue;
      if(!a.fire&&paths.has(sq(a.firstX,a.firstY))) continue;
      const freeRook=!a.fire&&!a.pair&&a.p.type==='R'&&palace(a.p.x,a.p.y,side)&&
        ownBond.R&&palaceRLeft>0;
      const cost=a.fire?0:a.pair?2:a.p.type==='S'?0.5:freeRook?0:1;
      if(cost>slots+1e-9||(a.fire&&slots<1)) continue;
      if(a.p.type!=='K'&&!a.clearing&&reserve&&!kingOrdered&&slots-cost<1) continue;
      if(a.fire&&out.some(o=>o.x===a.g.x&&o.y===a.g.y)) continue;
      out.push({id:a.p.id,x:a.g.x,y:a.g.y,append:false});
      if(freeRook) palaceRLeft--;
      used.add(a.p.id);
      if(!a.fire) {
        claimed.add(sq(a.g.x,a.g.y));paths.add(sq(a.firstX,a.firstY));
        destinations[a.p.id]={x:a.g.x,y:a.g.y};
        lastMoves[a.p.id]={from:{x:a.p.x,y:a.p.y},to:{x:a.g.x,y:a.g.y},at:now};
      }
      if(a.p.type==='K') kingOrdered=true;
      if(a.pair) {
        out.push({id:a.pair.id,x:a.g.x,y:a.g.y,append:false});used.add(a.pair.id);
        destinations[a.pair.id]={x:a.g.x,y:a.g.y};paths.add(sq(a.g.x,a.g.y));
        lastMoves[a.pair.id]={from:{x:a.pair.x,y:a.pair.y},to:{x:a.g.x,y:a.g.y},at:now};
      }
      slots-=cost;
    }
    if(!out.length&&stagnant) {
      for(const a of actions) {
        if(a.fire||a.pair||a.risk>0.12||used.has(a.p.id)||claimed.has(sq(a.g.x,a.g.y))) continue;
        const prev=lastMoves[a.p.id];
        if(prev&&now-prev.at<12000&&a.p.x===prev.to.x&&a.p.y===prev.to.y&&a.g.x===prev.from.x&&a.g.y===prev.from.y) continue;
        const freeRook=a.p.type==='R'&&palace(a.p.x,a.p.y,side)&&ownBond.R&&palaceRLeft>0;
        const cost=a.p.type==='S'?0.5:freeRook?0:1;
        if(cost>slots+1e-9||paths.has(sq(a.firstX,a.firstY))) continue;
        out.push({id:a.p.id,x:a.g.x,y:a.g.y,append:false});used.add(a.p.id);claimed.add(sq(a.g.x,a.g.y));
        lastMoves[a.p.id]={from:{x:a.p.x,y:a.p.y},to:{x:a.g.x,y:a.g.y},at:now};
        break;
      }
    }
    if(out.length) lastAction=now;
    // Guns must be issued before movement fills the last slot (pump checks the cap).
    out.sort((a,b)=>(own.find(p=>p.id===b.id).type==='C'&&board[sq(b.x,b.y)]?1:0)-
      (own.find(p=>p.id===a.id).type==='C'&&board[sq(a.x,a.y)]?1:0));
    return out;
  }};
};


