import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  access: vi.fn(),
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
