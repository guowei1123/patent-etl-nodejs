import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { configSchema } from '../model'

const mocks = vi.hoisted(() => ({
  createJob: vi.fn(),
  getJob: vi.fn(),
  cancelJob: vi.fn(),
}))
vi.mock('../jobs', () => ({
  ...mocks,
  listJobs: vi.fn(),
  pythonPath: vi.fn(),
  jobRoot: 'data/historical-import',
  jobDirectory: vi.fn(),
  validateSources: vi.fn(),
}))
vi.mock('../cleanup', () => ({
  cleanupCandidates: vi.fn(),
  cleanupObjects: vi.fn(),
}))
vi.mock('../preview-images', () => ({ previewImages: vi.fn() }))
import { historyPOST } from '../api'

const config = configSchema.parse({
  stage: 'metadata',
  excelPath: 'E:\\patent-data\\metadata.xlsx',
  columns: {},
})
const post = (body: unknown, origin = 'http://localhost:3000', host?: string) =>
  historyPOST(
    new NextRequest('http://localhost:3000/api/historical-import', {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json', ...(host && { host }) },
      body: JSON.stringify(body),
    }),
  )

beforeEach(() => {
  vi.resetAllMocks()
  mocks.createJob.mockResolvedValue({ id: 'created', status: 'pending' })
})

describe('历史导入可直接使用当前配置', () => {
  it('可按任务编号请求取消，不创建新任务', async () => {
    const jobId = 'f3d61bef-b489-41c5-aecb-acff0041af87'
    mocks.cancelJob.mockResolvedValue({ id: jobId, status: 'cancelling' })
    const response = await post({ action: 'cancel', jobId })
    expect(response.status).toBe(200)
    expect(mocks.cancelJob).toHaveBeenCalledWith(jobId)
    expect(mocks.createJob).not.toHaveBeenCalled()
  })

  it('拒绝非法取消任务编号', async () => {
    expect((await post({ action: 'cancel', jobId: '../other' })).status).toBe(
      400,
    )
    expect(mocks.cancelJob).not.toHaveBeenCalled()
  })
  it('无需预览即可创建导入任务，优先使用当前配置', async () => {
    const response = await post({
      action: 'import',
      config,
      previewId: 'obsolete',
    })
    expect(response.status).toBe(202)
    expect(mocks.getJob).not.toHaveBeenCalled()
    expect(mocks.createJob).toHaveBeenCalledWith(config, 'import')
  })

  it('基础信息导入将选定预览交给后台核对', async () => {
    const previewId = 'f3d61bef-b489-41c5-aecb-acff0041af87'
    const response = await post({ action: 'import', config, previewId })
    expect(response.status).toBe(202)
    expect(mocks.getJob).not.toHaveBeenCalled()
    expect(mocks.createJob).toHaveBeenCalledWith(config, 'import', previewId)
  })

  it('配置不完整时拒绝导入', async () => {
    expect(
      (await post({ action: 'import', config: { ...config, excelPath: '' } }))
        .status,
    ).toBe(400)
    expect(mocks.createJob).not.toHaveBeenCalled()
  })

  it('保留可选预览任务', async () => {
    expect((await post({ action: 'preview', config })).status).toBe(202)
    expect(mocks.createJob).toHaveBeenCalledWith(config, 'preview')
  })

  it('来源路径不可读取时仍拒绝创建任务', async () => {
    mocks.createJob.mockRejectedValueOnce(
      new Error('来源路径不存在或不可读取：excelPath'),
    )
    const response = await post({ action: 'import', config })
    expect(response.status).toBe(400)
    expect((await response.json()).error).toContain('来源路径不存在')
  })

  it('兼容旧客户端使用已完成预览发起导入，保留原日期范围', async () => {
    const saved = { ...config, beforeDate: '2023-01-01' }
    const previewId = 'f3d61bef-b489-41c5-aecb-acff0041af87'
    mocks.getJob.mockResolvedValue({
      id: previewId,
      mode: 'preview',
      status: 'completed',
      summary: { ready: 1 },
      config: saved,
    })
    expect(
      (
        await post({
          action: 'import',
          previewId,
        })
      ).status,
    ).toBe(202)
    expect(mocks.createJob).toHaveBeenCalledWith(saved, 'import', previewId)
  })

  it('继续阻止跨站导入请求', async () => {
    expect(
      (await post({ action: 'import', config }, 'https://example.org')).status,
    ).toBe(403)
    expect(mocks.createJob).not.toHaveBeenCalled()
  })

  it('按浏览器实际访问的主机和端口校验本地工作台', async () => {
    const body = { action: 'import', config }
    expect((await post(body, 'http://127.0.0.1:3003', '127.0.0.1:3003')).status).toBe(202)
    expect((await post(body, 'http://127.0.0.1:3000', '127.0.0.1:3003')).status).toBe(403)
    expect(mocks.createJob).toHaveBeenCalledTimes(1)
  })
})
