/* ============================================================================
   这是你的程序。程序部分只改这一个文件；作品说明填写在同目录的 meta.json。
   这是赛季 6 统一基模（hg），可以直接在本文件上改。

   跑一下看看：
     node clock.js
    node runner/cli.js check --bot bots/submissions/6.2sol/bot.js

   想看它和别人打：
     node runner/cli.js spar --bot bots/submissions/6.2sol/bot.js --games 6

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
  let lastActivity=0,lastCapture=0,previous=[],lastEval=-1000,lastMark=-1,lastOrders=0;
  let spawnSeen=0;
  const spawnCharge=[0,0];
  const visits=Object.create(null);
  const known = new Map(), pending = {r:new Set(),b:new Set()};
  const board = new Array(90).fill(null);
  const BIG = 1e12;
  const sq = (x,y) => y*9+x;
  const distance = (a,b) => Math.abs(a.x-b.x)+Math.abs(a.y-b.y);
  const palace = (x,y,s) => x>=3 && x<=5 && (s==='r' ? y>=7&&y<=9 : y>=0&&y<=2);
  const palDist = (x,y,s) => Math.max(3-x,0,x-5)+Math.max(s==='r'?7-y:y-2,0);
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  const horseSteps=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops=new Uint8Array(90), hopQueue=new Uint8Array(90);

  return { interval: 120, onTurn(api) {
    const now=api.t, cfg=api.cfg, unit=cfg.moveMs, pad=160;
    const shots=api.shots||[];
    let mark=17;
    for(const p of api.pieces) {
      const m=p.moving;
      mark=(Math.imul(mark,101)+p.id*25019+sq(p.x,p.y)*239+p.star*17+
        (m?((m.t1|0)*7+sq(m.x,m.y)*967):0)+Number(now>=p.cdEnd)*43+
        Number(p.ammo)*541+Number(p.busy)*2903+p.q*12109)|0;
    }
    for(const sh of shots) mark=(Math.imul(mark,101)+sq(sh.x,sh.y)*7+(sh.t1|0))|0;
    if(lastOrders===0&&mark===lastMark&&now-lastEval<Math.min(360,unit*0.095)&&
      !(now-lastActivity>=12000&&lastEval-lastActivity<12000)) return [];
    lastMark=mark;lastEval=now;lastOrders=0;
    const inTransit=shots.length||api.pieces.some(p=>p.moving);
    for(const p of api.pieces) {
      const o=memory[p.id];
      if(p.busy&&(!o||!o.busy)||p.moving&&(!o||!o.moving)||o?.ammo&&!p.ammo) lastActivity=now;
    }
    const activeChange=!inTransit&&now-lastActivity>=12000;
    let lost=false;
    for(const p of previous) if(!api.pieces.some(q=>q.id===p.id)) {
      if(p.type!=='E'||!api.pieces.some(q=>q.side===p.side&&q.type==='E'&&q.star===p.star+1&&
        previous.some(old=>old.id===q.id&&old.star===p.star))) lost=true;
    }
    if(lost) lastCapture=now;
    previous=api.pieces;
    const own=api.mine(), foes=api.foes(), ownBond=api.bonds();
    const elephantTeam=own.filter(p=>p.type==='E');
    const palaceGuns=own.filter(p=>p.type==='C'&&!p.moving&&palace(p.x,p.y,side)).length;
    const present=new Set();
    for(const p of api.pieces) if(p.type==='S') {present.add(p.id);known.set(p.id,p.side);}
    for(const s of [side,enemy]) for(const id of pending[s]) if(present.has(id)) pending[s].delete(id);
    for(const [id,s] of known) if(!present.has(id)) pending[s].add(id);
    const king=own.find(p=>p.type==='K'), targetKing=foes.find(p=>p.type==='K');
    if (!king || !targetKing) return [];
    board.fill(null);
    let moving=0, shields=0, enemyShields=0, elephantN=0, directAt=BIG;
    const eb={C:false,H:false,E:0,R:false};
    for (const p of api.pieces) {
      if (!p.moving) board[sq(p.x,p.y)]=p;
      if(p.side===enemy&&p.type==='C'&&p.moving&&palace(p.moving.x,p.moving.y,enemy)) {
        directAt=Math.min(directAt,p.moving.t1-now);
      }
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
      if(!p.moving&&(!old||old.x!==p.x||old.y!==p.y||old.moving)) {
        const hist=visits[p.id]||(visits[p.id]=[]);
        hist.push(sq(p.x,p.y));
        if(hist.length>6) hist.shift();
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
        seen:now,busy:p.busy,shotEnd,x:p.x,y:p.y,moving:!!p.moving,ammo:p.ammo};
    }
    for(let i=0;i<2;i++) {
      const o=board[sq(i===0?2:6,home)];
      if(o&&o.side===side&&o.type==='E') spawnCharge[i]=0;
      else if(elephantN<cfg.eMax) spawnCharge[i]=Math.min(cfg.eSpawnMs,spawnCharge[i]+now-spawnSeen);
    }
    spawnSeen=now;
    const pendingSpawn=(x,y)=>y===home&&(x===2||x===6)&&elephantN<cfg.eMax&&!board[sq(x,y)]?
      Math.max(40,cfg.eSpawnMs-spawnCharge[x===2?0:1]):BIG;
    const available=own.filter(p=>!p.moving&&!p.busy&&now>=p.cdEnd&&!p.q);
    let slots=Math.max(0,cfg.maxMov-moving);
    const freeRookReady=ownBond.R&&available.some(p=>p.type==='R'&&palace(p.x,p.y,side));
    if(!available.length||(!slots&&!freeRookReady)) return [];
    let nextSlot=BIG;
    for(const p of own) if(p.moving) nextSlot=Math.min(nextSlot,p.moving.t1-now);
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
      const base=p.type==='K'?(enemyShields?1500:52000):
        p.type==='A'?(enemyShields<=1?950:560):p.type==='C'?940:p.type==='S'?45+12*Math.min(p.revives||0,4):val(p);
      const pos=p.moving||p, d=palDist(pos.x,pos.y,side);
      return base+('RHC'.includes(p.type)&&d<=2?1000/(d+1):0);
    };
    const mineValue=p=>p.type==='K'?120000:p.type==='A'?(shields===1?1450:760):p.type==='C'?780:val(p);
    let myMaterial=0,foeMaterial=pending[enemy].size*100;
    for(const p of own) if(p.type!=='K') myMaterial+=val(p);
    for(const p of foes) if(p.type!=='K') foeMaterial+=val(p);
    myMaterial+=pending[side].size*100;
    const materialLead=myMaterial-foeMaterial;
    const timeFrac=now/cfg.maxMs;
    const horizon=Math.min(cfg.maxMs-now,cfg.drawMs-(now-lastCapture));
    const targetPosition=targetKing.moving||targetKing;
    const offensiveTime=horizon>Math.max(16000,2.5*unit);
    const hunt=offensiveTime&&materialLead>=420&&cfg.maxMov>=3&&(!enemyShields||foes.filter(p=>p.type==='C').length===0||materialLead>=950)&& (cfg.maxMov>=5 || unit<cfg.eSpawnMs*0.2);
    const urgentLoss=materialLead<0?Math.max(0,1-horizon/Math.max(42000,9*unit)):0;
    const protect=materialLead>0&&(materialLead>=420||horizon<Math.max(16000,3*unit)||timeFrac>0.82||(timeFrac>0.62&&materialLead>=500)||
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
      const turned=p.turned||ay===(p.side==='r'?0:9);
      const f=(p.side==='r'?-1:1)*(turned?-1:1), cross=turned||(p.side==='r'?ay<=4:ay>=5);
      return (dx===0&&dy===f)||(cross&&yy===0&&xx===1)?rates.S:BIG;
    }
    function canCross(f,ax,ay,bx,by,omit) {
      if(f.type==='C') return Math.abs(ax-bx)+Math.abs(ay-by)===1;
      if(f.type==='H') {
        const dx=bx-ax,dy=by-ay;
        if(Math.abs(dx)+Math.abs(dy)!==1) return false;
        for(const t of [-1,1]) {
          const x=bx+dx+t*dy,y=by+dy+t*dx;
          if(x<0||x>8||y<0||y>9) continue;
          const o=occupied(x,y,omit,-1);
          if(!o||o.side!==f.side) return true;
        }
        return false;
      }
      return attack(f,ax,ay,bx,by,ep,eb.C,omit,-1)<BIG;
    }
    function route(p,g) {
      if(p.type==='H') {
        const dx=g.x-p.x,dy=g.y-p.y;
        return [{x:p.x+(Math.abs(dx)===2?Math.sign(dx):0),
          y:p.y+(Math.abs(dy)===2?Math.sign(dy):0)},g];
      }
      if(p.type!=='R'&&p.type!=='C') return [g];
      const dx=Math.sign(g.x-p.x),dy=Math.sign(g.y-p.y),n=distance(p,g),out=[];
      for(let j=1;j<=n;j++) out.push({x:p.x+dx*j,y:p.y+dy*j});
      return out;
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
    if(eb.C) directAt=0;
    const info=foes.map(f=>({p:f,x:f.moving?f.moving.x:f.x,y:f.moving?f.moving.y:f.y,
      ready:ready(f,false),walkReady:ready(f,true)}));
    // A window can be hit even if the enemy could have reached it earlier and waits.
    function exposure(p,x,y,land,cd,dead) {
      let risk=0, first=BIG, count=0;
      for(const f of info) {
        if(f.p.id===dead) continue;
        let eta;
        if(f.p.type==='C'&&(f.x===x||f.y===y)&&(f.x!==x||f.y!==y)) {
          const n=blockers(f.x,f.y,x,y,p.id,dead);
          const fireTime=Math.max(f.ready,land,n===0?directAt:0);
          eta=n<=1?fireTime+(Math.abs(f.x-x)+Math.abs(f.y-y))*ep.C/cfg.shotSpeed:BIG;
        } else eta=f.ready+attack(f.p,f.x,f.y,x,y,ep,eb.C,p.id,dead);
        // A rook can turn a corner during the king's long landing cooldown.
        // Include the intermediate stop and its cooldown, with both rays clear.
        if(land>0&&(p.type==='K'||p.type==='R'||p.type==='C'||p.type==='E'&&p.star>1)&&f.p.type==='R'&&
           f.x!==x&&f.y!==y&&f.ready+ec.R+(Math.abs(f.x-x)+Math.abs(f.y-y))*ep.R<land+cd+pad) {
          for(const c of [{x:f.x,y},{x,y:f.y}]) {
            const at=occupied(c.x,c.y,p.id,dead);
            if(at&&at.side===enemy) continue;
            if(blockers(f.x,f.y,c.x,c.y,p.id,dead)===0&&
              blockers(c.x,c.y,x,y,p.id,dead)===0) {
              const corner=f.ready+(Math.abs(f.x-x)+Math.abs(f.y-y))*ep.R+ec.R;
              eta=Math.min(eta,corner+(p.type==='K'?0:Math.min(cd*0.38,1.4*ep.R)));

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
    const impacts=Object.create(null), deadlines=[];
    const guards=[], clearBlocks=[];
    if(cfg.maxMov<=2) {
      let weights=0;
      const ends=[];
      for(const f of info) if(f.p.moving&&!(f.p.type==='R'&&eb.R&&palace(f.p.x,f.p.y,enemy))) {
        const w=f.p.type==='S'?0.5:1;
        weights+=w;ends.push({time:f.p.moving.t1-now,w});
      }
      ends.sort((a,b)=>a.time-b.time);
      let firingSlot=0;
      for(const e of ends) {
        if(weights<=cfg.maxMov-1) break;
        weights-=e.w; firingSlot=e.time;
      }
      for(const p of own) if(!p.moving&&!p.busy&&p.type!=='S'&&(p.type!=='E'||p.star>=2)) {
        const legal=api.legal(p.id);
        const hasExit=legal.some(m=>m.kind==='move'||m.kind==='cap');
        let cover=null;
        if(!hasExit&&(p.type==='A'||p.type==='K')) {
          const edges=p.type==='A'?[[1,1],[1,-1],[-1,1],[-1,-1]]:dirs;
          for(const [dx,dy] of edges) {
            if(!palace(p.x+dx,p.y+dy,side)) continue;
            const q=board[sq(p.x+dx,p.y+dy)];
            if(q?.side!==side||q.type==='K'||q.busy||!api.legal(q.id).some(g=>g.kind==='move'||g.kind==='cap')) continue;
            if(!cover||q.cdEnd<cover.cdEnd) cover=q;
          }
        }
        if(!hasExit&&!cover) continue;
        for(const f of info) if(f.p.type==='C'&&(f.x===p.x||f.y===p.y)&&(f.x!==p.x||f.y!==p.y)) {
          const n=blockers(f.x,f.y,p.x,p.y,-1,-1);
          if(n>1) continue;
          const launch=Math.max(firingSlot,f.ready,n===0?directAt:0);
          const hit=launch+distance(f,p)*ep.C/cfg.shotSpeed;
          if(hit<=Math.max(0,p.cdEnd-now)+80||hit>unit*2.7) continue;
          if(cover) {
            const steps=cover.type==='H'||cover.type==='E'?2:1;
            const needed=per[cover.type]*steps;
            if(hit>Math.max(0,cover.cdEnd-now)+needed+pad) {
              guards.push({p:cover,hit:hit-needed,launch,id:f.p.id});
              clearBlocks.push({id:cover.id,needed,hit});
            }
          } else guards.push({p,hit,launch,id:f.p.id});
        }
      }
    }
    for(const p of own) if(!p.moving) {
      let hit=BIG;
      for(const sh of shots) if(sh.side===enemy&&sh.x===p.x&&sh.y===p.y)
        hit=Math.min(hit,sh.t1-now);
      for(const f of info) if(f.p.moving&&f.x===p.x&&f.y===p.y)
        hit=Math.min(hit,f.p.moving.t1-now);
      if(hit===BIG) continue;
      impacts[p.id]=hit;
      if(hit>0&&hit+38>=p.cdEnd-now&&!p.busy&&api.legal(p.id).some(g=>g.kind==='move'||g.kind==='cap')) deadlines.push({p,hit});
    }
    const kingPosition=king.moving?king.moving:king;
    let exits=0;
    for(const d of dirs) {
      const x=kingPosition.x+d[0],y=kingPosition.y+d[1];
      if(palace(x,y,side)&&!board[sq(x,y)]) exits++;
    }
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

    // Pressure on the king and on the squares it can escape to.
    // A distant ray gets less credit than a strike within a landing cooldown.
    const escapeSquares=[];
    if(hunt) for(const [dx,dy] of dirs) {
      const x=targetPosition.x+dx, y=targetPosition.y+dy;
      if(palace(x,y,enemy)&&!board[sq(x,y)]) escapeSquares.push({x,y});
    }
    function palacePressure(p,x,y) {
      if(!hunt||!'RHC'.includes(p.type)) return 0;
      if(distance({x,y},targetPosition)>7) return 0;
      const direct=ownBond.C||p.type==='C'&&palace(x,y,side);
      const duration=attack(p,x,y,targetPosition.x,targetPosition.y,per,direct,p.id,-1);
      const scale=enemyShields?0.78:1;
      let pressure=duration<BIG?380/(1+duration/(cool.K+pad)):0;
      for(const g of escapeSquares) {
        const t=attack(p,x,y,g.x,g.y,per,direct,p.id,-1);
        if(t<=cool.K+pad) pressure+=105/(1+t/(cool.K+pad));
      }
      return scale*(pressure+28*Math.max(0,7-distance({x,y},targetPosition)));
    }
    function feature(p,x,y,after) {
      let s=0;
      const ty=p.type;
      if(ty==='C') {
        if(palace(x,y,side)) {
          const isAnchor=!p.moving&&palace(p.x,p.y,side);
          s+=palaceGuns-(isAnchor?1:0)===0?810:30;
          // With one route available, establish a firing angle off the
          // opponent's initial left-side attack file.
          if(cfg.maxMov===1&&now<3*unit&&!isAnchor&&x===5) s+=54;
        }
        if((x===1||x===7)&&y===(side==='r'?7:2)) s+=135;
        if(x===0||x===8) s+=48;
      }
      if(ty==='E') {
        if(palace(x,y,side)) s+=100;
        if(p.star===1&&(x===2||x===6)&&y===home) s-=elephantN<cfg.eMax?330:40;
        if(p.star>=2) {
          if(palace(x,y,side)) s+=130;
          if(x===4&&y===home+2*forward) {
            const others=elephantTeam.filter(e=>e.id!==p.id&&e.star===1).length;
            if(others>=2&&cfg.maxMov>=2&&p.star===2) s-=420;
          }
        }
      }
      if(ty==='R'||ty==='H'||ty==='S') {
        s-=palDist(x,y,enemy)*(ty==='S'?28:20);
        s-=Math.abs(x-4)*3;
        if(!enemyShields&&ty==='H') s-=horseHops[sq(x,y)]*90;
        if(!enemyShields&&ty==='S') s-=distance({x,y},targetKing.moving||targetKing)*60;
      }
      if(ty==='R') {
        // Reward pressure from a second axis, not only direct moves toward the king.
        const k=targetKing.moving||targetKing;
        if(x===k.x||y===k.y) {
          const n=blockers(x,y,k.x,k.y,p.id,-1);
          s+=n===0?230:n===1?98:0;
        }
        let open=0;
        for(const [dx,dy] of dirs) {
          let xx=x+dx,yy=y+dy;
          for(let n=0;n<4&&xx>=0&&xx<=8&&yy>=0&&yy<=9;n++,xx+=dx,yy+=dy) {
            if(occupied(xx,yy,p.id,-1)) break;
            open++;
          }
        }
        s+=9*open;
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

    const paths=own.filter(p=>p.moving).map(p=>{
      const m=p.moving,dest=destinations[p.id];
      const list=[{x:m.x,y:m.y,t:m.t1-now,last:true}];
      if(!dest||m.x===dest.x&&m.y===dest.y) return list;
      if(p.type==='R'||p.type==='C'||p.type==='H') {
        const extra=p.type==='H'?[dest]:route({type:p.type,x:m.x,y:m.y},dest);
        for(let i=0;i<extra.length;i++) list.push({x:extra[i].x,y:extra[i].y,t:m.t1-now+(i+1)*(dest.per||per[p.type]),last:i===extra.length-1});
        list[0].last=false;
      }
      return list;
    });
    function overlaps(a,b) {
      for(const p of a) for(const q of b) if(p.x===q.x&&p.y===q.y) {
        if(p.last&&q.last||Math.abs(p.t-q.t)<=80||
           p.last&&p.t<=q.t+80||q.last&&q.t<=p.t+80) return true;
      }
      return false;
    }
    const actions=[];
    const legalByID=Object.create(null);
    const moves=p=>legalByID[p.id]||(legalByID[p.id]=api.legal(p.id));
    const efuture=elephantTeam.filter(e=>!e.moving);
    const center={x:4,y:home+2*forward}, wingY=home+5*forward;
    const centerE=efuture.find(e=>e.x===center.x&&e.y===center.y);
    const wings=elephantTeam.filter(e=>e.star===2&&((!e.moving&&e.y===wingY&&(e.x===1||e.x===7))||
      (e.moving&&e.moving.y===wingY&&(e.moving.x===1||e.moving.x===7))));
    const startEle=efuture.filter(e=>e.star===1&&e.y===home&&(e.x===2||e.x===6));
    const limitedOpening=cfg.maxMov===2&&unit>=cfg.eSpawnMs*0.64&&now<cfg.drawMs;
    const starPlan=cfg.maxMov>=2&&kingEta>per.K+cool.K+pad&&!elephantTeam.some(e=>e.star>=3);
    const preparing=starPlan&&now<Math.min(cfg.maxMs*0.58,190000)&&
       (now<cfg.eSpawnMs||startEle.length===2||wings.length>0&&elephantN>=2);
    function schoolLane(g) {
      return (g.y===home+3*forward&&(g.x===3||g.x===5))||
        (g.y===home+4*forward&&(g.x===2||g.x===6));
    }
    let mergeSoon=BIG;
    const squarePairImprovements=(p,g,travel)=>{
      if(cfg.maxMov<2||p.star>=3) return 0;
      const n=p.star+1;
      let bonus=0;
      for(const q of efuture) {
        if(p.id===q.id||p.star!==q.star) continue;
        for(const [a,b] of [[1,1],[1,-1],[-1,1],[-1,-1]]) {
          const x=g.x+a*n,y=g.y+b*n;
          if(x<0||x>8||y<0||y>9||(p.star===1&&(side==='r'?y<5:y>4))) continue;
          if(Math.abs(x-q.x)!==n||Math.abs(y-q.y)!==n) continue;
          if(occupied(x,y,p.id,-1)||blockers(g.x,g.y,x,y,p.id,-1)||blockers(q.x,q.y,x,y,p.id,-1)) continue;
          const dt=Math.max(travel+cool.E,q.cdEnd-now)+per.E*n;
          const risk=exposure(p,x,y,dt,2*cool.E,-1);
          if(risk.risk<0.25) bonus=Math.max(bonus,(p.star===1?450:720)*(1-risk.risk*3));
        }
      }
      return bonus;
    };
    for(const p of available) {
      const ty=p.type,pv=mineValue(p),curDanger=danger(p);
      const hit=impacts[p.id]||BIG;
      const flee=hit<BIG||curDanger<Math.max(220,unit*0.58);
      const clearsKing=ty!=='K'&&!king.moving&&distance(p,king)===1&&exits===0;
      const currentFeature=feature(p,p.x,p.y,0);
      const legal=moves(p);
      for(const g of legal) {
        const fire=g.kind==='fire'||g.kind==='shoot';
        if(g.kind==='merge'||fire&&!p.ammo) continue;
        const victim=board[sq(g.x,g.y)];
        const travel=fire?distance(p,g)*per.C/cfg.shotSpeed:
          ty==='H'?2*per.H:ty==='E'?Math.abs(g.x-p.x)*per.E:
          ty==='R'||ty==='C'?distance(p,g)*per[ty]:per[ty];
        const dead=victim&&victim.side===enemy?victim.id:-1;
        let r=exposure(p,fire?p.x:g.x,fire?p.y:g.y,fire?0:travel,fire?travel+cool.C:cool[ty],fire?-1:dead);
        let score=-32-travel/unit*8, guaranteed=false, captureScore=0;
        const segments=fire?null:route(p,g);
        const segmentMs=fire?0:travel/segments.length;
        const path=fire?null:segments.map((v,i)=>({x:v.x,y:v.y,t:(i+1)*segmentMs,last:i===segments.length-1}));
        if(path&&(paths.some(path2=>overlaps(path,path2))||
          path.some(v=>pendingSpawn(v.x,v.y)<=v.t+80)&&!(ty==='E'&&g.y===home))) continue;
        let eventKill=null, clashLoss=false;
        // First leg is what participates in a reciprocal collision.
        let firstX=g.x,firstY=g.y;
        if(!fire&&(ty==='R'||ty==='C')) {firstX=p.x+Math.sign(g.x-p.x);firstY=p.y+Math.sign(g.y-p.y);}
        if(!fire&&ty==='H') {firstX=p.x+(Math.abs(g.x-p.x)===2?Math.sign(g.x-p.x):0);firstY=p.y+(Math.abs(g.y-p.y)===2?Math.sign(g.y-p.y):0);}
        for(const f of foes) {
          if(!f.moving) continue;
          if(!fire&&cfg.intercept&&f.x===firstX&&f.y===firstY&&f.moving.x===p.x&&f.moving.y===p.y) {
            const start=f.moving.t1-ep[f.type]*(f.type==='E'?f.star+1:1);
            if(cfg.policy==='later'&&now>start+1) eventKill=f;
            else {
              if(cfg.policy==='both'&&p.type!=='K') captureScore=Math.max(captureScore,worth(f)*0.72);
              score-=pv*2.15; clashLoss=true;
            }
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
          const escapeCost=victim.type==='S'?0.5:victim.type==='R'&&eb.R&&palace(victim.x,victim.y,enemy)?0:1;
          const shotLock=victim.busy&&(memory[victim.id].shotEnd||now)+ec.C;
          guaranteed=now+travel+40<Math.max(victim.cdEnd,shotLock||0) ||
            busyAtArrival+escapeCost>cfg.maxMov+1e-9;
          let probability=guaranteed?1:victim.type==='K'?0.018:victim.type==='A'||victim.type==='E'?0.39:0.11;
          if(!guaranteed&&travel<300) probability=Math.max(probability,0.55);
          if(!guaranteed&&!moves(victim).some(z=>z.kind==='move'||z.kind==='cap')) probability=Math.max(probability,0.72);
          captureScore=Math.max(captureScore,worth(victim)*probability);
        }
        if(protect&&ty!=='K'&&dead>=0&&!guaranteed&&victim.type!=='K'&&!flee) continue;
        // The king must not chase a piece that can thaw, leave, and counterattack.
        if(ty==='K'&&dead>=0&&!guaranteed&&!eventKill) continue;
        const decisive=guaranteed&&victim?.type==='K'&&!enemyShields&&
          hit>=travel&&(!clashLoss||fire);
        score+=captureScore+(decisive?420000:0);
        if(fire) {
          const locked=guaranteed;
          if(protect&&dead>=0&&!locked&&victim.type!=='K'&&victim.type!=='A') continue;
          // A victim only disappears when the shot hits; model a possible return
          // volley if it can launch beforehand. A loaded gun can also wait.
          const reply=r;
          if(locked) r=exposure(p,p.x,p.y,0,travel+cool.C,dead);
          const lockedValue=locked&&victim?(victim.type==='K'?worth(victim):victim.type==='S'?60:val(victim)):0;
          const replyBeforeHit=reply.first<=travel+40;
          const batteryTrade=cfg.maxMov===1&&locked&&victim?.type==='C'&&reply.first<travel+cool.C+pad;
          const valuableTrade=cfg.maxMov===1&&locked&&lockedValue>=val(p);

          if(!valuableTrade&&(replyBeforeHit||r.first<=travel+cool.C+40)&&lockedValue<pv*0.8) {
            score-=pv*2.7;
          }
          if(!locked&&victim&&victim.type==='S'&&!flee) score-=95;
          score+=locked?30:-23;
          score-=(valuableTrade?val(p):pv*2.25)*r.risk;
          if(batteryTrade) score+=val(p)*0.43;
          if(flee&&!locked) score-=pv*0.9;
          if(hit<travel+cool.C+40&&!valuableTrade) score-=pv*3;
          if(cfg.maxMov===1&&!locked&&victim?.type!=='K') score-=55+travel/unit*22;
          actions.push({p,g,score,fire,travel,dead,guaranteed});
          continue;
        }
        score-=pv*r.risk*(ty==='K'?4:2.35+(protect?1.8:0));
        if(!clashLoss&&ty!=='K'&&r.risk>0&&r.first<=travel+cool[ty]-40) score-=pv*0.52;
        if(clashLoss&&ty==='K') continue;
        const hist=visits[p.id];
        const repeats=hist?hist.reduce((n,k)=>n+Number(k===sq(g.x,g.y)),0):0;
        if(!captureScore&&!flee) {
          score-=repeats*(activeChange?120:75);
          if(activeChange&&repeats&&hist[hist.length-2]===sq(g.x,g.y)) continue;
        }
        let ambush=0;
        if(cfg.intercept&&cfg.policy!=='earlier') {
          for(let i=0;i<segments.length;i++) {
            const src=i?segments[i-1]:p, dst=segments[i], end=(i+1)*segmentMs;
            for(const f of info) {
              if(f.p.id===eventKill?.id||f.x!==dst.x||f.y!==dst.y||f.walkReady>=end-45) continue;
              if(canCross(f.p,dst.x,dst.y,src.x,src.y,p.id)) {
                ambush=Math.max(ambush,f.p.moving?0.68:1);
              }
            }
          }
          if(ambush) score-=pv*ambush*(ty==='K'?5:1.55);
        }
        if(flee) score+=pv*(hit<BIG?2.45:0.72)*Math.max(0.35,1-curDanger/(unit*1.5));
        if(hit<BIG&&r.risk===0) score+=ty==='A'?1700:pv*0.6;
        if(!flee&&guards.some(d=>d.p.id===p.id)&&r.first>travel+cool[ty]+pad&&
           distance(p,g)<=2&&cfg.maxMov===1&&!captureScore) score+=145;

        if(!flee&&!captureScore&&ty!=='K'&&r.risk>0.14&&r.first<travel+cool[ty]) score-=pv*0.6;
        const left=clearBlocks.find(o=>o.id===p.id&&o.hit>travel+pad);
        if(left&&r.risk<0.24) score+=460-r.risk*900;
        const posGain=feature(p,g.x,g.y,travel)-currentFeature;
        score+=posGain*(1+0.9*urgentLoss);
        if(hunt&&r.risk<0.16&&!ambush&&!flee) {
          score+=palacePressure(p,g.x,g.y)-palacePressure(p,p.x,p.y);
          if(ty==='C'&&palace(p.x,p.y,side)&&!palace(g.x,g.y,side)&&palaceGuns===1) score-=650;
        }
        if(urgentLoss&&!flee&&!captureScore&&ty!=='K') score+=Math.max(0,palDist(p.x,p.y,enemy)-palDist(g.x,g.y,enemy))*40*urgentLoss;
        if(ty==='E'&&r.risk<0.15&&!captureScore) score+=squarePairImprovements(p,g,travel);
        if(preparing&&!fire&&!captureScore) {
          if(ty==='E'&&p.star===1&&startEle.some(e=>e.id===p.id)&&!flee) {
            // Preserve a ready pair while the central platform is being cleared.
            score-=p.id===centerE?.id?0:1150;
          }
          if(ty==='E'&&p.star===2&&p.id===centerE?.id&&g.y===wingY&&r.risk<0.2) {
            const partner=wings.some(q=>(q.moving||q).x===g.x);
            if(!partner&&!board[sq(g.x,g.y)]) score+=1120-r.risk*3300;
          }
          if(ty==='E'&&p.star===2&&wings.some(q=>q.id===p.id)&&g.x===4&&g.y===center.y&&!flee) score-=920;
          if(ty!=='E'&&schoolLane(g)&&!flee) score-=520;
          if(ty!=='E'&&schoolLane(p)&&!schoolLane(g)&&r.risk<0.1) score+=96;
        }
        if(limitedOpening&&ty==='E'&&p.star===1&&p.y===home&&(p.x===2||p.x===6)&&
           elephantN<cfg.eMax&&r.risk<0.09&&!ambush&&travel+cfg.eSpawnMs+pad<horizon) {
          // Free a birth square early enough for the new elephant to count.
          // A merge into the middle remains preferred when two slots are free.
          score+=360+(materialLead<0?320:0);
          if(preparing&&p.id!==centerE?.id) score+=800;
        }
        if(now<3*unit&&unit<cfg.eSpawnMs*0.2&&cfg.maxMov>=3&&ty==='H'&&
           !captureScore&&!hitSoon()&&r.risk<0.17&&!ambush) {
          const exposed=info.some(f=>f.p.type==='C'&&f.ready<pad&&
            attack(f.p,f.x,f.y,p.x,p.y,ep,eb.C,p.id,-1)<BIG);
          if(exposed) score+=2400;
        }
        function hitSoon(){return hit<BIG;}
        if(ty==='C'&&!captureScore&&r.risk>0) score-=360;
        if(cfg.maxMov===1&&!guaranteed&&!flee&&(ty==='R'||ty==='C')&&
           distance(p,g)>2&&r.first<travel+cool[ty]+0.38*unit) score-=pv*0.48;
        if(ty==='C'&&!captureScore&&palace(g.x,g.y,side)&&palaceGuns>0&&!palace(p.x,p.y,side)) score-=210;
        if(ty==='K') {
          const quietKing=hit===BIG&&curDanger>Math.max(240,unit*(shields?0.76:1.55));
          if(quietKing&&!captureScore&&!activeChange) continue;
          if(quietKing&&!captureScore) {
            let newExits=0;
            for(const [dx,dy] of dirs) if(palace(g.x+dx,g.y+dy,side)&&!occupied(g.x+dx,g.y+dy,p.id,dead)) newExits++;
            if(newExits<=exits||r.risk>0) continue;
          } else {
          // React before the danger enters the king's full move/cooldown cycle.
          if(hit===BIG&&r.risk>0.20&&r.first<curDanger+0.4*unit) continue;
          score+=180000;
          if(hit<BIG||curDanger<=unit*0.4) score+=1000000;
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
        }
        } else if(ty==='A') {
          if(!flee&&!captureScore&&!left&&!(activeChange&&clearsKing)) continue;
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
          score+=retreat*(hunt&&'RHC'.includes(ty)&&r.risk<0.16?38:180+Math.min(500,materialLead*0.3));
          if(retreat>0&&r.risk<0.05) score+=120;
        }
        // Do not land on a reserved friendly destination.
        let conflict=false;
        for(const q of own) if(q.id!==p.id&&q.moving) {
          const dest=destinations[q.id]||q.moving;
          if(dest.x===g.x&&dest.y===g.y) {conflict=true;break;}
        }
        if(!conflict) {
          let opens=false;
          if(!captureScore&&!flee&&(activeChange||ty==='S'||ty==='H')) {
            for(const q of own) {
              if(q.id===p.id||q.moving) continue;
              if(q.type==='H'&&Math.abs(q.x-p.x)+Math.abs(q.y-p.y)===1&&distance(q,g)>1) opens=true;
              if(q.type==='R'&&distance(q,p)===1&&q.x!==g.x&&q.y!==g.y) opens=true;
            }
          }
          if(opens) score+=52;
          const useful=opens||clearing||captureScore>0||feature(p,g.x,g.y,travel)>currentFeature+12;
          actions.push({p,g,score,fire:false,travel,dead,guaranteed,clearing,path,
            fallback:useful&&r.risk===0&&!repeats&&!clashLoss&&!ambush?score:null});
        }
      }
    }

    // Pair orders are atomic: two equally long flights into the same empty square.
    if(cfg.maxMov>=2) for(let i=0;i<efuture.length;i++) {
      const a=efuture[i]; if(a.type!=='E'||a.star>=3) continue;
      for(let j=i+1;j<efuture.length;j++) {
        const b=efuture[j]; if(b.type!=='E'||a.star!==b.star) continue;
        // Issue the outside elephant first: the palace elephant keeps the speed
        // bond active until both commands have captured identical flight times.
        const first=palace(a.x,a.y,side)&&!palace(b.x,b.y,side)?b:a;
        const second=first===a?b:a;
        const la=moves(a),lb=moves(b);
        for(const g of la) if(g.kind==='move'&&lb.some(h=>h.kind==='move'&&h.x===g.x&&h.y===g.y)) {
          if(a.star===1&&wings.length>=2&&g.x===center.x&&g.y===center.y) continue;
          const duration=(a.star+1)*per.E;
          if(pendingSpawn(g.x,g.y)<duration+80) continue;
          const dt=Math.max(0,a.cdEnd-now,b.cdEnd-now);
          if(a.q||b.q||dt>unit*1.4) continue;
          if(own.some(p=>p.moving&&((destinations[p.id]?.x===g.x&&destinations[p.id]?.y===g.y)||
             (p.moving.x===g.x&&p.moving.y===g.y)))) continue;
          const bk=sq(b.x,b.y),saved=board[bk];
          board[bk]=null;
          const r=exposure(a,g.x,g.y,duration+dt,2*cool.E,-1);
          board[bk]=saved;
          const reward=a.star===1?970:1650;
          const score=reward+(palace(g.x,g.y,side)?120:0)-(2.2*val(a)+470)*r.risk+
            (preparing&&g.x===4&&g.y===center.y?320:0)-
            (preparing&&a.star===1&&centerE?.star===2&&g.x!==4?410:0);
          if(r.risk<0.16) mergeSoon=Math.min(mergeSoon,dt);
          if(dt===0) actions.push({p:first,g,score,travel:duration,pair:second,fire:false});
        }
      }
    }
    const out=[],used=new Set(),claimed=new Set(),scheduled=[];
    const releases=[];
    for(const p of own) if(p.moving) {
      const d=destinations[p.id];
      const left=Math.max(p.moving.t1-now,(d?.end||now)-now);
      releases.push({left,cost:p.type==='S'?0.5:1});
    }
    const departing=[];
    let kingOrdered=false;
    const reserve=!king.moving&&kingEta<Math.max(per.K+cool.K+unit, nextSlot===BIG?0:nextSlot+pad);
    let fused=false, anchorOrdered=palaceGuns>0;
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
      if(a.p.type==='C') return true;              // 炮随便动
      if(a.p.type==='K') return true;              // 将的安全由原逻辑管
      if(a.dead>=0) return true;                   // 能白吃就吃
      if(isScreen(a.g.x,a.g.y)||isScreen(a.p.x,a.p.y)||a.clearing) return true;
      a.score-=a.p.type==='E'?0:20;
      return true;
    });
    actions.length=0; for(const a of filtered) actions.push(a);

    if(activeChange) {
      const opts=actions.filter(a=>a.fallback!=null).sort((a,b)=>b.fallback-a.fallback);
      for(let i=0;i<opts.length;i++) actions.push({...opts[i],score:1e-6/(i+1),quiet:true});
    }

    // Rank only after all branch filters and bonuses have been applied.
    actions.sort((a,b)=>b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    const preferred=Object.create(null);
    for(const a of actions) if(!(a.p.id in preferred)) preferred[a.p.id]=a.fire;
    actions.sort((a,b)=>Number(b.fire&&preferred[b.p.id])-Number(a.fire&&preferred[a.p.id])||
      b.score-a.score||a.travel-b.travel||a.p.id-b.p.id);
    for(const a of actions) {
      if(a.score<=0||a.quiet&&out.length||used.has(a.p.id)||claimed.has(sq(a.g.x,a.g.y))) continue;
      if(a.path&&scheduled.some(q=>overlaps(a.path,q))) continue;
      if(a.pair&&scheduled.some(q=>overlaps([{x:a.g.x,y:a.g.y,t:a.travel,last:true}],q))) continue;
      const newAnchor=!a.fire&&a.p.type==='C'&&palace(a.g.x,a.g.y,side)&&!palace(a.p.x,a.p.y,side);
      if(newAnchor&&anchorOrdered&&a.dead<0&&a.score<1250&&now<5*unit) continue;
      if(a.pair&&used.has(a.pair.id)) continue;
      const freeRook=!a.fire&&!a.pair&&a.p.type==='R'&&palace(a.p.x,a.p.y,side)&&
        ownBond.R&&palaceRLeft>1;
      const cost=a.fire?0:a.pair?2:a.p.type==='S'?0.5:freeRook?0:1;
      if(cost>slots+1e-9||(a.fire&&slots<1)) continue;
      if(cost&&a.score<97000) {
        let crowds=false;
        for(const d of guards) {
          if(d.p.id===a.p.id||used.has(d.p.id)||a.pair?.id===d.p.id||a.guaranteed&&a.dead===d.id&&a.travel<d.launch) continue;
          let space=slots-cost+(a.travel+80<d.hit?cost:0);
          for(const q of releases) if(q.left+100<d.hit) space+=q.cost;
          if(space<1&&a.travel>=d.hit-80) {crowds=true;break;}
        }
        for(const d of deadlines) {
          if(d.p.id===a.p.id||used.has(d.p.id)||a.pair?.id===d.p.id||d.p.type==='S'&&a.guaranteed) continue;
          let space=slots-cost+(a.travel+80<d.hit?cost:0);
          for(const q of releases) if(q.left+80<d.hit) space+=q.cost;
          if(space<(d.p.type==='S'?0.5:1)&&a.travel>=d.hit-80) {crowds=true;break;}
        }
        if(crowds) continue;
      }
      if(!fused&&mergeSoon<a.travel-pad&&!a.pair&&!a.fire&&cost>0&&slots-cost<2&&a.score<750&&
         !a.clearing&&a.p.type!=='K'&&a.dead<0) continue;
      if(a.pair&&kingOrdered&&slots<2) continue;
      if(a.p.type!=='K'&&!a.clearing&&reserve&&!kingOrdered&&cost>0&&slots-cost<1&&
        now+kingEta>king.cdEnd+40) continue;
      if(!a.fire&&a.p.type!=='K'&&!king.moving&&!kingOrdered) {
        const leaving=departing.concat(a.pair?[a.p,a.pair]:[a.p]);
        const saved=leaving.map(p=>board[sq(p.x,p.y)]);
        for(const p of leaving) board[sq(p.x,p.y)]=null;
        const opened=danger(king);
        for(let i=0;i<leaving.length;i++) board[sq(leaving[i].x,leaving[i].y)]=saved[i];
        if(opened+40<kingEta&&opened<=Math.min(a.travel,Math.max(0,king.cdEnd-now)+per.K)) continue;
      }
      if(a.fire&&out.some(o=>o.x===a.g.x&&o.y===a.g.y)) continue;
      out.push({id:a.p.id,x:a.g.x,y:a.g.y,append:false});
      if(newAnchor) anchorOrdered=true;
      if(a.p.type==='R'&&palace(a.p.x,a.p.y,side)) palaceRLeft--;
      used.add(a.p.id);
      if(!a.fire) departing.push(a.p);
      if(a.pair) departing.push(a.pair);
      if(!a.fire) {claimed.add(sq(a.g.x,a.g.y));destinations[a.p.id]={x:a.g.x,y:a.g.y,per:per[a.p.type],end:now+a.travel};
        scheduled.push(a.path||[{x:a.g.x,y:a.g.y,t:a.travel,last:true}]);}
      if(a.p.type==='K') kingOrdered=true;
      if(a.pair) {
        fused=true;
        out.push({id:a.pair.id,x:a.g.x,y:a.g.y,append:false});used.add(a.pair.id);
        destinations[a.pair.id]={x:a.g.x,y:a.g.y};
      }
      slots-=cost;
      if(cost) releases.push({left:a.travel,cost});
    }
    // Guns must be issued before movement fills the last slot (pump checks the cap).
    out.sort((a,b)=>(own.find(p=>p.id===b.id).type==='C'&&board[sq(b.x,b.y)]?1:0)-
      (own.find(p=>p.id===a.id).type==='C'&&board[sq(a.x,a.y)]?1:0));
    lastOrders=out.length;
    return out;
  }};
};


