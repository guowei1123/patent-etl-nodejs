export type StorageProgress={limit:number;retries:number;pauses:number;resumeAt:number}

export function temporaryStorageError(message:string) {
  if(message.includes('数据库提交结果不确定')) return false
  return /(?:HTTP(?: status)?[: ]+|StatusCode[: ]+)(?:502|503|504)\b|(?:对象存储|MinIO|OSS).*?(?:超时|连接失败)|\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|EPIPE|SlowDown|ServiceUnavailable)\b/i.test(message)
}

export class StorageStopped extends Error {}

/** All storage stages share one concurrency budget. Never hold a DB transaction while waiting. */
export class StorageGate {
  readonly stats:StorageProgress
  private active=0
  private failures=0
  private successes=0
  private recovery?:Promise<void>
  private queue:Array<()=>void>=[]
  private stopped:()=>boolean
  private log:(message:string)=>void
  private maximum:number

  constructor(maximum:number,stopped:()=>boolean,log:(message:string)=>void) {
    this.maximum=maximum
    this.stopped=stopped
    this.log=log
    this.stats={limit:maximum,retries:0,pauses:0,resumeAt:0}
  }

  private dispatch() {
    while(this.queue.length && !this.recovery && this.active<this.stats.limit) {
      this.active++
      this.queue.shift()!()
    }
  }

  private async delay(ms:number) {
    const until=Date.now()+ms
    while(!this.stopped() && Date.now()<until)
      await new Promise(resolve=>setTimeout(resolve,Math.min(500,until-Date.now())))
  }

  private async recover(probe:()=>Promise<unknown>) {
    this.stats.pauses++
    this.stats.limit=1
    let seconds=30
    while(!this.stopped()) {
      this.stats.resumeAt=Date.now()+seconds*1000
      this.log(`对象存储持续异常，暂停新存储请求，${seconds} 秒后自动检测`)
      await this.delay(seconds*1000)
      if(this.stopped()) break
      try {
        await probe()
        this.log('对象存储已响应，从 1 个并发恢复处理')
        break
      } catch(error) {
        if(!temporaryStorageError(String(error))) break // e.g. a key-specific error, handled by its own job
        seconds=Math.min(300,seconds*2)
      }
    }
    this.stats.resumeAt=0
    this.failures=0
    this.successes=0
  }

  async run<T>(work:()=>Promise<T>,probe:()=>Promise<unknown>):Promise<T> {
    let attempts=0
    while(!this.stopped()) {
      await new Promise<void>(resolve=>{this.queue.push(resolve);this.dispatch()})
      try {
        if(this.stopped()) throw new StorageStopped()
        const result=await work()
        if(!this.recovery) {
          this.failures=0
          if(++this.successes>=20 && this.stats.limit<this.maximum) {
            this.stats.limit++
            this.successes=0
          }
        }
        return result
      } catch(error) {
        if(!temporaryStorageError(String(error))) throw error
        this.successes=0
        if(!this.recovery && ++this.failures>=3) {
          this.recovery=this.recover(probe).finally(()=>{this.recovery=undefined;this.dispatch()})
        }
        // An isolated persistently failing key must not block a healthy store.
        if(++attempts>=4) {
          if(this.recovery) await this.recovery
          if(this.stopped()) throw new StorageStopped()
          throw error
        }
        this.stats.retries++
        this.log(`存储请求暂时失败，等待重试（第 ${attempts} 次）`)
      } finally {
        this.active--
        this.dispatch()
      }
      if(this.recovery) await this.recovery
      else await this.delay(1000*attempts)
    }
    throw new StorageStopped()
  }
}
