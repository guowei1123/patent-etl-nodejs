import { beforeEach, describe, it, expect, vi } from 'vitest'
import { emptySummary } from '../model'
const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(),
  access: vi.fn(),
  spawn: vi.fn(),
  prepared: vi.fn(),
  metadataScan: vi.fn(),
}))
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  ...mocks,
}))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('../resume-checkpoint', () => ({
  hasPrepared: mocks.prepared,
  hasMetadataScan: mocks.metadataScan,
}))
vi.mock('../intermediate-cleanup', () => ({ cleanupIntermediates: vi.fn() }))
import { resumeJob } from '../jobs'
const id = 'f3d61bef-b489-41c5-aecb-acff0041af87'
let job: Record<string, unknown>
beforeEach(() => {
  vi.resetAllMocks()
  job = {
    id,
    mode: 'import',
    status: 'failed',
    config: { stage: 'metadata' },
    processed: 2,
    summary: { ...emptySummary(), imported: 2 },
    sample: [],
    pid: 123,
  }
  mocks.prepared.mockResolvedValue(true)
  mocks.access.mockRejectedValue(
    Object.assign(new Error('missing'), { code: 'ENOENT' }),
  )
  mocks.readFile.mockImplementation(async (file: string) =>
    file.endsWith('results.jsonl') ? '{}\n{}\n{}\n' : JSON.stringify(job),
  )
  mocks.spawn.mockReturnValue({
    once: (event: string, cb: () => void) => {
      if (event === 'spawn') queueMicrotask(cb)
    },
    unref: vi.fn(),
  })
})
describe('继续原导入任务', () => {
  it('保留任务编号和进度，清除取消标记并裁剪未保存进度的报告尾部', async () => {
    const resumed = await resumeJob(id)
    expect(resumed.id).toBe(id)
    expect(resumed.processed).toBe(2)
    expect(resumed.summary.imported).toBe(2)
    expect(resumed.pid).toBeUndefined()
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(
      mocks.writeFile.mock.calls.find((c) =>
        String(c[0]).endsWith('results.jsonl'),
      )?.[1],
    ).toBe('{}\n{}\n')
    expect(
      mocks.rm.mock.calls.some((c) => String(c[0]).endsWith('cancel.json')),
    ).toBe(true)
  })
  it('从停止的 Excel 扫描任务恢复，并保留原任务和已扫描行数', async () => {
    job.status = 'cancelled'
    job.processed = 0
    job.scannedRows = 2350
    mocks.prepared.mockResolvedValue(false)
    mocks.metadataScan.mockResolvedValue(true)

    const resumed = await resumeJob(id)
    expect(resumed.id).toBe(id)
    expect(resumed.scannedRows).toBe(2350)
    expect(resumed.status).toBe('pending')
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
  })

  it('没有完整预处理结果时拒绝假装续跑', async () => {
    mocks.prepared.mockResolvedValue(false)
    await expect(resumeJob(id)).rejects.toThrow('没有完整')
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
  it('仍在运行的任务不能重复启动', async () => {
    job.status = 'processing'
    await expect(resumeJob(id)).rejects.toThrow('尚未结束')
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
})
