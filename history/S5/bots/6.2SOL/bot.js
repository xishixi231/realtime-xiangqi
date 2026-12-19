/* HY4 derivative: temporal attack windows, joint launches and elephant development. */
module.exports = function sol(ctx) {
  'use strict';
  const SIDE = ctx.side, own = SIDE === 'r' ? 0 : 1;
  const R=0, H=1, C=2, E=3, A=4, K=5, S=6;
  const names = ['R','H','C','E','A','K','S'], kind = {R,H,C,E,A,K,S};
  const gap = 120, never = 1e12, tick = ms => Math.ceil(ms / 40) * 40;
  const X = Array.from({length:90}, (_,n) => n%9), Y = X.map((_,n) => n/9|0);
  const pos = (x,y) => y*9+x;
  const valid = (x,y) => x>=0 && x<9 && y>=0 && y<10;
  const home = [9,0], forward = [-1,1], center = [67,22];
  const progress = (s,z) => Math.abs(Y[z]-home[s]);
  const palace = (s,z) => X[z]>=3 && X[z]<=5 && progress(s,z)<=2;
  const dist = (a,b) => Math.abs(X[a]-X[b])+Math.abs(Y[a]-Y[b]);
  const palDist = (s,z) => Math.max(0,Math.abs(X[z]-4)-1)+Math.max(0,progress(s,z)-2);
  const eHome = (s,z) => Y[z]===home[s] && (X[z]===2 || X[z]===6);
  const pad = (s,z) => progress(s,z)===2 && (X[z]===1 || X[z]===7);
  const ortho = [[0,-1],[1,0],[0,1],[-1,0]];
  const diag = [[1,1],[1,-1],[-1,1],[-1,-1]];
  const ray = Array.from({length:90}, () => Array(90));
  const fan = Array.from({length:90}, () => []);
  for (let z=0; z<90; z++) for (const [dx,dy] of ortho) {
    const route = [];
    for (let x=X[z]+dx,y=Y[z]+dy; valid(x,y); x+=dx,y+=dy) {
      const e={z:pos(x,y), n:route.length+1, path:route.slice(), step:dx+9*dy};
      ray[z][e.z]=e; fan[z].push(e); route.push(e.z);
    }
  }
  const geo = Array.from({length:2}, (_,s) => Array.from({length:90}, (_,z) => {
    const t = [fan[z],[],fan[z],[],[],[],[],[],[],[]];
    const x=X[z], y=Y[z];
    const put = (a,u,v,n,path=[]) => { if (valid(u,v)) t[a].push({z:pos(u,v),n,path}); };
    for (const [dx,dy] of diag) {
      put(H,x+2*dx,y+dy,2,[pos(x+dx,y)]);
      put(H,x+dx,y+2*dy,2,[pos(x,y+dy)]);
      if (valid(x+dx,y+dy) && palace(s,pos(x+dx,y+dy))) put(A,x+dx,y+dy,1);
      for (let n=2;n<=4;n++) {
        const u=x+n*dx,v=y+n*dy;
        if (n===2 && Math.abs(v-home[s])>4) continue;
        const path=[];
        for (let i=1;i<n;i++) path.push(pos(x+i*dx,y+i*dy));
        put(n===2?E:n+4,u,v,n,path);
      }
    }
    for (const [dx,dy] of ortho) if (valid(x+dx,y+dy) && palace(s,pos(x+dx,y+dy))) put(K,x+dx,y+dy,1);
    put(S,x,y+forward[s],1);
    put(9,x,y-forward[s],1);
    if (progress(s,z)>=5) { put(S,x-1,y,1); put(S,x+1,y,1); }
    put(9,x-1,y,1); put(9,x+1,y,1);
    return t;
  }));
  const routes = (p,z) => geo[p.s][z][p.k===E&&p.star>1?p.star+5:p.k===S&&(p.turned||progress(p.s,z)===9)?9:p.k];
  const edge = (p,a,b) => (p.k===R || p.k===C) ? ray[a][b] : routes(p,a).find(e=>e.z===b);
  const hist = new Map(), plans = new Map(), freeLeg = new Map(), seenMotion = new Map(), shell = new Map();
  const lastFire = new Float64Array(90).fill(-never);
  const occ=Array(90).fill(null), lands=Array.from({length:90},()=>[]);
  const threat=Array.from({length:90},()=>[]);
  const fallenWing=new Float64Array(90).fill(-never);
  let lastActivity=0, lastAdvance=0, lastShotSig='', lastLoss=0, previous=new Map();

  return {interval:gap, onTurn(api) {
    const t=api.t, cfg=api.cfg, mm=cfg.moveMs, cap=cfg.maxMov, other=1-own;
    const friends=[], foes=[], air=[[],[]], kings=[], guards=[0,0], schools=[0,0];
    const bonds=[new Int8Array(7),new Int8Array(7)];
    const release=[[],[]], used=[0,0], per=[[],[]], cd=[[],[]];
    const shots=api.shots;
    const appeared=new Map();
    let diff=0, bestStar=0, ownElems=0, enemyStar=0, idles=0, rawAir=0;
    occ.fill(null);
    for (let z=0;z<90;z++) {lands[z].length=0; threat[z].length=0;}
    for (const src of api.pieces) {
      const s=src.side==='r'?0:1, k=kind[src.type], z=pos(src.x,src.y);
      const p={id:src.id,s,k,z,star:src.star,v:api.value(src.type,src.star),turned:src.turned,
        rv:src.revives||0,q:src.q,ammo:src.ammo,busy:src.busy,cd:Math.max(0,src.cdEnd-t),
        m:src.moving, to:src.moving?pos(src.moving.x,src.moving.y):-1, end:src.moving?src.moving.t1-t:0,
        at:0, ready:0, n:0, goal:z, slot:k===S?0.5:1};
      appeared.set(p.id,p);
      (s===own?friends:foes).push(p);
      if (k!==S && k!==K) diff+=(s===own?1:-1)*p.v;
      if (k===K) kings[s]=p;
      if (k===E) {
        schools[s]++;
        if (s===own) {ownElems++; if(p.star>bestStar) bestStar=p.star;}
        else if(p.star>enemyStar) enemyStar=p.star;
      }
      if (p.m) {
        air[s].push(p); rawAir++;
        const sig=p.m.t1+p.to/100;
        if(seenMotion.get(p.id)!==sig) {
          const old=previous.get(p.id);
          const continued=old?.m && old.to===p.z && old.q===p.q &&
            (p.k===R||p.k===C||p.k===H) && old.m.t1>=t-gap-40;
          if(!continued) {
            const instructed=s===own?plans.get(p.id):null;
            const started=instructed&&instructed.start===t-gap&&p.q?instructed.start:t;
            lastActivity=Math.max(lastActivity,started);
          }
          seenMotion.set(p.id,sig);
        }
      } else {
        seenMotion.delete(p.id);
        occ[z]=p;
        if (palace(s,z)) {
          bonds[s][k]=Math.max(bonds[s][k],p.star);
          if(k===A) guards[s]++;
        }
        if (s===own && !p.busy && !p.q && !p.cd) idles++;
      }
    }
    const shotSig=shots.map(q=>q.t1+':'+q.side+':'+q.x+':'+q.y).join();
    if (shots.length && shotSig!==lastShotSig) {
      for(const q of shots) {
        if(lastShotSig.includes(q.t1+':'+q.side+':'+q.x+':'+q.y)) continue;
        const fired=lastFire[pos(q.x,q.y)];
        lastActivity=Math.max(lastActivity,q.side===SIDE&&fired===t-gap?fired:t);
      }
    }
    lastShotSig=shotSig;
    for (const [id,p] of previous) if (!appeared.has(id)) {
      const merged=p.k===E&&p.m&&[...appeared.values()].some(q=>q.k===E&&q.s===p.s&&!q.m&&
        q.z===p.to&&q.star>p.star&&previous.get(q.id)?.star<q.star);
      if(!merged) {
        lastLoss=t;
        if(p.s===own&&p.k===E&&p.star>=2) fallenWing[p.m?p.to:p.z]=t;
      }
      hist.delete(id); plans.delete(id); shell.delete(id); freeLeg.delete(id); seenMotion.delete(id);
    }
    previous=appeared;
    if (!kings[own] || !kings[other] || !idles) return [];
    const kOwn=kings[own], kFoe=kings[other], centerOwn=center[own], centerFoe=center[other];
    const quiet=!rawAir&&!shots.length&&t-lastActivity>=12000;
    const limit=Math.min(cfg.maxMs-t,cfg.drawMs-(t-lastLoss)+80);
    const drive=diff>450?0.72:diff<-300?1.3:1;
    const launchPhase=t<Math.min(52000,mm*6);
    const single=cap===1;
    const initiative=t-lastAdvance>Math.min(14500,mm*3.7+2500) && diff<=0;

    for (let k=0;k<7;k++) {
      const rate=api.rate(names[k]), ob=bonds[other];
      const f=cfg.types[names[ob[H]&&k===R?H:ob[H]&&k===H?R:k]];
      per[own][k]=mm*rate.spd; cd[own][k]=mm*cfg.cdRatio*rate.cd;
      per[other][k]=mm*(k===E&&ob[E]?[0,.70,.58,.42][ob[E]]:f.spd);
      cd[other][k]=mm*cfg.cdRatio*f.cd;
    }
    for (const p of friends.concat(foes)) {
      p.goal=p.z;
      if (p.m) {
        const plan=p.s===own?plans.get(p.id):null;
        let at=tick(p.end);
        p.goal=p.to;
        if (plan && p.end>0 && (p.k===R || p.k===H || p.k===C)) {
          if (p.to!==plan.z && plan.end>t && plan.start<=t) {p.goal=plan.z; at=Math.max(at,plan.end-t);}
        }
        p.at=at;
        let weight=p.slot;
        if(p.k===R && palace(p.s,p.z)) {
          const old=freeLeg.get(p.id);
          if(old && old.t1===p.m.t1) weight=old.w;
          else {
            const predicted=plan&&plan.start>=t-gap&&plan.free;
            if(predicted || bonds[p.s][R]) weight=0;
            freeLeg.set(p.id,{t1:p.m.t1,w:weight});
          }
        }
        if (weight) {used[p.s]+=weight; release[p.s].push({at:p.s===own?at:tick(p.end),w:weight});}
        lands[p.to].push({p,at:p.end,until:p.goal===p.to?never:tick(p.end)+1});
        if(p.goal!==p.to) lands[p.goal].push({p,at:p.at,until:never});
        p.ready=at+cd[p.s][p.k];
      } else {
        p.ready=p.cd;
        if (p.busy) {
          let when=never;
          for (const sh of shots) if(sh.side===(p.s===0?'r':'b')) when=Math.min(when,tick(sh.t1-t));
          p.ready=Math.max(p.ready,(when===never?gap:when)+cd[p.s][p.k]);
        }
      }
      if(p.k===C) {
        const was=shell.get(p.id);
        let began=t;
        if(!p.m&&!p.busy&&!p.ammo) {
          if(p.cd) began=t+p.cd;
          else if(was&&was.z===p.z&&was.usable) began=Math.min(was.began,t);
        }
        p.reload=p.ammo?0:Math.max(40,cfg.reloadMs/(pad(p.s,p.goal)?3:1)-(t-began)-40);
        if(p.m||p.busy||p.cd) p.reload=cfg.reloadMs/(pad(p.s,p.goal)?3:1);
        shell.set(p.id,{began,z:p.z,usable:!p.m&&!p.busy&&!p.ammo});
      }
    }
    for (const s of [0,1]) release[s].sort((a,b)=>a.at-b.at);
    const free=Math.max(0,cap-used[own]);
    function slotAt(s,w) {
      let n=cap-used[s];
      if (n>=w) return 0;
      for (const e of release[s]) {n+=e.w; if(n>=w) return e.at;}
      return never;
    }
    const foeWalk=slotAt(other,1), foePawn=slotAt(other,.5);
    const myWalk=slotAt(own,1), myPawn=slotAt(own,.5);
    const cannonStep=per[other][C]/cfg.shotSpeed;
    let batch=null;
    const uncertain=Array.from({length:90},()=>[]);
    for (const f of foes) {
      const from=f.goal, k=f.k;
      let horseFirst=false;
      if (f.m) {
        threat[f.to].push({f,from:f.z,hit:f.end,prob:1});
        if (f.q && (k===R || k===C || k===H)) {
          const fx=X[f.to]-X[f.z], fy=Y[f.to]-Y[f.z];
          if ((fx===0)!==(fy===0)) {
            if (k===H) {
              horseFirst=true;
              for (const dir of [-1,1]) {
                const x=X[f.to]+(fx||dir), y=Y[f.to]+(fy||dir);
                if(!valid(x,y)) continue;
                const z=pos(x,y), hit=tick(f.end)+per[other][H];
                threat[z].push({f,from:f.z,hit,prob:.73});
                if(occ[z]?.s===other) continue;
                uncertain[z].push({p:f,at:hit});
                for(const e of routes(f,z)) {
                  const first=Math.max(tick(hit)+cd[other][H],foeWalk);
                  threat[e.z].push({f,from:z,first,d:tick(per[other][H])+per[other][H],n:e.n,path:e.path,prob:.67,hyp:true});
                  threat[e.path[0]].push({f,from:z,first,d:per[other][H],n:1,path:[],prob:.79,hyp:true,leg:true,next:e.z});
                }
              }
            } else {
              for (const e of fan[f.to]) if(e.step===fx+9*fy) {
                threat[e.z].push({f,from:f.z,hit:tick(f.end)+(e.n-1)*tick(per[other][k])+per[other][k],
                  prob:k===R?.68:.28,path:e.path});
                if(occ[e.z]) break;
              }
            }
          }
        }
      }
      if(horseFirst) continue;
      const first=Math.max(f.ready,k===S?foePawn:k===R&&palace(other,from)?0:foeWalk);
      for (const e of routes(f,from)) {
        const d=k===C?e.n*cannonStep:k===E?e.n*per[other][E]:(e.n-1)*tick(per[other][k])+per[other][k];
        threat[e.z].push({f,from,first,d,n:e.n,path:e.path,shot:k===C,prob:f.m?.74:1});
        if(k===H) threat[e.path[0]].push({f,from,first,d:per[other][H],
          n:1,path:[],prob:f.m?.78:.97,leg:true,next:e.z});
        if(k===C) threat[e.z].push({f,from,first,d:(e.n-1)*tick(per[other][C])+per[other][C],
          n:e.n,path:e.path,prob:f.m?.63:.88,leg:true});
      }
    }
    for (const sh of shots) if(sh.side!==SIDE)
      threat[pos(sh.x,sh.y)].push({f:null,hit:sh.t1-t,prob:1});

    function block(z,at,omit,omit2,kill,dead,placed,settle) {
      const p=occ[z];
      if (p && p.id!==omit && p.id!==omit2 && (p.id!==kill||at<dead) && !batch?.depart.has(p.id)) return p;
      if (z===placed && at>=settle) return 1;
      const arriving=batch?.arrive.get(z);
      if(arriving && arriving.hit<=at+1 && arriving.p.id!==omit && arriving.p.id!==omit2) return arriving.p;
      for (const q of lands[z]) if(q.at<=at+1 && at<=q.until && q.p.id!==omit && q.p.id!==omit2 && (q.p.id!==kill||at<dead)) return q.p;
      return null;
    }
    function clear(path,at,omit,omit2,kill,dead,placed,settle) {
      for (let i=0;i<path.length;i++) if(block(path[i],at,omit,omit2,kill,dead,placed,settle)) return false;
      return true;
    }
    function loss(p,z,land,until,kill=0,omit2=0,placed=-1,settle=0,impact=land,ignored=0) {
      let risk=0, first=never, attacker=null, hard=0;
      const omit=p.id;
      for (const a of threat[z]) {
        const f=a.f;
        if (f && f.id===ignored) continue;
        let hit, prob=a.prob;
        if (a.hit!==undefined) {
          hit=a.hit;
          if(hit+1<land || (f&&f.id===kill&&impact<hit-1)) continue;
          if(a.path && !clear(a.path,hit,omit,omit2,kill,impact,placed,settle)) continue;
        } else {
          if(a.leg && (!land || occ[z]&&occ[z]!==p&&occ[z].id!==omit2)) continue;
          let start=a.shot ? Math.max(a.first,land) : Math.max(a.first,land-a.d+2);
          if(a.leg && (start>=land-gap*.25 || a.next!==undefined&&occ[a.next]?.s===other)) continue;
          if(a.hyp && (p.k!==K || myShieldAt(p.s,start))) prob*=.79;
          if(start+a.d>until+mm*1.25) continue;
          if (f.id===kill && (!a.shot || start>=impact-1)) continue;
          if(a.shot) {
            if(!f.ammo) start=Math.max(start,a.first+f.reload);
            let screens=0;
            for (const u of a.path) if(block(u,start,omit,omit2,kill,impact,placed,settle)) screens++;
            const direct=bonds[other][C] ||
              air[other].some(v=>v.k===C&&palace(other,v.to)&&v.end<=start);
            if(screens!==1 && !(direct&&screens===0)) continue;
            if(!f.ammo) prob*=.85;
          } else if (a.path.length && !clear(a.path,start,omit,omit2,kill,impact,placed,settle)) {
            const later=Math.max(start,land);
            if(later===start || !clear(a.path,later,omit,omit2,kill,impact,placed,settle)) continue;
            start=later;
          }
          hit=start+a.d;
          if(f.id===kill && hit>=impact && !a.shot) continue;
          if(!a.shot && (f.k===R || f.k===H) && a.n>=3) prob*=.92;
          if (f.k===K && !guards[other]) prob*=.8;
        }
        if(hit<first) {first=hit;attacker=f;}
        let score=prob;
        if(hit>until+1) score*=Math.max(0,.34*(1-(hit-until)/(mm*.8+gap)));
        if(score>risk) risk=score;
        if(a.hit!==undefined && a.prob===1 && hit<=until+1) hard=1;
      }
      return {risk,first,attacker,hard};
    }
    function myShieldAt(s,when) {
      return guards[s]>0 || air[s].some(p=>p.k===A&&p.end<=when);
    }

    // From visible motion only: model forced arrivals separately from attacks a foe can choose.
    const myGuard=guards[own], foeGuard=guards[other];
    const kingRest=Math.max(kOwn.ready,myWalk);
    const kingNow=loss(kOwn,kOwn.goal,kOwn.m?kOwn.at:0,kingRest+gap);
    const endangered=kingNow.first<Math.max(mm*.9,kingRest+2*gap);
    const ourZone=foes.some(p=>(p.k===R||p.k===H||p.k===S||p.k===E)&&palDist(own,p.goal)<=2) ||
      kingNow.first<mm*1.5;
    const kingAfter = new Float64Array(90).fill(-1);
    const closeThreat=foes.filter(f=>[R,H,S].includes(f.k)&&palDist(own,f.goal)<=3);
    const fortify=diff>=300 && (closeThreat.length>0 || t>cfg.drawMs);
    function twoMovePressure(p,z,at,kill=0,op=0) {
      let total=0;
      for(const f of foes) {
        const k=f.k;
        if(f.id===kill || (k!==R&&k!==C&&k!==H&&k!==S)) continue;
        if(k===S&&palDist(own,f.goal)>3) continue;
        if((k===C||k===R)&&palDist(own,f.goal)>5) continue;
        if(k===H&&dist(f.goal,z)>6) continue;
        let best=0;
        for(const e of routes(f,f.goal)) {
          if(k!==R&&k!==C&&dist(e.z,z)>4) continue;
          if(k===R&&palDist(own,e.z)>3) continue;
          if(k===C&&dist(e.z,z)>5) continue;
          const r=edge(f,e.z,z);
          if(!r || e.z===z) continue;
          if(!clear(e.path,0,p.id,op,kill,0,-1,0)) continue;
          const v=block(e.z,0,p.id,op,kill,0,-1,0);
          if(v&&v.s===other) continue;
          if(v&&k===C) continue;
          let screens=0;
          for(const u of r.path) if(block(u,at,f.id,p.id,kill,0,-1,0)) screens++;
          if(k===C?!(screens===1||screens===0&&(bonds[other][C]||palace(other,e.z))):screens!==0) continue;
          const dep=Math.max(f.ready,k===S?foePawn:foeWalk);
          const hit=dep+(e.n+r.n*(k===C?1/cfg.shotSpeed:1))*per[other][k]+cd[other][k]+(k===C?cfg.reloadMs*.5:0);
          const sig=hit/mm;
          const v0=(k===R?1:k===C?.9:k===H?.72:.6)/(1+sig*.36);
          if(v0>best) best=v0;
        }
        total+=best;
      }
      return total;
    }
    const waiting = new Map(), ownCurrent = new Map(), safe = [];
    if(kOwn.m) waiting.set(kOwn.id,kingNow);
    for (const p of friends) {
      if(p.m) continue;
      const lane=p.k===S?myPawn:p.k===R&&palace(own,p.z)?0:myWalk;
      let ready=Math.max(p.ready,lane)+gap;
      const r=p===kOwn?kingNow:loss(p,p.z,0,ready);
      ownCurrent.set(p.id,r);
      if (p.k===R || p.k===C || p.k===H || p.k===K || p.k===A || (p.k===E&&p.star>1))
        waiting.set(p.id,r);
    }
    const legal = new Map(), acts=[];
    const clockValue=(p) => {
      if (p.k===S) return 28+14*Math.min(3,p.rv)+Math.min(35,progress(p.s,p.z)*4);
      if (p.k===K) return (guards[p.s]?950+900*(guards[p.s]===1):17500);
      if (p.k===A) return p.v+(guards[p.s]===1?430:155);
      if (p.k===C) return p.v+125;
      if (p.k===E && p.star===1) return 110;
      return p.v;
    };
    const actualGain=(p) => {
      if (p.k===K) return foeGuard?(foeGuard===1?2150:1150):50000;
      if (p.k===A) return p.v+(foeGuard===1?660:335);
      if (p.k===C) return p.v+145;
      if (p.k===S) return (palDist(own,p.goal)<2?120:35)+Math.min(55,p.rv*15);
      if (p.k===E&&p.star===1) return 90+Math.max(0,schools[other]-2)*30;
      return p.v;
    };
    const unlock=new Map();
    for(const p of friends) {
      if(p.m || p.busy || (p.k!==R&&p.k!==C&&p.k!==H)) continue;
      for(const e of routes(p,p.z)) {
        const v=occ[e.z];
        if(v?.s===own) continue;
        let blocker=null, blocked=false, n=0;
        for(const z of e.path) {
          const q=occ[z];
          if(!q) continue;
          n++;
          if(q.s===own && !blocker) blocker=q;
          if(n>1&&!(p.k===C&&v&&n===2)) {blocked=true;break;}
        }
        if(!blocker||blocked) continue;
        if(p.k===C&&v&&n===1&&!bonds[own][C]) continue;
        let options=unlock.get(blocker.id);
        if(!options) {options=[];unlock.set(blocker.id,options);}
        const value=v&&(v.k===K||v.k===C||v.k===R)?14:5;
        options.push({piece:p.id,path:e.path,z:e.z,value});
      }
    }
    function opensLane(p,z) {
      const options=unlock.get(p.id);
      if(!options) return 0;
      let gain=0;
      for(const o of options) if(o.z!==z&&!o.path.includes(z)) gain+=o.value;
      return Math.min(gain,80);
    }
    function defense(p,z,at,killed) {
      if(!fortify && !closeThreat.length) return 0;
      if(p.k!==C && p.k!==R && p.k!==H && p.k!==E && p.k!==A) return 0;
      const zone=palDist(own,z);
      let best=0;
      const direct=bonds[own][C] || palace(own,z);
      for(const f of closeThreat) {
        if(f.id===killed) continue;
        let strength=0;
        for (const r of routes(p,z)) {
          if(dist(r.z,f.goal)>2) continue;
          if(dist(r.z,kOwn.goal)>4) continue;
          let b=0;
          for(const u of r.path) if(block(u,at,p.id,0,killed,at,-1,0)) b++;
          if(p.k===C?!(b===1||direct&&b===0):b!==0) continue;
          if(occ[r.z]?.s===own && r.z!==kOwn.goal) continue;
          const d=dist(r.z,f.goal);
          strength=Math.max(strength,(66-d*20)/(1+r.n*(p.k===C?.11:.22)));
        }
        best+=strength;
      }
      if(p.k===C && direct && zone<=1) best+=36;
      if(p.k===R && progress(own,z)===1) best+=38;
      if(p.k===H && zone<=2) best+=17;
      return best;
    }
    function geometry(p,z,at,kill) {
      let mobility=0, pressure=0, cover=0;
      const zK=kFoe.goal, k=p.k;
      const support=bonds[own][C] || palace(own,z);
      for (const e of routes(p,z)) {
        const v=block(e.z,at,p.id,0,kill,at,-1,0);
        let n=0;
        for(const u of e.path) if(block(u,at,p.id,0,kill,at,-1,0)) {n++; if(k!==C || n>1) break;}
        if(n===0 && !v) mobility++;
        if(palace(other,e.z) && (n===0 || k===C&&n===1)) cover++;
        if(!v || v===1 || v.s===own || (n!==0 && k!==C)) continue;
        if(k===C && !(n===1 || n===0&&support)) continue;
        const distCost=k===C? .13:e.n*.26;
        const target=v.k===K?(foeGuard?110:190):v.k===S?17:v.k===A?79:Math.min(100,v.v*.14);
        const hold=v.k===A || v.k===K || v.k===E || v.cd>at ? 1 : .72;
        pressure+=target*hold/(1+e.n*distCost);
      }
      let score=0;
      if(k===C) {
        score+=pressure*1.12+Math.min(16,mobility)*2+Math.min(5,cover)*(support?14:8);
        if(palace(own,z)) score+=bonds[own][C]&& !palace(own,p.z)?54:169;
        if(pad(own,z)) score+=26+Math.min(22,cfg.reloadMs/mm*12);
        score+=Math.max(0,8-dist(z,zK))*3.2;
        if(X[z]===4 && palace(own,z)) score-=105;
      } else if(k===R || k===H) {
        score+=pressure*.69+Math.min(k===R?17:7,mobility)*(k===R?6:10)+Math.min(6,cover)*(k===R?23:18)*drive;
        score+=Math.max(0,11-dist(z,zK))*(k===R?10:11)*drive;
        if(k===R && (X[z]===0||X[z]===8)) score-=14;
        if(k===H && palace(own,z)) score-=38;
      } else if(k===S) {
        const y=progress(own,z);
        score+=pressure*.62+cover*30+Math.min(8,y)*13*drive;
        score+=Math.max(0,9-dist(z,zK))*(p.turned?9:5);
        if(p.turned && y<5) score+=14;
      } else if(k===E) {
        score+=pressure*.55+cover*15+mobility*5;
        if(p.star>1 && palace(own,z)) score+=p.star===3?170:90;
        if(p.star===1 && !eHome(own,z)) score+=15;
      } else if(k===K) {
        score+=mobility*23-Math.abs(X[z]-4)*16-progress(own,z)*12;
      } else {
        score+=progress(own,z)===0?44:0;
        score+=Math.min(3,dist(z,kOwn.goal))*8;
      }
      if(fortify && (k===C||k===R||k===H) && palDist(own,z)<=2) {
        score+=(3-palDist(own,z))*(k===C?21:k===R?15:8);
      }
      return score+defense(p,z,at,kill)*(fortify?1.7:1);
    }
    function reverseCan(p,from,to) {
      if(p.k===H&&dist(from,to)===1) return routes(p,from).some(e=>e.path[0]===to&&occ[e.z]?.s!==p.s);
      return !!edge(p,from,to);
    }
    function transit(p,e) {
      const d=per[own][p.k];
      return p.k===E?e.n*d:(e.n-1)*tick(d)+d;
    }
    function futureHazard(p,e,hit,shot,victim,predict) {
      const land=shot?0:hit, from=p.z, to=e.z;
      let lock=shot?tick(hit)+cd[own][C]:tick(hit)+cd[own][p.k];
      lock+=gap;
      const kill=victim||predict;
      const out=loss(p,shot?from:to,land,lock,kill?kill.id:0,0,-1,0,hit);
      if (!shot&&(p.k===R||p.k===C||p.k===H)) {
        let w=0;
        const dir=ray[from][to]?.step;
        const stepPer=per[own][p.k];
        for(let i=0;i<e.path.length;i++) {
          const u=e.path[i], prev=i?e.path[i-1]:from;
          const start=i*tick(stepPer), at=start+stepPer;
          // Friendly reservations can delay a leg past its predicted start.
          if(lands[u].some(l=>l.p.s===own&&l.p.id!==p.id&&l.at<=at+40&&l.until>=start)) w=Math.max(w,.98);
          for (const a of threat[prev]) {
            if (!a.f||a.hit===undefined||a.from!==u||a.prob!==1||a.hit<=start) continue;
            if(cfg.intercept&&cfg.policy!=='later') w=Math.max(w,1);
          }
          if (!cfg.intercept) continue;
          const occupant=occ[u];
          if(occupant&&occupant.s!==own&&dir) w=Math.max(w,.75);
          // At a frame boundary a blocked next leg leaves the mover exposed.
          if(i+1<e.path.length && lands[e.path[i+1]].some(l=>l.p.s===own&&l.at<=at+stepPer+40))
            w=Math.max(w,.90);
        }
        out.risk=Math.max(out.risk,w);
      }
      if(!shot&&cfg.intercept) {
        const pass=e.path.length ? e.path[e.path.length-1] : p.z;
        if(dist(pass,to)===1) {
          const legStart=(p.k===R||p.k===C||p.k===H)?(e.n-1)*tick(per[own][p.k]):0;
          const reverse=(f,earliest,future)=>{
            if(!f||f.s===own||!reverseCan(f,to,pass)) return;
            if(cfg.policy!=='earlier' && Math.max(earliest,legStart+40)+gap<hit) {
              out.risk=Math.max(out.risk,future?.73:cfg.policy==='both'?.87:.93);
            }
          };
          const v=occ[to];
          if(v) reverse(v,Math.max(v.ready,v.k===S?foePawn:foeWalk),false);
          for(const l of lands[to]) if(l.p.s!==own&&l.at<hit) {
            reverse(l.p,tick(l.at)+cd[other][l.p.k],true);
          }
        }
      }
      return out;
    }
    function findFollow(p,z,when) {
      for (const u of routes(p,z)) {
        if(block(u.z,when,p.id,0,0,0,-1,0)?.s===own) continue;
        if(clear(u.path,when,p.id,0,0,0,-1,0)) return true;
      }
      return false;
    }
    function kingPosition(p,z,arrival,killed) {
      let good=0, exits=0;
      const time=tick(arrival)+cd[own][K];
      for(const e of routes(p,z)) {
        const g=block(e.z,time,p.id,0,killed,time,-1,0);
        if(g && g.s===own) continue;
        exits++;
        const next=loss(p,e.z,time+per[own][K],time+per[own][K]+cd[own][K]+gap,killed);
        good+=1-next.risk;
      }
      const potential=ourZone?twoMovePressure(p,z,time,killed):0;
      return good*85+exits*22-potential*(myGuard?90:350);
    }
    function escapes(v) {
      if(v.exit!==undefined) return v.exit;
      return v.exit=api.legal(v.id).filter(g=>g.kind==='move'||g.kind==='cap').length;
    }
    const schoolFull = bestStar<3 && cap>=2;
    const centerOccupant=occ[centerOwn];
    const others2=friends.filter(p=>p.k===E&&p.star===2);
    const others3=friends.filter(p=>p.k===E&&p.star===3);
    const farmNear=centerOwn+forward[own]*27;
    const farmLeft=farmNear-3, farmRight=farmNear+3;
    const centerReserved=schoolFull && !others3.length &&
      (others2.length>0 || t<cfg.drawMs*.7 || enemyStar>=2);
    const farmTurn=schoolFull && others2.length===1 && others2[0].goal===centerOwn &&
      ownElems>=3 && limit>mm*4;
    const flankGuard=schoolFull && others2.some(p=>p.goal===farmLeft||p.goal===farmRight);
    const farmMissing=flankGuard && others2.length<2;
    const starAnchor=schoolFull&&others2.find(p=>p.goal===centerOwn);
    const elder=others3.find(p=>p.goal===centerOwn);
    const sideSchool=elder&&cap>=2&&others2.length===0&&limit>cfg.eSpawnMs+mm*3.3;
    const dispersed=sideSchool&&friends.some(p=>p.k===E&&p.star===1&&progress(own,p.goal)===4);
    const singleGun=single&&friends.find(p=>p.k===C&&palace(own,p.goal));
    const pound=single&&friends.some(p=>p.k===C&&!p.m&&!p.busy&&p.ammo&&
      api.legal(p.id).some(g=>{
        if(g.kind!=='fire'&&g.kind!=='shoot') return false;
        const v=occ[pos(g.x,g.y)]; return v&&v.s===other&&v.k!==S&&
          v.ready>dist(p.z,v.z)*per[own][C]/cfg.shotSpeed*.76;
      }));
    function flankExposure(p,z,land) {
      let n=0;
      for(const f of foes) {
        if(f.k!==C) continue;
        const line=ray[f.goal][z];
        if(!line) {
          if(Math.abs(X[f.goal]-X[z])<=2 && Math.abs(Y[f.goal]-Y[z])<=3) n+=.15;
          continue;
        }
        let screens=0;
        for(const u of line.path) if(block(u,land,p.id,0,0,0,-1,0)) screens++;
        if(screens<=1 && line.n<=4) n+=screens===1||bonds[other][C]?.95:.7;
        else if(screens<=2) n+=.3;
      }
      return n;
    }
    function flankControl(p,z,land) {
      let risk=0;
      for(const f of foes) {
        if(f.k!==C && f.k!==R) continue;
        if(palDist(other,f.goal)>7 || dist(f.goal,z)>9) continue;
        let top=0;
        for(const a of routes(f,f.goal)) {
          if(a.n>4 || !ray[a.z][z] || dist(a.z,z)>5) continue;
          if(!clear(a.path,land,p.id,0,0,0,-1,0) || block(a.z,land,p.id,0,0,0,-1,0)) continue;
          let screens=0;
          for(const u of ray[a.z][z].path) if(block(u,land,p.id,0,0,0,-1,0)) screens++;
          if(f.k===R && !screens) top=Math.max(top,a.n<=2?.7:.42);
          if(f.k===C && screens<=1) {
            const point=screens===1||bonds[other][C]||palace(other,a.z)?1:.62;
            top=Math.max(top,point*(a.n<=2?.65:.45));
          }
        }
        risk=Math.max(risk,top);
      }
      return risk;
    }
    const wingPressure=starAnchor?[
      flankExposure(starAnchor,farmLeft,0)+flankControl(starAnchor,farmLeft,0),
      flankExposure(starAnchor,farmRight,0)+flankControl(starAnchor,farmRight,0)
    ]:[0,0];

    for (const p of friends) {
      if(p.m || p.ready || p.busy || p.q) continue;
      const k=p.k, at=p.z, now=ownCurrent.get(p.id);
      const slot=k===R&&palace(own,at)&&friends.some(q=>q!==p&&q.k===R&&!q.m&&palace(own,q.z))?0:p.slot;
      if (slot>free && p.k!==E) continue;
      const here=geometry(p,at,0,0);
      const cand=[];
      for (const g of api.legal(p.id)) {
        const z=pos(g.x,g.y), shot=g.kind==='shoot'||g.kind==='fire';
        if (shot && (!p.ammo || free<1)) continue;
        const e=edge(p,at,z);
        if(!e) continue;
        const hit=shot?e.n*per[own][C]/cfg.shotSpeed:transit(p,e);
        const v=occ[z]&&occ[z].s!==own?occ[z]:null;
        if (shot&&!v) continue;
        if (!shot&&lands[z].some(l=>l.p.s===own&&l.p.id!==p.id)) continue;
        if (!shot&&e.path.some(u=>lands[u].some(l=>l.p.s===own&&l.p.id!==p.id))) continue;
        let predict=null, predChance=.84;
        if (!v&&!shot) for (const l of lands[z]) {
          if(l.p.s===own || l.at>=hit-1 || l.at+cd[other][l.p.k]<=hit+25) continue;
          if(l.p.k===H && l.p.q && (X[l.p.z]===X[z]||Y[l.p.z]===Y[z])) continue;
          if((l.p.k===C||l.p.k===R)&&l.p.q && l.at+Math.min(100,cd[other][l.p.k])<hit &&
            fan[l.p.to].some(e=>e.n===1&&X[e.z]-X[l.p.to]===X[l.p.to]-X[l.p.z] &&
              Y[e.z]-Y[l.p.to]===Y[l.p.to]-Y[l.p.z] && !occ[e.z])) continue;
          if(!predict||l.p.v>predict.v) predict=l.p;
        }
        if(!v&&!shot&&!predict) for(const l of uncertain[z]) {
          if(l.at<hit-20&&l.at+cd[other][H]>hit+40&&(!cfg.intercept||k===E||k===H)) {
            predict=l.p;predChance=.35;break;
          }
        }
        let clash=null, touch=z;
        if(!shot&&cfg.intercept&&hit>0) {
          touch=(k===R||k===C||k===H)&&e.path.length?e.path[0]:z;
          if(dist(at,touch)===1) clash=air[other].find(f=>f.to===at&&f.z===touch&&f.end>0) || null;
          if (clash && cfg.policy==='earlier') continue;
          if (clash && cfg.policy==='both' && actualGain(clash)<clockValue(p)*1.2) continue;
        }
        let sure=0, prey=clash||v||predict;
        if(clash) sure=clash.k===K&&foeGuard?.93:.99;
        else if(v) {
          const leave=Math.max(v.ready,v.k===S?foePawn:v.k===R&&palace(other,z)?0:foeWalk);
          const exits=escapes(v)+(v.k===R||v.k===C?1:0);
          sure=hit+2<=leave?1:!exits?.83:hit<leave+gap*.7?.65:v.k===A?.43:shot?.21:.11;
          if(shot && t===0 && v.k===H) sure=hit<mm*2.1?.53:.32;
          if(!shot && cfg.intercept && cfg.policy!=='earlier' && e.n===1 &&
              leave+20<hit && reverseCan(v,z,at)) sure*=.18;
          if(v.k===K&&sure<.9) sure*=.48;
          if(v.k===K&&shot&&v.ready===0&&foeGuard&&hit>mm*.8) sure*=.58;
        } else if(predict) sure=predict.k===K?.94:predChance;
        const risk=futureHazard(p,e,hit,shot,sure>=.8?v:null,sure>=.8?predict:null);
        if (clash && cfg.policy==='both') risk.risk=1;
        // Against an already moving enemy, a later reverse order wins.
        if(clash && cfg.policy==='later') {
          const halt=touch!==z?per[own][k]:hit;
          const clean=loss(p,touch,halt,tick(halt)+cd[own][p.k]+gap,0,0,-1,0,halt,clash.id);
          risk.risk=clean.risk; risk.hard=clean.hard; risk.first=clean.first;
        }
        if(v&&!shot&&cfg.intercept&&cfg.policy!=='earlier'&&e.n===1&&sure<.4&&reverseCan(v,z,at))
          risk.risk=Math.max(risk.risk,.84);
        if(v&&!shot&&k===R&&e.n>1&&cfg.intercept&&cfg.policy!=='earlier'&&sure<.8&&
          reverseCan(v,z,e.path[e.path.length-1])) risk.risk=Math.max(risk.risk,.84);
        const final=clash&&cfg.policy==='later'?touch:z;
        const settle=final!==z?per[own][k]:hit;
        const next=shot?here:geometry(p,final,tick(settle),sure>=.8&&prey?prey.id:0);
        const histp=hist.get(p.id), done=histp?.cells||[];
        const revisits=shot?0:done.reduce((n,w)=>n+(w===z),0);
        let delta=next-here, farm=0;
        const clearing=shot?0:opensLane(p,z);
        if(!shot && !prey && (!launchPhase || p.k===S)) delta+=clearing*(quiet?1.2:.48);
        if(!shot&&k===E) {
          if(p.star===1 && eHome(own,at) && ownElems<cfg.eMax && limit>cfg.eSpawnMs)
            farm += 200+(enemyStar>bestStar?32:0);
          if(p.star===1 && eHome(own,z)) farm-=165;
          if(p.star===1 && z===centerOwn && centerReserved) farm-=760;
          if(p.star===1 && schoolFull && bestStar<3 && eHome(own,at) && z!==centerOwn && !prey &&
            (!centerOccupant || centerOccupant.k===E&&centerOccupant.star===2) && others2.length<2)
            farm-=215;
          if(p.star===2 && at===centerOwn && (z===farmLeft||z===farmRight) && schoolFull && limit>hit*1.4) {
            const mate=others2.find(q=>q.id!==p.id);
            if(!mate || mate.goal!==z) {
              const posRisk=loss(p,z,hit,tick(hit)+cd[own][E]+mm*2.2).risk;
              farm+=mate?675:farmTurn?710:440;
              farm-=posRisk*(mate?720:840);
              farm-=flankExposure(p,z,tick(hit))*(mate?420:900);
              if(!mate || mate.goal===centerOwn) {
                const controlled=flankControl(p,z,tick(hit));
                farm-=controlled*(mate?650:835);
              }
            }
          }
          if(p.star>=2 && at!==centerOwn && z===centerOwn && schoolFull && others2.length>=2) farm-=330;
          if(p.star>=2 && at===centerOwn && !schoolFull && !prey) farm-=245;
          if(sideSchool && p.star===1 && !prey && !dispersed) {
            const outer=X[at]<=4?0:8, wing=pos(outer,home[own]+2*forward[own]);
            const field=pos(outer===0?2:6,home[own]+4*forward[own]);
            const shellRisk=loss(p,field,hit,tick(hit)+cd[own][E]+mm*.5).risk;
            if(z===wing && eHome(own,at) && !occ[field]) farm+=135*(1-shellRisk);
            if(at===wing && z===field && risk.risk<.3) farm+=235*(1-shellRisk);
          }
        }
        if(!shot && centerReserved && z===centerOwn && k!==E && !prey)
          delta-=k===K?250:320;
        if(!shot && centerReserved && at===centerOwn && k!==E) delta+=160;
        const urgent=now.first<(remainingEscape(p.slot)+gap) ||
          (now.attacker===null&&now.first<Math.max(mm*3,2*gap));
        const emergency=now.first<Math.max(p.ready,p.slot===.5?myPawn:myWalk)+gap*1.5;
        const escape=shot?0:(urgent?1.07:now.hard&&now.first<never?1:emergency?.94:
          now.first<mm*.48+gap?.54:now.first<mm*.9?.22:0);
        const pieceCost=clockValue(p);
        const aggress=p.k===S?.8:p.k===E&&p.star===1?.73:1.09;
        let score=delta*.83+farm - revisits*(quiet?23:31) - Math.min(80,hit/mm*12) - 8;
        if(shot) score=-26;
        if(prey) score+=actualGain(prey)*sure*(diff<0?1.08:1);
        if(prey&&prey.k===K&&sure>=.9&&!foeGuard) score+=30000;
        score+=pieceCost*(escape*(k===K?1.15:.98)-risk.risk*aggress);
        if(p.k===K&&!shot) score-=endangered?0:230;
        if(p.k===A&&!shot) {
          score-=myGuard===1?180:94;
          if(endangered&&myGuard<=1) score-=1200;
          if(myGuard===1 && (ourZone||fortify) && !urgent) score-=730;
        }
        if(k===R&&e.n>=2&&!shot) score-=e.n*7;
        if(p.k===C&&!shot&&!p.ammo&&pad(own,at)) score-=42;
        if(k===C&&!shot&&palace(own,z)&&!bonds[own][C]&&z!==centerOwn) score+=142;
        if(k===C&&!shot&&!prey&&e.n>3) score-=16*e.n;
        if(starAnchor && !shot && (k===C||k===R) && (wingPressure[0]>.55||wingPressure[1]>.55)) {
          const poke=u=> {
            let v=0;
            for(const w of wingPressure[0]>=wingPressure[1]?[farmRight,farmLeft]:[farmLeft,farmRight]) {
              if(X[u]===X[w] && Math.abs(Y[u]-Y[w])<=3) v+=k===C?104:69;
              if(progress(own,u)===2&&(X[u]===X[w]+2||X[u]===X[w]-2)&&k===C) v+=29;
            }
            return v;
          };
          score+=poke(z)-poke(at);
        }
        if(farmMissing&&!shot&&slot>0&&k!==E && !prey&&!emergency) score-=55;
        if(farmTurn&&!shot&&slot>0&&k!==E && !prey&&!emergency) score-=30;
        if (!shot && k===E && p.star>=2 && z===centerFoe && !prey) score-=130;
        if(single&&!shot&&!prey&&!urgent&&!emergency) {
          if(k===E&&p.star===1&&eHome(own,at)&&ownElems<cfg.eMax&&hit+cfg.eSpawnMs<limit) {
            score+=110+Math.max(0,48-hit/mm*18);
            if(z===centerOwn) score+=20;
          }
          if(k===C&&!singleGun&&z!==centerOwn&&palace(own,z)) score+=345;
          if(k===C&&singleGun?.id===p.id&&!palace(own,z)) score-=190;
          if(k===S) score-=pound?100:45;
          if(k===R||k===H) score-=Math.max(0,hit/mm-.75)*51;
        }
        if(!shot && (k===K||k===R||k===C) && !findFollow(p,z,tick(hit)+cd[own][k])) score-=k===K?180:55;
        if(p.k===S && !shot && !prey) {
          const wall=(X[z]===3||X[z]===5)&&progress(own,z)===2;
          if(wall) score-=67;
          if(!p.turned && progress(own,z)>progress(own,at)) score+=12+(progress(own,at)<5?10:0);
        }
        if(!shot && now.risk>0 && k!==S && risk.risk<now.risk && emergency) score+=55;
        if (shot && prey && prey.k===S && !sure) score-=25;
        if (shot && prey && prey.k!==K && sure<.9 && now.first<=hit+cd[own][C]) score-=60;
        if(shot&&v) {
          const end=tick(hit)+cd[own][C]+gap;
          if(v.k!==K && v.k!==C && risk.first<end && risk.risk>.6 && !urgent) score-=190;
          if(v.k===K&&foeGuard&&hit>mm*2&&v.ready+gap<hit) score-=35;
          if(v.k===C && sure>=.8 && risk.risk<.5) score+=140;
        }
        if (p.k===K && !shot && endangered && (risk.risk<.55 || myGuard)) score+=1750;
        if (prey && sure>=.8 && now.attacker?.id===prey.id && hit+1<now.first && shot)
          score+=pieceCost*.78;
        if(!shot && urgent && risk.risk<.45 && k!==S) score+=k===K?14000:k===A&&myGuard===1?2000:1000;
        if(!shot && p.k===E && p.star===3 && !urgent && !emergency &&
          (!prey || sure<.96 || prey.v<850)) score-=1250;
        if(!shot && p.k===E && p.star===2 && (z===farmLeft||z===farmRight)) {
          const cost=twoMovePressure(p,z,tick(hit),v?.id||0);
          const ago=t-fallenWing[z];
          const flankR=foes.some(f=>f.k===R&&X[f.goal]===X[z]&&dist(f.goal,z)<=4&&
            ray[f.goal][z]&&clear(ray[f.goal][z].path,tick(hit),p.id,0,0,0,-1,0));
          score-=Math.max(0,Math.min(870,870-ago/430))+Math.max(0,cost-.62)*210;
          if(flankR && !prey) score-=690;
        }
        if(endangered && kingNow.risk>=.5 && p.k!==K) {
          const isBlock=kingNow.attacker && !shot && ray[kingNow.attacker.goal][kOwn.goal]?.path.includes(z);
          const killed=prey&&sure>=.83?prey.id:0;
          if(isBlock || killed===kingNow.attacker?.id || (k===A&&!shot&&myGuard===0&&hit<kingNow.first)) {
            const rescued=loss(kOwn,kOwn.goal,kOwn.m?kOwn.at:0,kingRest+gap,killed,
              shot?0:p.id,shot?-1:z,hit,hit);
            if(rescued.risk<kingNow.risk-.25 && (myGuard<=1||diff>650)) {
              score+=(myGuard?1650:12700)*(kingNow.risk-rescued.risk);
            }
          }
        }
        if(p.k===K&&!shot) {
          if(kingAfter[at]<-0.5) kingAfter[at]=kingPosition(p,at,0,0);
          const kp=kingPosition(p,z,hit,sure>=.85&&v?v.id:0);
          score+=kp-kingAfter[at];
          if(!myGuard) {
            if(risk.risk>=.57 && risk.first<tick(hit)+cd[own][K]+gap) score-=22000;
            if(!urgent&&!emergency&&kingNow.first>mm*.59&&kp<kingAfter[at]+125) score-=900;
          }
        }
        if(quiet&&!shot&&!prey&&!emergency&&revisits===0 && risk.risk<.15) {
          const gain=delta+farm;
          if(gain>0) score+=Math.min(42,Math.max(8,gain*.7));
        }
        if(initiative&&!shot&&!prey&&!emergency&&revisits===0&&risk.risk<.27) {
          if(p.k===S && !p.turned && progress(own,z)>progress(own,at)) score+=single?24:58;
          if((p.k===H||p.k===C||p.k===R) && clearing>=15) score+=Math.min(45,clearing);
          if(p.k===E&&p.star===1&&!schoolFull&&!eHome(own,z)&&eHome(own,at)) score+=35;
        }
        if(launchPhase&&!shot&&k===H&&progress(own,at)===0&&
          (X[at]===1||X[at]===7)) {
          if(palace(own,z)&&progress(own,z)===1) score+=165;
          if(!bonds[own][C] && progress(own,z)===2 && (X[z]===2||X[z]===6) &&
            friends.some(c=>c.k===C&&!c.m&&pad(own,c.z)&&Math.abs(X[c.z]-X[z])===1)) score-=100;
        }
        if(!shot&&k!==S&&risk.risk>=.83&&!urgent&&!emergency&&
          (!prey||sure<.85||actualGain(prey)<pieceCost*1.35)) score-=pieceCost*.65;
        if (p.k!==S && !shot && !prey && hit>limit+gap && !emergency) score-=160;
        const a={p,z,e,shot,hit,risk,prey,sure,slot:shot?0:slot,score,delta,farm,emergency,final,settle};
        acts.push(a); cand.push(a);
        if(quiet&&!shot&&risk.risk<=.12&&!emergency&&hit<limit&&
          (k!==K&&k!==A || !ourZone&&myGuard>=2) &&
          ((delta>7 && revisits===0) || (farm>50&&revisits===0) ||
            (clearing>=12&&revisits===0) || (k===S&&!p.turned&&progress(own,z)>progress(own,at))))
          safe.push(a);
      }
      legal.set(p.id,cand);
    }

    // A merge is one action of weight two. Validate both launches together.
    if (free>=2 && ownElems>=2) {
      const mice=friends.filter(p=>p.k===E&&!p.m&&p.star<3&&legal.has(p.id));
      for(let i=0;i<mice.length;i++) for(let j=i+1;j<mice.length;j++) {
        const p=mice[i], q=mice[j];
        if(p.star!==q.star) continue;
        for(const a of legal.get(p.id)) {
          if(occ[a.z] || lands[a.z].length || a.prey) continue;
          const b=legal.get(q.id).find(v=>v.z===a.z&&!v.prey);
          if(!b || Math.abs(a.hit-b.hit)>590) continue;
          let hit=a.hit;
          if(palace(own,p.z)) {
            const still=friends.reduce((best,r)=>!r.m&&r.k===E&&r.id!==p.id&&palace(own,r.z)?Math.max(best,r.star):best,0);
            const second=(q.star+1)*mm*[cfg.types.E.spd,.70,.58,.42][still];
            if(Math.abs(hit-second)>580) continue;
            hit=Math.min(hit,second);
          } else hit=Math.min(hit,b.hit);
          const risk=loss(p,a.z,hit,tick(hit)+2*cd[own][E]+gap,0,q.id);
          if(risk.risk>.35 && p.star===2 || risk.hard) continue;
          if(p.star===1 && a.z===centerOwn && farmMissing) {
            const parked=others2[0], at=parked.m?parked.at:0;
            if(flankExposure(parked,parked.goal,at)>.65 &&
              loss(parked,parked.goal,at,tick(hit)+2*cd[own][E]+mm*3).risk>.22) continue;
          }
          const homeGain=(eHome(own,p.z)?1:0)+(eHome(own,q.z)?1:0);
          const raw=p.star===2?1500:650+homeGain*100;
          const penalty=(p.star===2?1380:520)*risk.risk+hit/mm*15;
          const score=raw-penalty+(a.z===centerOwn?190:0)-(hit>limit?500:0);
          acts.push({...a,slot:2,score,mate:b,risk,prey:null,settle:hit});
        }
      }
    }
    if (!acts.length) return [];
    acts.sort((a,b)=>b.score-a.score || a.hit-b.hit || a.p.id-b.p.id || a.z-b.z);
    const out=[], gunOrders=[], chosen=[], moved=new Set(), claimed=new Set(), victims=new Set();
    let remaining=free;

    function remainingEscape(w) {
      return w===.5?myPawn:myWalk;
    }

    function interacts(a,b) {
      if (a.p.id===b.p.id || a.mate?.p.id===b.p.id || b.mate?.p.id===a.p.id) return true;
      if (!a.shot&&!b.shot && a.p.k===R&&b.p.k===R && palace(own,a.p.z)&&palace(own,b.p.z) &&
        (a.slot===0||b.slot===0)) return true;
      if (a.z===b.z && !(a.shot&&b.shot)) return true;
      if (!a.shot&&!b.shot && (a.e.path.includes(b.z)||b.e.path.includes(a.z))) return true;
      if(a.shot && !b.shot && a.e.path.includes(b.p.z)) return true;
      if(!a.shot && b.shot && b.e.path.includes(a.p.z)) return true;
      return false;
    }
    function collateral(a) {
      if(a.shot && !a.prey) return 0;
      const end=tick(a.settle);
      let harm=0;
      const changed={depart:new Set(),arrive:new Map()};
      for(const b of chosen.concat(a)) {
        if(b.shot) continue;
        changed.depart.add(b.p.id);
        if(b.mate) changed.depart.add(b.mate.p.id);
        changed.arrive.set(b.final,{p:b.p,hit:b.settle});
      }
      const flights=release[own].slice();
      for(const b of chosen) if(b.slot) flights.push({at:tick(b.settle),w:b.slot});
      if(a.slot) flights.push({at:end,w:a.slot});
      flights.sort((x,y)=>x.at-y.at);
      batch=changed;
      for (const p of friends) {
        const old=waiting.get(p.id);
        if(!old || p.id===a.p.id || p.id===a.mate?.p.id || moved.has(p.id)) continue;
        let room=remaining-a.slot, freedom=0;
        if(room<p.slot) {
          flights.sort((x,y)=>x.at-y.at);
          for(const {at,w} of flights) {room+=w; if(room>=p.slot) {freedom=at;break;}}
        }
        let at=Math.max(p.ready,freedom)+gap;
        if (p.k===K && ourZone) at=Math.max(at,mm*.55);
        const killed=a.sure>=.8&&a.prey&&a.prey.k!==K?a.prey.id:0;
        const implicit=loss(p,p.goal,p.m?p.at:0,at,killed,a.shot?0:a.p.id,a.shot?-1:a.final,a.settle,a.settle);
        let actual=Math.max(0,implicit.risk-old.risk*.75);
        if (freedom>0 && old.first<freedom+gap && old.first>Math.max(p.ready,remainingEscape(p.slot)) &&
          (p.k===K||p.k===C||p.k===R||p.k===H||p.k===E)) actual=Math.max(actual,old.attacker===null?1:.7);
        if(p.k===K && implicit.first<at && old.first>=at && !myGuard) actual=1.2;
        if(!a.shot && p.k===E && p.star>=2 && !p.ready && p.z!==centerOwn && centerReserved &&
          a.z===centerOwn && p.goal!==a.z && flankGuard && implicit.first<mm*2)
          actual=Math.max(.9,actual);
        harm+=clockValue(p)*actual*(p.k===K?1:.88);
      }
      for(const b of chosen) {
        if(b.shot || b.p.k===S) continue;
        const removed=b.prey&&b.sure>=.8?b.prey.id:0;
        const update=loss(b.p,b.final,b.settle,tick(b.settle)+cd[own][b.p.k]*(b.mate?2:1)+gap,removed);
        if(update.risk>b.risk.risk+.18) harm+=clockValue(b.p)*(update.risk-b.risk.risk);
      }
      batch=null;
      return harm;
    }
    function commit(a) {
      moved.add(a.p.id);
      if(!a.shot) {
        claimed.add(a.z);
        for(const z of a.e.path) claimed.add(z);
        if(a.mate) for(const z of a.mate.e.path) claimed.add(z);
      }
      if(a.prey && a.sure>=.8) victims.add(a.prey.id);
      if(a.prey&&a.sure>=.75 || a.mate || !a.shot&&(a.delta>30||a.farm>100||
        a.p.k===S&&!a.p.turned&&progress(own,a.z)>progress(own,a.p.z))) lastAdvance=t;
      chosen.push(a); remaining-=a.slot;
      for (const b of a.mate?[a,a.mate]:[a]) {
        const p=b.p,z=b.z;
        (b.shot?gunOrders:out).push({id:p.id,x:X[z],y:Y[z],append:false});
        if(b.shot) lastFire[z]=t;
        else {
          const old=hist.get(p.id)?.cells||[];
          hist.set(p.id,{cells:old.concat(p.z).slice(-9)});
          plans.set(p.id,{z:b.final,start:t,end:t+tick(b.settle),free:b.slot===0});
        }
      }
    }
    function possible(a) {
      if(moved.has(a.p.id)||a.mate&&moved.has(a.mate.p.id)||a.slot>remaining||
        a.shot&&free<1||a.prey&&victims.has(a.prey.id)) return false;
      if(!a.shot && (claimed.has(a.z)||a.e.path.some(z=>claimed.has(z)))) return false;
      if(chosen.some(b=>interacts(a,b)||b.mate&&interacts(a,b.mate)||a.mate&&interacts(a.mate,b))) return false;
      if(!a.shot&&farmMissing&&a.slot&&remaining-a.slot<2&&a.p.k!==E&&!a.emergency&&!a.prey) {
        const pair=friends.filter(p=>p.k===E&&p.star===1&&eHome(own,p.goal));
        if(pair.length>=2 && pair.every(p=>p.ready<mm*.65)) return false;
      }
      if(!a.shot&&a.p.k===S && pound && !a.prey && a.score<115 && !quiet) return false;
      if(!a.shot&&a.p.k!==K&&!kOwn.m&&endangered&&!moved.has(kOwn.id)&&remaining-a.slot<1&&
          !myGuard) {
        const decisive=a.prey&&a.sure>=.9&&
          (a.prey.k===K&&!foeGuard||a.prey.id===kingNow.attacker?.id&&a.hit<kingNow.first);
        const shield=kingNow.attacker&&a.hit<kingNow.first&&ray[kingNow.attacker.goal][kOwn.z]?.path.includes(a.z);
        if(!decisive&&!shield&&a.hit+gap>kingNow.first) return false;
      }
      return true;
    }
    // Preserve room for a newly exposed piece; compare collateral on the best few actions.
    for(let n=0;n<6;n++) {
      let best=null, bs=-never, looked=0;
      for(const a of acts) {
        if(a.score<=Math.max(bs,quiet?10:22)) break;
        if(!possible(a)) continue;
        const s=a.score-collateral(a);
        if(s>bs) {bs=s;best=a;}
        if(++looked>=10) break;
      }
      if(!best || bs<=(quiet?10:22)) break;
      commit(best);
      if(out.length+gunOrders.length>=8) break;
    }
    if(!out.length && !gunOrders.length && quiet) {
      safe.sort((a,b)=>b.score-a.score);
      for(const a of safe) if(possible(a)&&collateral(a)<35) {commit(a);break;}
    }
    return gunOrders.concat(out);
  }};
};
