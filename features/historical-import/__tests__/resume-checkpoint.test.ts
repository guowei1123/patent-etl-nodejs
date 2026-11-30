import { beforeEach, describe, it, expect, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  stat: vi.fn(),
  writeFile: vi.fn(),
}))
vi.mock('node:fs/promises', () => mocks)
import { hasPrepared, savePrepared } from '../resume-checkpoint'
import { configSchema } from '../model'
const config = configSchema.parse({
  stage: 'metadata',
  excelPath: 'source.xlsx',
  columns: {},
})
beforeEach(() => {
  vi.resetAllMocks()
  mocks.stat.mockResolvedValue({ size: 100, mtimeMs: 123 })
  mocks.readFile.mockResolvedValue(
    JSON.stringify({ config, size: 100, mtime: 123 }),
  )
})
describe('预处理检查点', () => {
  it('只复用配置和候选文件均匹配的完整快照', async () => {
    expect(await hasPrepared('job', config)).toBe(true)
    expect(
      await hasPrepared('job', { ...config, excelPath: 'other.xlsx' }),
    ).toBe(false)
  })
  it('截断或修改候选文件时拒绝恢复', async () => {
    mocks.stat.mockResolvedValue({ size: 10, mtimeMs: 123 })
    expect(await hasPrepared('job', config)).toBe(false)
    mocks.stat.mockResolvedValue({ size: 100, mtimeMs: 456 })
    expect(await hasPrepared('job', config)).toBe(false)
  })
  it('没有检查点时不能跳过预处理', async () => {
    mocks.readFile.mockRejectedValue(new Error('missing'))
    expect(await hasPrepared('job', config)).toBe(false)
  })
  it('候选文件存在后才写完成标记', async () => {
    mocks.stat.mockRejectedValue(new Error('missing'))
    await expect(savePrepared('job', config)).rejects.toThrow()
    expect(mocks.writeFile).not.toHaveBeenCalled()
  })
})
