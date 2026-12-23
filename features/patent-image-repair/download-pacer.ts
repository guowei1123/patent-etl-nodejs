export type DownloadStats = {
  intervalSeconds:number
  cooldownUntil:number
  limited:number
  downloaded:number
  cached:number
  waiting:number
  extracting:number
  updating:number
  retryNumber?:string
}

export type Cooldown = { until:number; strikes:number; intervalSeconds:number; startedAt?:number }

function cooldownSeconds(retryAfter?:number|null) {
  return Math.max(60,Number.isFinite(retryAfter)?retryAfter!:0)
}

const recoverySteps=[20,15,10,5,3,2,1]

function nextInterval(seconds:number) {
  if(seconds>20) return Math.max(20,seconds-5)
  // Historical cooldowns and custom intervals can fall between two steps.
  return recoverySteps.find(step=>step<seconds) ?? seconds
}

export function wasRateLimited(record?:{status:string;error?:string;error_code?:string}) {
  return record?.status==='rate_limited' || record?.error_code==='rate_limited' ||
    record?.error==='Google Patents 返回请求过于频繁，请稍后重试'
}

/** One scheduler owns the network slot. No timers are held by extraction or storage workers. */
export class DownloadPacer {
  private lastStart?:number
  private strikes=0
  private successes=0
  readonly stats:DownloadStats

  constructor(private readonly initial:number) {
    this.stats={intervalSeconds:initial,cooldownUntil:0,limited:0,downloaded:0,cached:0,waiting:0,extracting:0,updating:0}
  }

  restore(saved:Cooldown,retryAfter?:number|null) {
    this.strikes=saved.strikes
    // Old reports stored the deadline but not the time of the 429.
    const legacySeconds=[300,600,1200,1800][saved.strikes-1]
    const until=saved.startedAt===undefined && legacySeconds
      ? saved.until-Math.max(0,legacySeconds-cooldownSeconds(retryAfter))*1000
      : saved.until
    this.stats.cooldownUntil=until>Date.now()?until:0
    this.stats.intervalSeconds=Math.max(this.initial,saved.intervalSeconds)
  }

  limit(number:string, retryAfter?:number|null):Cooldown {
    this.successes=0
    this.strikes=Math.min(this.strikes+1,4)
    const startedAt=Date.now()
    const seconds=cooldownSeconds(retryAfter)
    this.stats.limited++
    this.stats.retryNumber=number
    this.stats.cooldownUntil=startedAt+seconds*1000
    this.stats.intervalSeconds=Math.min(Math.max(60,this.initial),this.stats.intervalSeconds+5)
    return {startedAt,until:this.stats.cooldownUntil,strikes:this.strikes,intervalSeconds:this.stats.intervalSeconds}
  }

  finish(success:boolean) {
    this.stats.retryNumber=undefined
    this.stats.cooldownUntil=0
    if(!success) {this.successes=0;return}
    this.strikes=0
    this.stats.downloaded++
    if(++this.successes>=10) {
      this.stats.intervalSeconds=nextInterval(this.stats.intervalSeconds)
      this.successes=0
    }
  }

  async wait(stopped:()=>boolean) {
    while(!stopped()) {
      const start=this.lastStart===undefined?0:this.lastStart+this.stats.intervalSeconds*1000
      const remaining=Math.max(start,this.stats.cooldownUntil)-Date.now()
      if(remaining<=0) {
        this.lastStart=Date.now()
        this.stats.cooldownUntil=0
        return true
      }
      await new Promise(resolve=>setTimeout(resolve,Math.min(remaining,500)))
    }
    return false
  }
}
