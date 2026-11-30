import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  testConnection: vi.fn(),
  initializeDatabase: vi.fn(),
  getDashboardStats: vi.fn(),
}))
vi.mock('@/lib/db', () => mocks)
vi.mock('@/lib/ftp-client', () => ({ isFtpConfigured: () => true }))
vi.mock('@/lib/oss-client', () => ({ isOssConfigured: () => true }))
import { GET } from './route'
beforeEach(() => {
  vi.resetAllMocks()
  mocks.testConnection.mockResolvedValue({ success: true })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())
describe('仪表盘统计故障处理', () => {
  it('连接失败不返回伪造的全0数据', async () => {
    mocks.testConnection.mockResolvedValue({ success: false })
    const r = await GET()
    expect(r.status).toBe(503)
    expect((await r.json()).data).toBeNull()
    expect(mocks.getDashboardStats).not.toHaveBeenCalled()
  })
  it('缺失表空间文件时提示恢复磁盘，不声称数据为空', async () => {
    mocks.getDashboardStats.mockRejectedValue(
      Object.assign(new Error('private storage path'), { code: '58P01' }),
    )
    const r = await GET()
    const b = await r.json()
    expect(r.status).toBe(503)
    expect(b.data).toBeNull()
    expect(b.error).toContain('E 盘')
    expect(b.error).not.toContain('private storage path')
  })
  it('附加统计不可用时仍返回真实核心统计并警告', async () => {
    mocks.getDashboardStats.mockResolvedValue({
      total_batches: 538,
      total_patents: 300,
      total_applicants: 10,
      total_inventors: 20,
      total_citations: null,
    })
    const r = await GET()
    const b = await r.json()
    expect(r.status).toBe(200)
    expect(b.data.total_batches).toBe(538)
    expect(b.data.total_citations).toBeNull()
    expect(b.warning).toBeTruthy()
    expect(b.data.database_connected).toBe(true)
  })
  it('真实0条数据仍作为成功结果显示', async () => {
    mocks.getDashboardStats.mockResolvedValue({
      total_batches: 0,
      total_patents: 0,
      total_applicants: 0,
      total_inventors: 0,
      total_citations: 0,
    })
    const b = await (await GET()).json()
    expect(b.success).toBe(true)
    expect(b.data.total_batches).toBe(0)
    expect(b.warning).toBeUndefined()
  })
})
