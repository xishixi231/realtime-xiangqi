const fs = require('node:fs')
const path = require('node:path')
const file = path.join(__dirname,'season.json')
const defaults = { split:true, minutes:60, secondMinutes:30, games:12, finalGames:24 }
function validate(input) {
  if(typeof input?.split!=='boolean') throw Error('请选择赛制')
  const plan={split:input.split}
  for(const key of ['minutes','secondMinutes','games','finalGames']){
    const v=input[key]
    const games=key.toLowerCase().includes('games')
    if(!Number.isSafeInteger(v)||v<1||v>(games?1000:1440)||(games&&v%2))throw Error(games?'每对局数须为 2 至 1000 的偶数':'时长须为 1 至 1440 的整数分钟')
    plan[key]=v
  }
  return plan
}
function config(){
  return fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{number:1}
}
let legacy
module.exports={
  defaults,validate,
  get number(){
    const n=config().number
    if(!Number.isSafeInteger(n)||n<1)throw Error('赛季编号无效')
    return n
  },
  get label(){return '赛季'+this.number},
  get plan(){
    const {plan}=config()
    if(plan)return validate(plan)
    const dir=path.resolve(__dirname,'../归档/赛季归档',this.label,'上半场')
    if(!fs.existsSync(dir))return defaults
    if(legacy?.dir!==dir){
      const id=fs.readdirSync(dir).find(n=>n.endsWith('-tourney'))
      if(!id)throw Error('找不到中场赛果')
      const result=JSON.parse(fs.readFileSync(path.join(dir,id,'result.json')))
      legacy={dir,plan:{...defaults,games:result.seeds.length*2}}
    }
    return legacy.plan
  },
  get firstGames(){return this.plan.games},
  second(session){return session?.phase ? session.phase==='second' : session?.minutes===30},
  describe(src){
    const p=this.plan
    const time=p.split?'上半场 '+p.minutes+' 分钟，下半场 '+p.secondMinutes+' 分钟':'单场限时 '+p.minutes+' 分钟'
    const text=time+'。'+(p.split?'上半场循环赛每对 '+p.games+' 局，中场停表，榜单、个人交手明细和回放写入 results/S'+this.number+'中场/。下半场从上半场封存版本继续修改，换用另一组种子，每对 '+p.finalGames+' 局，按下半场总积分排名。':'收卷后进行一次循环赛，每对 '+p.games+' 局，按总积分排名。')+'吃将胜 +3、子力胜 +1、和棋 0、负 −1。赛季结束前不公开对手源码。'
    return src.replace(/上半场 60 分钟，下半场 30 分钟。上半场收卷后[^\n]*?负 −1 计分。/g,text)
      .replaceAll('上半场 60 分钟，下半场 30 分钟',time)
      .replaceAll('已用 23.4 / 60 分钟，剩 36.6','显示当前阶段已用和剩余')
      .replace(/每轮 8–12 分钟，60 分钟够走 5 轮以上。.*$/gm,'按本场时限安排自测，预留交卷时间。')
      .replaceAll('采用两段赛程',p.split?'采用两段赛程':'采用单阶段赛制')
      .replaceAll('下半场联赛总积分',p.split?'下半场联赛总积分':'联赛总积分')
      .replaceAll('下半场正式循环赛',p.split?'下半场正式循环赛':'正式循环赛')
      .replaceAll('两轮正式赛计分为','正式赛计分为').replaceAll('下半场总积分决定赛季排名',p.split?'下半场总积分决定赛季排名':'循环赛总积分决定赛季排名')
  }
}
