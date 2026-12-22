const batchSize=1000
const intervalMs=15*60*1000

/** Call after the action is durable. Each writer owns a snapshot, never the live map. */
export function excelBatcher<T extends {id:string}>(pending:Map<string,T>,write:(items:T[])=>Promise<void>,onError:(error:unknown)=>void,onSuccess:()=>void) {
  let active:Promise<void>|undefined
  let timer:ReturnType<typeof setTimeout>|undefined
  let blocked=false,closing=false,started=false

  function schedule() {
    started=true
    if(closing || !pending.size) return
    if(!blocked && pending.size>=batchSize && !active) {
      void flush()
    } else if(!timer) {
      timer=setTimeout(()=>{
        timer=undefined
        if(!active) void flush()
        else schedule()
      },intervalMs)
    }
  }

  function flush() {
    if(active || !pending.size) return active
    clearTimeout(timer)
    timer=undefined
    const items=[...pending.values()]
    active=write(items).then(()=>{
      for(const item of items) pending.delete(item.id)
      blocked=false
      onSuccess()
    }).catch(error=>{
      blocked=true
      onError(error)
    }).finally(()=>{
      active=undefined
      if(started) schedule()
    })
    return active
  }

  return {
    schedule,
    flush,
    async finish() {
      closing=true
      clearTimeout(timer)
      await active
      await flush()
    },
  }
}
