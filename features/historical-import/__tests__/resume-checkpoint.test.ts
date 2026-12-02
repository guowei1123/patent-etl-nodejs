import { beforeEach, describe, it, expect, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  stat: vi.fn(),
  writeFile: vi.fn(),
  copyFile: vi.fn(),
  readdir: vi.fn(),
}))
vi.mock('node:fs/promises', () => mocks)
import { hasPrepared, metadataSourceFingerprint, reuseMetadataPreview, savePrepared } from '../resume-checkpoint'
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
  it('来源匹配时复制预览，来源变化或未复制完整时回到正常扫描', async () => {
    let sourceTimestamp = 100n
    let copiedSize = 100
    mocks.stat.mockImplementation(async (filename: string, options?: { bigint: boolean }) => {
      if (!filename.endsWith('.xlsx'))
        return { size: filename.startsWith('import') ? copiedSize : 100, mtimeMs: 123 }
      return options?.bigint
        ? { size: 500n, mtimeNs: sourceTimestamp, ctimeNs: 99n, isFile: () => true }
        : { isDirectory: () => false }
    })
    const sourceFingerprint = await metadataSourceFingerprint(config.excelPath)
    mocks.readFile.mockResolvedValue(JSON.stringify({ config, size: 100, mtime: 123, sourceFingerprint }))

    expect(await reuseMetadataPreview('preview', 'import', config)).toBe(true)
    expect(mocks.copyFile).toHaveBeenCalledTimes(2)
    expect(mocks.writeFile).toHaveBeenCalledTimes(1)

    mocks.copyFile.mockClear()
    mocks.writeFile.mockClear()
    sourceTimestamp++
    expect(await reuseMetadataPreview('preview', 'import', config)).toBe(false)
    expect(mocks.copyFile).not.toHaveBeenCalled()

    sourceTimestamp--
    copiedSize = 99
    expect(await reuseMetadataPreview('preview', 'import', config)).toBe(false)
    expect(mocks.writeFile).not.toHaveBeenCalled()
  })

  it('候选文件存在后才写完成标记', async () => {
    mocks.stat.mockRejectedValue(new Error('missing'))
    await expect(savePrepared('job', config)).rejects.toThrow()
    expect(mocks.writeFile).not.toHaveBeenCalled()
  })
})
