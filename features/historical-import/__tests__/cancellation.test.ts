import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emptySummary, type HistoryJob } from '../model'
vi.mock('../intermediate-cleanup', () => ({ cleanupIntermediates: vi.fn() }))
vi.mock('../resume-checkpoint', () => ({
  hasPrepared: vi.fn().mockResolvedValue(false),
}))

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  spawn: vi.fn(),
  execFile: vi.fn(),
  readdir: vi.fn(),
}))
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  access: mocks.access,
  readFile: mocks.readFile,
  writeFile: mocks.writeFile,
  readdir: mocks.readdir,
}))
vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
  execFile: mocks.execFile,
}))
import { cancelJob, getJob, listJobs } from '../jobs'
import {
  cancellationRequested,
  checkCancellation,
  JobCancelledError,
  stopPreparation,
  stopLegacyWorker,
} from '../cancellation'

const id = 'f3d61bef-b489-41c5-aecb-acff0041af87'
const state = (status: HistoryJob['status']) => ({
  id,
  status,
  mode: 'import',
  summary: { ...emptySummary(), imported: 42 },
  message: '处理中',
  cancellationSupported: true,
  processed: 42,
})
beforeEach(() => {
  vi.resetAllMocks()
  mocks.access.mockRejectedValue(
    Object.assign(new Error('missing'), { code: 'ENOENT' }),
  )
  mocks.readFile.mockResolvedValue(JSON.stringify(state('processing')))
})

describe('取消历史导入任务', () => {
  it('不能因进程探测权限不足而误报任务结束', async () => {
    mocks.readdir.mockResolvedValue([{ name: id, isDirectory: () => true }])
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ ...state('processing'), pid: 12345 }),
    )
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' })
    })
    try {
      expect((await listJobs())[0].status).toBe('processing')
      expect(mocks.writeFile).not.toHaveBeenCalled()
    } finally {
      kill.mockRestore()
    }
  })

  it('内部验证任务不进入用户任务列表', async () => {
    mocks.readdir.mockResolvedValue([{ name: id, isDirectory: () => true }])
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ ...state('cancelled'), internalValidation: true }),
    )
    expect(await listJobs()).toEqual([])
  })
  it('旧版任务缺少进程信息时不能伪装成已取消', async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ ...state('processing'), cancellationSupported: false }),
    )
    await expect(cancelJob(id)).rejects.toThrow('旧版任务缺少进程信息')
    expect(mocks.writeFile).not.toHaveBeenCalled()
  })

  it('旧任务 PID 已被其他进程复用时拒绝终止', async () => {
    if (process.platform !== 'win32') return
    mocks.execFile.mockImplementation((_cmd, _args, _options, callback) =>
      callback(
        null,
        JSON.stringify({ ProcessId: 12345, CommandLine: 'node unrelated.ts' }),
      ),
    )
    await expect(stopLegacyWorker(id, 12345)).rejects.toThrow('进程身份已变化')
    expect(mocks.execFile).toHaveBeenCalledTimes(1)
  })

  it('旧任务的绝对脚本路径和任务编号匹配后才停止指定进程树', async () => {
    if (process.platform !== 'win32') return
    const path = await import('node:path')
    const command = `node "${path.resolve('features/historical-import/worker.ts')}" ${id}`
    mocks.execFile
      .mockImplementationOnce((_cmd, _args, _options, callback) =>
        callback(
          null,
          JSON.stringify({ ProcessId: 12345, CommandLine: command }),
        ),
      )
      .mockImplementationOnce((_cmd, _args, _options, callback) =>
        callback(null, 'stopped'),
      )
    await stopLegacyWorker(id, 12345)
    expect(mocks.execFile.mock.calls[1][0]).toBe('taskkill')
    expect(mocks.execFile.mock.calls[1][1]).toEqual([
      '/PID',
      '12345',
      '/T',
      '/F',
    ])
  })
  it('请求只写取消标记，不覆盖工作进程的进度', async () => {
    mocks.writeFile.mockImplementation(async () => {
      mocks.access.mockResolvedValue(undefined)
    })
    const job = await cancelJob(id)
    expect(job.status).toBe('cancelling')
    expect(job.summary.imported).toBe(42)
    expect(mocks.writeFile).toHaveBeenCalledTimes(1)
    expect(mocks.writeFile.mock.calls[0][0]).toMatch(/cancel\.json$/)
  })

  it.each(['completed', 'failed', 'cancelled'] as const)(
    '终态 %s 不写取消标记',
    async (status) => {
      mocks.readFile.mockResolvedValue(JSON.stringify(state(status)))
      expect((await cancelJob(id)).status).toBe(status)
      expect(mocks.writeFile).not.toHaveBeenCalled()
    },
  )

  it('迟到的取消请求不会把已完成任务改为取消中', async () => {
    mocks.readFile
      .mockResolvedValueOnce(JSON.stringify(state('processing')))
      .mockResolvedValueOnce(JSON.stringify(state('completed')))
    mocks.access.mockResolvedValue(undefined)
    expect((await cancelJob(id)).status).toBe('completed')
  })

  it('持久化的取消标记在工作进程再次写进度后仍有效', async () => {
    mocks.access.mockResolvedValue(undefined)
    expect((await getJob(id)).status).toBe('cancelling')
    await expect(checkCancellation('job')).rejects.toBeInstanceOf(
      JobCancelledError,
    )
  })

  it('无取消标记时继续处理，权限错误不能当成未取消', async () => {
    await expect(checkCancellation('job')).resolves.toBeUndefined()
    mocks.access.mockRejectedValue(
      Object.assign(new Error('denied'), { code: 'EACCES' }),
    )
    await expect(cancellationRequested('job')).rejects.toMatchObject({
      code: 'EACCES',
    })
  })

  it('不停止已经退出的解析子进程', () => {
    const kill = vi.fn()
    stopPreparation({ pid: 123, exitCode: 0, signalCode: null, kill } as never)
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it('只向本工作进程持有的解析子进程发出停止请求', () => {
    const kill = vi.fn()
    mocks.spawn.mockReturnValue({ on: vi.fn() })
    stopPreparation({
      pid: 12345,
      exitCode: null,
      signalCode: null,
      kill,
    } as never)
    if (process.platform === 'win32') {
      expect(mocks.spawn).toHaveBeenCalledWith(
        'taskkill',
        ['/PID', '12345', '/T', '/F'],
        expect.objectContaining({ windowsHide: true }),
      )
    } else expect(kill).toHaveBeenCalledWith('SIGTERM')
  })
})
