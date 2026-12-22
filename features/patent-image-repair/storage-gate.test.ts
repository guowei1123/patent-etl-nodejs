import {afterEach,expect,it,vi} from 'vitest'
import {StorageGate,StorageStopped,temporaryStorageError} from './storage-gate'

afterEach(()=>{vi.useRealTimers()})

it('临时异常退避重试，持续异常时暂停队列并只读探测，恢复后逐步增加并发',async()=>{
  vi.useFakeTimers()
  const gate=new StorageGate(3,()=>false,vi.fn())
  const failure=new Error('Retryable HTTP status: 503')
  const work=vi.fn().mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(failure).mockResolvedValue('ok')
  const probe=vi.fn().mockRejectedValueOnce(new Error('对象存储检查超时')).mockResolvedValue('present')
  const result=gate.run(work,probe)
  await vi.advanceTimersByTimeAsync(999)
  expect(work).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(2001)
  expect(gate.stats).toMatchObject({pauses:1,retries:3,limit:1,resumeAt:Date.now()+30000})
  const queued=gate.run(work,probe)
  await vi.advanceTimersByTimeAsync(30000)
  expect(probe).toHaveBeenCalledTimes(1)
  expect(work).toHaveBeenCalledTimes(3)
  expect(gate.stats.resumeAt).toBe(Date.now()+60000)
  await vi.advanceTimersByTimeAsync(60000)
  expect(await Promise.all([result,queued])).toEqual(['ok','ok'])
  expect(gate.stats.resumeAt).toBe(0)
  expect(gate.stats.limit).toBe(1)
  for(let i=0;i<18;i++) await gate.run(work,probe)
  expect(gate.stats.limit).toBe(2)
})

it('手动停止会退出恢复等待，排队任务不会执行',async()=>{
  vi.useFakeTimers()
  let stop=false
  const gate=new StorageGate(3,()=>stop,vi.fn())
  const work=vi.fn().mockRejectedValue(new Error('对象存储检查超时'))
  const probe=vi.fn()
  const submit=()=>expect(gate.run(work,probe)).rejects.toBeInstanceOf(StorageStopped)
  const jobs=Array.from({length:3},submit)
  await vi.advanceTimersByTimeAsync(1)
  expect(gate.stats.pauses).toBe(1)
  jobs.push(submit())
  stop=true
  await vi.advanceTimersByTimeAsync(500)
  await Promise.all(jobs)
  expect(probe).not.toHaveBeenCalled()
  expect(work).toHaveBeenCalledTimes(3)
})

it('普通 500、权限错误与提交结果不确定均不能触发自动重试',()=>{
  expect(temporaryStorageError('对象存储检查失败 HTTP 500 InternalError')).toBe(false)
  expect(temporaryStorageError('HTTP 403 AccessDenied')).toBe(false)
  expect(temporaryStorageError('ECONNRESET。数据库提交结果不确定')).toBe(false)
  expect(temporaryStorageError('MinIO 图片上传超时')).toBe(true)
})
