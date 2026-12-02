import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  rm: vi.fn(),
  writeFile: vi.fn(),
}))
vi.mock('node:fs/promises', () => mocks)
import { cleanupIntermediates } from '../intermediate-cleanup'
beforeEach(() => {
  vi.resetAllMocks()
  mocks.access.mockRejectedValue(
    Object.assign(new Error('missing'), { code: 'ENOENT' }),
  )
  mocks.realpath.mockRejectedValue(
    Object.assign(new Error('missing'), { code: 'ENOENT' }),
  )
})
describe('历史任务中间文件自动清理', () => {
  it.each(['pending', 'processing', 'cancelling'])(
    '运行态 %s 不清理',
    async (status) => {
      await cleanupIntermediates('job', status)
      expect(mocks.rm).not.toHaveBeenCalled()
    },
  )
  it.each(['completed', 'failed', 'cancelled'])(
    '终态 %s 清理中间文件，保留报告图片和配置',
    async (status) => {
      await cleanupIntermediates('job', status)
      const names = mocks.rm.mock.calls.map((c) => String(c[0]))
      expect(names.some((n) => /[\\/]records\.jsonl$/.test(n))).toBe(
        status === 'completed',
      )
      expect(names.some((n) => n.endsWith('index.sqlite'))).toBe(true)
      expect(
        names.some((n) =>
          /results|source-errors|state.json|config.json|images/.test(n),
        ),
      ).toBe(false)
      expect(mocks.writeFile).toHaveBeenCalledTimes(1)
    },
  )
  it('停止后保留 Excel 检查点和 SQLite 日志，完成后删除', async () => {
    mocks.stat.mockResolvedValue({ isFile: () => true })
    await cleanupIntermediates('job', 'cancelled')
    const isScanCache = ([file]: unknown[]) =>
      /index[.]sqlite|metadata-scan[.]checkpoint/.test(String(file))
    expect(mocks.rm.mock.calls.some(isScanCache)).toBe(false)

    mocks.rm.mockClear()
    await cleanupIntermediates('job', 'completed')
    expect(mocks.rm.mock.calls.filter(isScanCache)).toHaveLength(5)
  })

  it('预览缓存到期前保留候选，到期后即使已清理过也会删除', async () => {
    await cleanupIntermediates('job', 'completed', Date.now() + 60000)
    expect(
      mocks.rm.mock.calls.some(([name]) => path.basename(name) === 'records.jsonl'),
    ).toBe(false)

    mocks.rm.mockClear()
    mocks.access.mockRejectedValueOnce(
      Object.assign(new Error('missing'), { code: 'ENOENT' }),
    )
    mocks.access.mockResolvedValueOnce(undefined)
    await cleanupIntermediates('job', 'completed', Date.now() - 60000)
    expect(mocks.rm.mock.calls.map(([name]) => path.basename(name))).toEqual([
      'records.jsonl',
    ])
  })

  it('迁移中不清理', async () => {
    mocks.access.mockResolvedValue(undefined)
    await cleanupIntermediates('job', 'completed')
    expect(mocks.rm).not.toHaveBeenCalled()
  })
  it('已清理的任务不重复扫描删除', async () => {
    mocks.access
      .mockRejectedValueOnce(
        Object.assign(new Error('missing'), { code: 'ENOENT' }),
      )
      .mockResolvedValueOnce(undefined)
    await cleanupIntermediates('job', 'completed')
    expect(mocks.rm).not.toHaveBeenCalled()
  })
  it('删除失败时不写完成标记，以便重试', async () => {
    mocks.rm.mockRejectedValueOnce(new Error('busy'))
    await expect(cleanupIntermediates('job', 'failed')).rejects.toThrow(
      '清理未完成',
    )
    expect(mocks.writeFile).not.toHaveBeenCalled()
  })
  it('解包目录指向任务外部时拒绝递归删除', async () => {
    mocks.realpath
      .mockResolvedValueOnce('/root/job')
      .mockResolvedValueOnce('/outside/cache')
    await expect(cleanupIntermediates('job', 'completed')).rejects.toThrow(
      'unpacked',
    )
    expect(mocks.rm.mock.calls.some((c) => c[1]?.recursive)).toBe(false)
  })
})
