import { describe, expect, it, vi } from 'vitest'
import { excelBatcher } from './excel-batcher'

function actions(n:number) {
  return new Map(Array.from({length:n},(_,i)=>[String(i),{id:String(i)}] as const))
}

describe('后台同步 Excel',()=>{
  it('累计 1000 项时启动，写入期间的新状态保留到下一次同步',async()=>{
    const pending=actions(999)
    let release!:()=>void
    const writing=new Promise<void>(resolve=>{release=resolve})
    const write=vi.fn(async(items:{id:string}[])=>{if(items.length>1) await writing})
    const batch=excelBatcher(pending,write,vi.fn(),vi.fn())
    batch.schedule()
    expect(write).not.toHaveBeenCalled()
    pending.set('999',{id:'999'})
    batch.schedule()
    pending.set('next',{id:'next'})
    batch.schedule()
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0]).toHaveLength(1000)
    const finish=batch.finish()
    release()
    await finish
    expect(write).toHaveBeenLastCalledWith([{id:'next'}])
    expect(pending.size).toBe(0)
  })

  it('即使限流等待时没有新记录，15 分钟后也会同步，失败保留并重试',async()=>{
    vi.useFakeTimers()
    try {
      const pending=actions(1)
      const write=vi.fn(async()=>{}).mockRejectedValueOnce(new Error('Excel 被占用'))
      const error=vi.fn()
      const batch=excelBatcher(pending,write,error,vi.fn())
      batch.schedule()
      await vi.advanceTimersByTimeAsync(899999)
      expect(write).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(error).toHaveBeenCalledTimes(1)
      expect(pending.size).toBe(1)
      await vi.advanceTimersByTimeAsync(900000)
      expect(write).toHaveBeenCalledTimes(2)
      expect(pending.size).toBe(0)
      await batch.finish()
      expect(vi.getTimerCount()).toBe(0)
    } finally {vi.useRealTimers()}
  })
})
