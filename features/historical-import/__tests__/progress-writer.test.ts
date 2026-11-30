import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ appendFile: vi.fn() }))
vi.mock('node:fs/promises', () => mocks)
import { createProgressWriter } from '../progress-writer'

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(0)
})
afterEach(() => vi.useRealTimers())

describe('批量保存任务进度', () => {
  it('每百条写一次，保留结果顺序和全部记录', async () => {
    const save = vi.fn()
    const writer = createProgressWriter('job', save)
    for (let i = 0; i < 250; i++) {
      writer.add({ publication: String(i) })
      await writer.flush()
    }
    expect(mocks.appendFile).toHaveBeenCalledTimes(2)
    await writer.flush(true)
    expect(save).toHaveBeenCalledTimes(3)
    const rows = mocks.appendFile.mock.calls
      .map((c) => c[1])
      .join('')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(rows).toEqual(
      Array.from({ length: 250 }, (_, i) => ({ publication: String(i) })),
    )
  })
  it('低吞吐时按时间更新进度', async () => {
    const save = vi.fn()
    const writer = createProgressWriter('job', save)
    writer.add({ publication: 'one' })
    vi.setSystemTime(500)
    await writer.flush()
    expect(save).toHaveBeenCalledTimes(1)
  })
  it('取消或异常退出时强制保存不足一批的结果', async () => {
    const writer = createProgressWriter('job', vi.fn())
    writer.add({ publication: 'committed' })
    await writer.flush(true)
    expect(mocks.appendFile).toHaveBeenCalledWith(
      expect.any(String),
      '{"publication":"committed"}\n',
    )
    await writer.flush(true)
    expect(mocks.appendFile).toHaveBeenCalledTimes(1)
  })
  it('报告写入失败时保留缓冲区，不提前保存进度', async () => {
    const save = vi.fn()
    const writer = createProgressWriter('job', save)
    mocks.appendFile.mockRejectedValueOnce(new Error('write failed'))
    writer.add({ publication: 'one' })
    await expect(writer.flush(true)).rejects.toThrow('write failed')
    expect(save).not.toHaveBeenCalled()
    await writer.flush(true)
    expect(save).toHaveBeenCalledTimes(1)
    expect(mocks.appendFile.mock.calls[0]).toEqual(
      mocks.appendFile.mock.calls[1],
    )
  })
})
