import { describe, expect, it, vi } from 'vitest'
import { DownloadPacer, wasRateLimited } from './download-pacer'

describe('Google 下载调度',()=>{
  it('每连续成功 10 件降一档，降至 1 秒后保持，限流仍增加 5 秒',()=>{
    const pacer=new DownloadPacer(20)
    for(const next of [15,10,5,3,2,1,1]) {
      const previous=pacer.stats.intervalSeconds
      for(let i=0;i<9;i++) pacer.finish(true)
      expect(pacer.stats.intervalSeconds).toBe(previous)
      pacer.finish(true)
      expect(pacer.stats.intervalSeconds).toBe(next)
    }
    expect(pacer.limit('CN1234567B').intervalSeconds).toBe(6)
    for(let i=0;i<10;i++) pacer.finish(true)
    expect(pacer.stats.intervalSeconds).toBe(5)
  })

  it.each([[30,25],[23,20],[18,15],[16.2,15],[8,5],[2.5,2]])('从历史间隔 %s 秒恢复至 %s 秒', (current,next)=>{
    const pacer=new DownloadPacer(1)
    pacer.restore({until:0,strikes:1,intervalSeconds:current})
    for(let i=0;i<10;i++) pacer.finish(true)
    expect(pacer.stats.intervalSeconds).toBe(next)
  })

  it('限流每次增加 5 秒，恢复历史间隔后仍按当前间隔增加，最多 60 秒',()=>{
    const pacer=new DownloadPacer(5)
    expect(pacer.limit('CN1234567B').intervalSeconds).toBe(10)
    const saved=pacer.limit('CN1234567B')
    expect(saved.intervalSeconds).toBe(15)
    const resumed=new DownloadPacer(5)
    resumed.restore(saved)
    expect(resumed.limit('CN1234567B').intervalSeconds).toBe(20)
    for(let i=0;i<10;i++) resumed.finish(true)
    expect(resumed.stats.intervalSeconds).toBe(15)
    expect(resumed.limit('CN1234567B').intervalSeconds).toBe(20)
    for(let i=0;i<10;i++) resumed.limit('CN1234567B')
    expect(resumed.stats.intervalSeconds).toBe(60)
  })

  it('普通失败和限流都中断连续成功计数，只有实际限流才增加间隔',()=>{
    const pacer=new DownloadPacer(5)
    for(let i=0;i<9;i++) pacer.finish(true)
    pacer.finish(false)
    for(let i=0;i<9;i++) pacer.finish(true)
    expect(pacer.stats.intervalSeconds).toBe(5)
    pacer.limit('CN1234567B')
    for(let i=0;i<9;i++) pacer.finish(true)
    expect(pacer.stats.intervalSeconds).toBe(10)
    pacer.finish(true)
    expect(pacer.stats.intervalSeconds).toBe(5)
  })

  it('连续 429 均在一分钟后重试，尊重更长的 Retry-After',async()=>{
    vi.useFakeTimers()
    try {
      const pacer=new DownloadPacer(5)
      for(let i=0;i<5;i++) {
        const {until}=pacer.limit('CN1234567B')
        expect(until-Date.now()).toBe(60000)
        const wait=pacer.wait(()=>false)
        await vi.advanceTimersByTimeAsync(60000)
        expect(await wait).toBe(true)
      }
      pacer.finish(true)
      expect(pacer.limit('CN1234567B',3600).until-Date.now()).toBe(3600000)
      pacer.finish(true)
      expect(pacer.limit('CN1234567B',10).until-Date.now()).toBe(60000)
    } finally {vi.useRealTimers()}
  })

  it('重启后把旧版 30 分钟等待换算为 1 分钟，保留服务器指定的等待期限',()=>{
    const pacer=new DownloadPacer(5)
    const startedAt=Date.now()-20000
    const old={until:startedAt+1800000,strikes:4,intervalSeconds:25}
    pacer.restore(old)
    expect(pacer.stats.cooldownUntil).toBe(startedAt+60000)
    pacer.restore(old,300)
    expect(pacer.stats.cooldownUntil).toBe(startedAt+300000)
    const current=pacer.limit('CN1234567B',400)
    pacer.restore(current)
    expect(pacer.stats.cooldownUntil).toBe(current.until)
  })

  it('公开号含有 429 不会误触限流',()=>{
    expect(wasRateLimited({status:'failed',error:'无法获取 CN114290001B'})).toBe(false)
  })
})
