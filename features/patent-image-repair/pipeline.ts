/** Limit in-flight patents while starting each update as soon as its extraction is ready. */
export async function runPipeline<T>(source:AsyncIterable<T>, concurrency:number, stopped:()=>boolean, work:(item:T)=>Promise<void>, onFailure?:()=>void) {
  const active=new Set<Promise<void>>()
  let failure:unknown
  const fail=(error:unknown)=>{ failure??=error;onFailure?.() }
  try {
    for await(const item of source) {
      if(stopped() || failure) break
      while(active.size>=concurrency) await Promise.race(active)
      if(stopped() || failure) break
      const job:Promise<void>=work(item).catch(fail).finally(()=>{active.delete(job)})
      active.add(job)
    }
  } catch(error) {fail(error)}
  await Promise.all(active)
  if(failure) throw failure
}

export function serialQueue() {
  let tail:Promise<unknown>=Promise.resolve()
  return function run<T>(work:()=>Promise<T>):Promise<T> {
    const result=tail.then(work,work)
    tail=result.catch(()=>{})
    return result
  }
}

/** Run at most `limit` operations at once, including when one fails. */
export function boundedQueue(limit:number) {
  let active=0
  const waiting:Array<()=>void>=[]
  return async function run<T>(work:()=>Promise<T>):Promise<T> {
    if(active>=limit) await new Promise<void>(resolve=>waiting.push(resolve))
    else active++
    try {return await work()}
    finally {
      const next=waiting.shift()
      if(next) next()
      else active--
    }
  }
}
