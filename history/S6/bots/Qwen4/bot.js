/* ============================================================================
   这是你的程序。程序部分只改这一个文件；作品说明填写在同目录的 meta.json。
   这是赛季 6 统一基模（hg），可以直接在本文件上改。

   跑一下看看：
     node clock.js
    node runner/cli.js check --bot bots/submissions/Qwen4/bot.js

   想看它和别人打：
     node runner/cli.js spar --bot bots/submissions/Qwen4/bot.js --games 6

   规则：只编辑 bot.js 和同目录的 meta.json。改 runner/ 或 engine/ 一律视为作弊 —— 正式赛用的是
   主办方那份裁判，你本地改出的"胜利"在那边跑不出来。
   ========================================================================== */

/* cannon · 炮阵压制 + 象经济。基于赛季 6 统一基模（hg）修改：
 * 1) 主动变招兜底：双方 12 游戏秒无行动且全场静止时，强制选安全非回头走法；
 * 2) 象合并允许冷却错开 ≤400ms 的配对（排队指令），并按升星子力收益+补象位计分；
 * 3) 敌方 3 星象疾行倍率修正 0.46→0.42；
 * 4) 目标格冲突检查覆盖排队中的己方指令。
 * Source: hg unified base (season 6); window scheduler lineage gpt6.1sol.
 */
/* Window scheduler: all clocks are game clocks; transit uses this game's actual rates. */
module.exports = function windowBot(ctx) {
  const side = ctx.side, enemy = side === 'r' ? 'b' : 'r';
  const home = side === 'r' ? 9 : 0, forward = side === 'r' ? -1 : 1;
  const kinds = ['R','H','C','E','A','K','S'];
  const memory = Object.create(null), destinations = Object.create(null);
  const known = new Map(), pending = {r:new Set(),b:new Set()};
  // 主动变招：双方 12 游戏秒无新行动且全场静止时，必须找安全变招；prevSq 防单纯来回走。
  let lastActive = 0;
  const prevSq = Object.create(null);
  // 90s 无吃子判和钟：只有真实吃子重置（复活/合并不重置）。领先时封盘等裁决，落后时抢接触。
  let prevAlive = new Map(), lastCapture = 0;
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
    const curIds=present;
    for(const [id,rec] of prevAlive) {
      if(curIds.has(id)) continue;
      if(rec.type==='E'&&api.pieces.some(q=>q.side===rec.side&&q.type==='E'&&
        q.star===rec.star+1&&q.x===rec.mx&&q.y===rec.my)) continue;
      lastCapture=now;
    }
    prevAlive=new Map();
    for(const p of api.pieces) prevAlive.set(p.id,{type:p.type,star:p.star,side:p.side,
      mx:p.moving?p.moving.x:p.x,my:p.moving?p.moving.y:p.y});
    for(const s of [side,enemy]) for(const id of pending[s]) if(present.has(id)) pending[s].delete(id);
    for(const [id,rec] of known) if(rec.type==='S'&&!present.has(id)) pending[rec.side].add(id);
    const king=own.find(p=>p.type==='K'), targetKing=foes.find(p=>p.type==='K');
    if (!king || !targetKing) return [];
    board.fill(null);
    let moving=0, shields=0, enemyShields=0, elephantN=0, anyMoving=false;
    let foeMoving=0, earliestFoe=BIG;
    const eb={C:false,H:false,E:0,R:false};
    for(const p of foes) if(!p.moving&&palace(p.x,p.y,enemy)) {
      if(p.type==='C') eb.C=true;
      if(p.type==='R') eb.R=true;
      if(p.type==='H') eb.H=true;
      if(p.type==='E') eb.E=Math.max(eb.E,p.star);
    }
    for (const p of api.pieces) {
      if (!p.moving) board[sq(p.x,p.y)]=p; else anyMoving=true;
      if (p.side===side) {
        if(p.moving) {
          if(p.type==='S') moving+=0.5;
          else if(!(p.type==='R'&&palace(p.x,p.y,side)&&ownBond.R)) moving++;
        }
        if(p.type==='A' && !p.moving) shields++;
        if(p.type==='E') elephantN++;
      } else {
        if(p.moving) {
          if(p.type==='S') foeMoving+=0.5;
          else if(!(p.type==='R'&&palace(p.x,p.y,enemy)&&eb.R)) foeMoving++;
          earliestFoe=Math.min(earliestFoe,p.moving.t1-now);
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
    if(eb.E) ep.E=unit*[0,0.70,0.58,0.42][eb.E];
    if(anyMoving||shots.length) lastActive=now;
    const stalled=!anyMoving&&!shots.length&&now-lastActive>=12000;
    const val=p=>api.value(p.type,p.star);
    const worth=p=>{
      const base=p.type==='K'?(enemyShields?2400:40000):
        p.type==='A'?1500:p.type==='C'?850:
        p.type==='S'?100+25*Math.min(p.revives||0,3):val(p);
      const pos=p.moving||p, d=palDist(pos.x,pos.y,side);
      // 入侵到九宫附近的敌兵是吃大子的直接威胁，必须优先清除。
      return base+('RHC'.includes(p.type)&&d<=2?1000/(d+1):0)+
        (p.type==='S'&&d<=3?600/(d+1):0);
    };
    // 兵复活按满值计裁决、1星象可再生：它们的"风险成本"低于账面子力。
    // 领先时子力银行升值（defend/hold）：风险成本提高、深入收紧，避免领先换子回吐。
    let defend=0,hold=0;
    const mineValue=p=>p.type==='K'?120000:p.type==='A'?1500:
      p.type==='S'?60+15*Math.min(p.revives||0,3):
      p.type==='E'&&p.star===1?140:val(p)*(1+defend*0.3);
    let myMaterial=0,foeMaterial=pending[enemy].size*100;
    for(const p of own) if(p.type!=='K') myMaterial+=val(p);
    for(const p of foes) if(p.type!=='K') foeMaterial+=val(p);
    myMaterial+=pending[side].size*100;
    const materialLead=myMaterial-foeMaterial;
    defend=Math.min(1,Math.max(0,(materialLead-220)/950));
    hold=Math.min(1,Math.max(0,(materialLead-380)/750));
    // 终局时刻 = min(硬上限, 最后吃子+90s)。无吃子时钟可能远早于 600s 结束对局。
    const finishBy=Math.min(cfg.maxMs||600000,lastCapture+(cfg.drawMs||90000));
    const clockLeft=finishBy-now;
    const timeFrac=now/(finishBy*1.15);
    const desperate=materialLead<0&&clockLeft<unit*3;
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
      // 敌方并发已满时，这只子要等名额释放才能动——低 maxMov 下威胁被高估会过度保守。
      const w=f.type==='S'?0.5:1;
      if(foeMoving+w>cfg.maxMov+1e-9&&!(f.type==='R'&&eb.R&&palace(f.x,f.y,enemy)))
        r=Math.max(r,Math.min(earliestFoe,unit*2));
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
        // 兵可在落地冷却期间逼近一格再吃——合并后的双倍冷却对此尤其脆弱。
        if(land>0&&f.p.type==='S') {
          const fwd=(enemy==='r'?-1:1)*(f.p.turned?-1:1);
          const crossNow=f.p.turned||(enemy==='r'?f.y<=4:f.y>=5);
          const steps=[[f.x,f.y+fwd]];
          if(crossNow) steps.push([f.x-1,f.y],[f.x+1,f.y]);
          for(const st of steps) {
            const sx=st[0],sy=st[1];
            if(sx<0||sx>8||sy<0||sy>9) continue;
            if(occupied(sx,sy,p.id,dead)) continue;
            const crossThere=f.p.turned||(enemy==='r'?sy<=4:sy>=5);
            const hits=(sx===x&&sy+fwd===y)||(crossThere&&sy===y&&Math.abs(sx-x)===1);
            if(hits) eta=Math.min(eta,f.ready+2*ep.S+ec.S);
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
    if(!slots&&!freeRookReady) return [];
    if(!available.length&&!own.some(p=>p.type==='E'&&p.star<3&&!p.moving&&!p.busy&&!p.q)) return [];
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
        // 高星象是子力银行（2星520/3星1300）：守宫吃疾行羁绊，不再出击送子。
        if(palace(x,y,side)) s+=p.star===3?420:p.star===2?170:100;
        // 1星象让出补象位：补象循环每12s白赚200子力，是子力裁决的免费收入。
        if(p.star===1&&(x===2||x===6)&&y===home) s-=elephantN<cfg.eMax?310:55;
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
          score-=pv*r.risk*1.25;
          if(flee&&!locked) score-=pv*0.7;
          actions.push({p,g,score,fire,travel,dead,guaranteed,risk:r.risk});
          continue;
        }
        score-=pv*r.risk*(ty==='K'?4:desperate&&ty==='S'?0.3:1.6+defend*0.6+(protect?2.4:0));
        // 落后且时钟将尽：兵是廉价的时钟重置器（复活中的兵按满值计入子力裁决）。
        if(desperate&&ty==='S') score+=Math.max(60,240-40*(p.revives||0));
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
        // 领先时非保证吃子的行动一律收紧：子力裁决下领先就是胜利，别拿银行去冒险。
        // 但敌将无士掩护时例外：吃将胜=3分，追杀裸将比封盘子力胜更值。
        if(hold>0&&!flee&&!guaranteed&&ty!=='K'&&ty!=='A'&&!clearing&&enemyShields>0) {
          const depth=palDist(g.x,g.y,side);
          score-=hold*(ty==='S'?30:52+18*Math.max(0,travel/unit-1)+14*Math.max(0,depth-2));
        }
        if(protect&&ty!=='K'&&ty!=='A'&&!clearing) {
          const retreat=palDist(p.x,p.y,side)-palDist(g.x,g.y,side);
          score+=retreat*(180+Math.min(500,materialLead*0.3));
          if(retreat>0&&r.risk<0.05) score+=120;
        }
        // Do not land on a reserved friendly destination (moving or queued).
        let conflict=false;
        for(const q of own) if(q.id!==p.id&&(q.moving||(q.q>0&&destinations[q.id]))) {
          const dest=destinations[q.id]||q.moving;
          if(dest.x===g.x&&dest.y===g.y) {conflict=true;break;}
        }
        if(!conflict) actions.push({p,g,score,fire:false,travel,dead,guaranteed,clearing,risk:r.risk});
      }
    }

    // Pair orders are atomic: two equally long flights into the same empty square.
    // 冷却错开 ≤400ms 的两只同星象也能配对：先令冷却中的象排队，落地差仍在 600ms 窗口内。
    if(slots>=2) {
      const eles=own.filter(p=>p.type==='E'&&p.star<3&&!p.moving&&!p.busy&&!p.q);
      for(let i=0;i<eles.length;i++) {
        const a=eles[i];
        for(let j=i+1;j<eles.length;j++) {
          const b=eles[j]; if(a.star!==b.star) continue;
          const ra=Math.max(0,a.cdEnd-now), rb=Math.max(0,b.cdEnd-now);
          if(Math.abs(ra-rb)>400) continue;
          const palA=palace(a.x,a.y,side), palB=palace(b.x,b.y,side);
          // 错峰时宫象羁绊可能在两只象起飞之间变化，落点时刻差会失控——只配同宫/同野的。
          if((ra>0||rb>0)&&palA!==palB) continue;
          // Issue the outside elephant first: the palace elephant keeps the speed
          // bond active until both commands have captured identical flight times.
          const first=palA&&!palB?b:a;
          const second=first===a?b:a;
          const la=api.legal(a.id),lb=api.legal(b.id);
          for(const g of la) if(g.kind==='move'&&lb.some(h=>h.kind==='move'&&h.x===g.x&&h.y===g.y)) {
            const duration=(a.star+1)*per.E;
            const bk=sq(b.x,b.y),saved=board[bk];
            board[bk]=null;
            const r=exposure(a,g.x,g.y,duration,2*cool.E,-1);
            board[bk]=saved;
            if(r.risk>0.6) continue;
            const gain=[0,120,260,0][a.star];
            let spawnBonus=elephantN-1<cfg.eMax?160:0;
            if(!board[sq(2,home)]) spawnBonus+=80;
            if(!board[sq(6,home)]) spawnBonus+=80;
            const homeMerge=palace(g.x,g.y,side);
            const across=side==='r'?g.y<5:g.y>4;
            const score=900+gain+spawnBonus+a.star*260+(homeMerge?145:0)-(across?350:0)-
              val(a)*r.risk*3-(ra>0||rb>0?60:0);
            actions.push({p:first,g,score,travel:duration,pair:second,fire:false,risk:r.risk});
          }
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
      if(used.has(a.p.id)||claimed.has(sq(a.g.x,a.g.y))) continue;
      if(a.pair&&used.has(a.pair.id)) continue;
      if(a.score<=0) {
        // 主动变招兜底：全静止 12 秒后，选一步安全、非原路返回的走法，避免坐等子力判负。
        if(!stalled) continue;
        if(a.p.type==='K'&&!reserve) continue;
        if(a.risk>(desperate?0.65:0.35)&&!(a.dead>=0&&a.guaranteed)) continue;
        if(a.score<(desperate?-1500:-600)) continue;
        const ps=prevSq[a.p.id];
        if(ps&&ps.x===a.g.x&&ps.y===a.g.y) continue;
        if(a.pair) {
          const ps2=prevSq[a.pair.id];
          if(ps2&&ps2.x===a.g.x&&ps2.y===a.g.y) continue;
        }
      }
      const freeRook=!a.fire&&!a.pair&&a.p.type==='R'&&palace(a.p.x,a.p.y,side)&&
        ownBond.R&&palaceRLeft>0;
      const cost=a.fire?0:a.pair?2:a.p.type==='S'?0.5:freeRook?0:1;
      if(cost>slots+1e-9||(a.fire&&slots<1)) continue;
      if(a.p.type!=='K'&&!a.clearing&&reserve&&!kingOrdered&&slots-cost<1) {
        // 在途棋子若能在将受威胁前落地腾出名额，这一步仍然安全。
        let freed=slots-cost;
        const deadline=Math.max(0,kingEta-240);
        for(const q of own) if(q.moving&&q.moving.t1-now<=deadline)
          freed+=q.type==='S'?0.5:(q.type==='R'&&palace(q.x,q.y,side)&&ownBond.R?0:1);
        if(freed<1) continue;
      }
      // 让开防线会立刻暴露将：动车前重估将的最早威胁，恶化且将来不及反应就放弃。
      if(!a.fire&&a.p.type!=='K'&&!a.clearing&&!king.moving&&kingEta<per.K+cool.K+unit*2) {
        const st=sq(a.p.x,a.p.y), saved=board[st];
        const ps=a.pair?sq(a.pair.x,a.pair.y):-1, saved2=ps>=0?board[ps]:null;
        board[st]=null; if(ps>=0) board[ps]=null;
        const h=danger(king);
        board[st]=saved; if(ps>=0) board[ps]=saved2;
        if(h<kingEta-120&&h<Math.max(0,king.cdEnd-now)+240) continue;
      }
      if(a.fire&&out.some(o=>o.x===a.g.x&&o.y===a.g.y)) continue;
      out.push({id:a.p.id,x:a.g.x,y:a.g.y,append:false});
      if(freeRook) palaceRLeft--;
      used.add(a.p.id);
      if(!a.fire) {
        claimed.add(sq(a.g.x,a.g.y));destinations[a.p.id]={x:a.g.x,y:a.g.y};
        prevSq[a.p.id]={x:a.p.x,y:a.p.y};
      }
      if(a.p.type==='K') kingOrdered=true;
      if(a.pair) {
        out.push({id:a.pair.id,x:a.g.x,y:a.g.y,append:false});used.add(a.pair.id);
        destinations[a.pair.id]={x:a.g.x,y:a.g.y};
        prevSq[a.pair.id]={x:a.pair.x,y:a.pair.y};
      }
      slots-=cost;
    }
    if(out.length) lastActive=now;
    // Guns must be issued before movement fills the last slot (pump checks the cap).
    out.sort((a,b)=>(own.find(p=>p.id===b.id).type==='C'&&board[sq(b.x,b.y)]?1:0)-
      (own.find(p=>p.id===a.id).type==='C'&&board[sq(a.x,a.y)]?1:0));
    return out;
  }};
};


