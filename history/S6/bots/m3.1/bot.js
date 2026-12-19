/* ============================================================================
   这是你的程序。程序部分只改这一个文件；作品说明填写在同目录的 meta.json。
   这是赛季 6 统一基模（hg），可以直接在本文件上改。

   跑一下看看：
     node clock.js
    node runner/cli.js check --bot bots/submissions/m3.1/bot.js

   想看它和别人打：
     node runner/cli.js spar --bot bots/submissions/m3.1/bot.js --games 6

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
  const lastGoal = new Map();
  let lastAct = -1e9;
  const board = new Array(90).fill(null);
  const BIG = 1e12;
  const sq = (x,y) => y*9+x;
  const distance = (a,b) => Math.abs(a.x-b.x)+Math.abs(a.y-b.y);
  const palace = (x,y,s) => x>=3 && x<=5 && (s==='r' ? y>=7 : y<=2);
  const palDist = (x,y,s) => Math.max(3-x,0,x-5)+Math.max(s==='r'?7-y:y-2,0);
  const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
  const horseSteps=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
  const horseHops=new Uint8Array(90), hopQueue=new Uint8Array(90);

  return { interval: 120, onTurn(api) {
    const now=api.t, cfg=api.cfg, unit=cfg.moveMs, pad=160;
    const shots=api.shots||[];
    const own=api.mine(), foes=api.foes(), ownBond=api.bonds();
    const present=new Set();
    for(const p of api.pieces) {present.add(p.id);known.set(p.id,{type:p.type,side:p.side});}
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
        p.type==='A'?1500:p.type==='C'?850:val(p);
      const pos=p.moving||p, d=palDist(pos.x,pos.y,side);
      return base+('RHC'.includes(p.type)&&d<=2?1000/(d+1):0);
    };
    const mineValue=p=>p.type==='K'?120000:p.type==='A'?1500:val(p);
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
        if(palace(x,y,side)) s+=ownBond.C?180:1050;
        if((x===1||x===7)&&y===(side==='r'?7:2)) s+=45;
      }
      if(ty==='E') {
        if(palace(x,y,side)) s+=100;
        if(p.star===1&&(x===2||x===6)&&y===home) s-=220;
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
            if(f.type==='K'&&final&&!enemyShields) captureScore=Math.max(captureScore,40000);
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
          /* 裁决时"阵亡中的兵"按满值计给原主，所以吃兵不吃子力，只是拆威胁；
             真正换来分数的是车/马/炮/士。把兵的价值压低，免得把名额浪费在吃兵上。 */
          const cv=victim.type==='S'?40:worth(victim);
          captureScore=Math.max(captureScore,cv*probability);
          /* 吃将 +3 分：敌方无士时这是全局最贵的一步，压过普通动作，但仍低于"保住自己的将"。 */
          if(victim.type==='K') captureScore=Math.max(captureScore,
            enemyShields?(guaranteed?15000:1500):(guaranteed?80000:8000));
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
          score-=pv*r.risk*1.25;
          if(flee&&!locked) score-=pv*0.7;
          actions.push({p,g,score,fire,travel,dead,guaranteed});
          continue;
        }
        score-=pv*r.risk*(ty==='K'?4:1.6+(protect?2.4:0));
        if(flee) score+=pv*1.4*Math.max(0.15,1-curDanger/(unit*1.5));
        score+=feature(p,g.x,g.y,travel)-currentFeature;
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
          const duration=(a.star+1)*per.E;
          const bk=sq(b.x,b.y),saved=board[bk];
          board[bk]=null;
          const r=exposure(a,g.x,g.y,duration,2*cool.E,-1);
          board[bk]=saved;
          const score=650+(elephantN>=cfg.eMax?250:0)+a.star*100-val(a)*r.risk*3;
          actions.push({p:first,g,score,travel:duration,pair:second,fire:false});
        }
      }
    }
    const out=[],used=new Set(),claimed=new Set();
    let kingOrdered=false;
    const reserve=kingEta<per.K+cool.K+unit && !king.moving;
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
      a.score-=70; // Allow coordinated clearance and defense outside the gun line.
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
    /* 把空余的并发名额用上：只有静止的子能被吃，闲着的子站在原地就是活靶子。
       移动中的子不可被吃，所以只要落点安全、站位不吃亏，把名额用上就是拿机动性换子力。
       正式赛并发可能只有 1，这条尤其值钱。 */
    while(slots>=0.5){
      let pick=null;
      for(const p of available){
        if(used.has(p.id)) continue;
        const cur=feature(p,p.x,p.y,0);
        for(const g of api.legal(p.id)){
          if(g.kind==='fire'||g.kind==='shoot') continue;
          if(board[sq(g.x,g.y)]) continue;
          const travel=p.type==='H'?2*per.H:p.type==='E'?Math.abs(g.x-p.x)*per.E:
            (p.type==='R'||p.type==='C')?distance(p,g)*per[p.type]:per[p.type];
          const r=exposure(p,g.x,g.y,travel,cool[p.type],-1);
          if(r.risk>0.20) continue;
          const delta=feature(p,g.x,g.y,travel)-cur;
          if(delta<-200) continue;
          let conflict=false;
          for(const q of own) if(q.id!==p.id&&q.moving){
            const dest=destinations[q.id]||q.moving;
            if(dest.x===g.x&&dest.y===g.y){conflict=true;break;}
          }
          if(conflict) continue;
          const sc=delta-r.risk*500;
          if(!pick||sc>pick.sc) pick={p,g,sc};
        }
      }
      if(!pick) break;
      const freeRook=pick.p.type==='R'&&palace(pick.p.x,pick.p.y,side)&&ownBond.R&&palaceRLeft>0;
      const cost=freeRook?0:pick.p.type==='S'?0.5:1;
      if(cost>slots+1e-9) break;
      out.push({id:pick.p.id,x:pick.g.x,y:pick.g.y,append:false});
      used.add(pick.p.id);
      claimed.add(sq(pick.g.x,pick.g.y));
      destinations[pick.p.id]={x:pick.g.x,y:pick.g.y};
      if(freeRook) palaceRLeft--;
      slots-=cost;
    }
    // Guns must be issued before movement fills the last slot (pump checks the cap).
    out.sort((a,b)=>(own.find(p=>p.id===b.id).type==='C'&&board[sq(b.x,b.y)]?1:0)-
      (own.find(p=>p.id===a.id).type==='C'&&board[sq(a.x,a.y)]?1:0));
    /* ---- 主动变招（规则「七、主动变招」）：
       双方连续 12 秒没有发起新的移动或炮击，且场上没有在途棋子或炮弹时，
       要找一条能改善站位或打开路线的合法走法；单纯来回走不算有效变招，
       明显丢子、丢将的走法也不算"合理安全"，那就继续等下一轮再判断。 ---- */
    const inFlight=api.pieces.some(p=>p.moving)||shots.length>0;
    if(!out.length&&now-lastAct>12000&&!inFlight&&available.length){
      let best=null;
      for(const p of available){
        const cur=feature(p,p.x,p.y,0);
        for(const g of api.legal(p.id)){
          if(g.kind==='fire'||g.kind==='shoot') continue;
          const victim=board[sq(g.x,g.y)];
          if(victim) continue;
          const travel=p.type==='H'?2*per.H:p.type==='E'?Math.abs(g.x-p.x)*per.E:
            (p.type==='R'||p.type==='C')?distance(p,g)*per[p.type]:per[p.type];
          const r=exposure(p,g.x,g.y,travel,cool[p.type],-1);
          if(r.risk>0.15) continue;
          const last=lastGoal.get(p.id);
          if(last&&last.x===g.x&&last.y===g.y) continue;
          const sc=(feature(p,g.x,g.y,travel)-cur)-r.risk*600-travel/unit*8;
          if(!best||sc>best.sc) best={p,g,sc};
        }
      }
      if(best) out.push({id:best.p.id,x:best.g.x,y:best.g.y,append:false});
    }
    if(out.length){
      lastAct=now;
      for(const o of out) lastGoal.set(o.id,{x:o.x,y:o.y});
    }
    return out;
  }};
};


