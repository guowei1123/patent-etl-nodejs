import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fakeClient = vi.hoisted(() => ({
  hlen: vi.fn(),
  hscan: vi.fn(),
  hmget: vi.fn(),
}))

vi.mock('../redis-classifications', () => ({
  isRedisClassificationsConfigured: () => true,
  getRedisClassificationClient: async () => fakeClient,
  parseJsonToRow: (json: string) => JSON.parse(json),
}))

const embeddingMock = vi.hoisted(() => ({
  getEmbedding: vi.fn(),
  getEmbeddingModel: vi.fn(() => 'test-embedding-model'),
  isEmbeddingConfigured: vi.fn(() => true),
}))

vi.mock('../embedding', () => embeddingMock)

const VECTOR_KEY = 'classifications:ipc:vectors'
const ROWS_KEY = 'classifications:ipc'

/** 构造一条与 patent-platform 写入格式一致的字典行。 */
function makeRow(code: string, titleZh: string, titleEn: string) {
  return {
    code_norm: code,
    code,
    source_code: code,
    version: '2026.01',
    section: code.slice(0, 1),
    class_code: code.slice(0, 3),
    subclass: code.slice(0, 4),
    main_group: null,
    subgroup: null,
    level: null,
    title_en: titleEn,
    title_zh: titleZh,
    title_zh_source: 'cnipa',
    source_file: 'ipc.csv',
  }
}

const ROWS = [
  makeRow('H01M', '电池', 'battery'),
  makeRow('H01B', '电缆', 'cable'),
  makeRow('H01C', '电阻', 'resistor'),
]

const VECTORS: Record<string, number[]> = {
  H01M: [1, 0],
  H01B: [0.70710678, 0.70710678],
  H01C: [0, 1],
}

/** 复刻写入侧的 field 哈希，用于在测试里生成 Redis 侧数据。 */
function vectorField(code: string, text: string): string {
  const modelKey = JSON.stringify([
    'https://example.test/v1',
    'test-embedding-model',
    undefined,
  ])
  return createHash('sha256')
    .update(JSON.stringify([modelKey, code, text]))
    .digest('hex')
}

function setupRedis(vectors: Record<string, number[]> = VECTORS) {
  const rowEntries: string[] = []
  for (const row of ROWS) rowEntries.push(row.code_norm, JSON.stringify(row))

  fakeClient.hlen.mockImplementation(async (key: string) =>
    key === VECTOR_KEY ? Object.keys(vectors).length : 0,
  )
  fakeClient.hscan.mockImplementation(async (key: string) =>
    key === ROWS_KEY ? ['0', rowEntries] : ['0', []],
  )

  // catalog 的 text 依赖层级标题，这里按写入侧规则算出 field 后再返回向量。
  fakeClient.hmget.mockImplementation(async (key: string, ...fields: string[]) => {
    if (key !== VECTOR_KEY) {
      return fields.map((field) =>
        JSON.stringify(ROWS.find((row) => row.code_norm === field) ?? null),
      )
    }
    return fields.map((field) => {
      for (const row of ROWS) {
        const text = [row.title_zh, row.title_en].join('；')
        if (vectorField(row.code_norm, text) === field) {
          const values = vectors[row.code_norm]
          return values ? JSON.stringify(values) : null
        }
      }
      return null
    })
  })
}

describe('redis classification vectors', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllEnvs()
    vi.stubEnv('OPENAI_EMBEDDING_MODEL', 'test-embedding-model')
    vi.stubEnv('OPENAI_EMBEDDING_BASE_URL', 'https://example.test/v1')
    for (const mock of Object.values(fakeClient)) mock.mockReset()
    embeddingMock.getEmbedding.mockReset()
    embeddingMock.getEmbeddingModel.mockReset()
    embeddingMock.getEmbeddingModel.mockReturnValue('test-embedding-model')
    embeddingMock.isEmbeddingConfigured.mockReset()
    embeddingMock.isEmbeddingConfigured.mockReturnValue(true)
  })

  it('keeps only the highest scoring entries', async () => {
    const { TopKSelector } = await import('../redis-classification-vectors')
    const selector = new TopKSelector<string>(2)

    selector.push(0.1, 'a')
    selector.push(0.9, 'b')
    selector.push(0.5, 'c')
    selector.push(0.7, 'd')
    selector.push(Number.NaN, 'e')

    expect(selector.entries()).toEqual([
      { score: 0.9, payload: 'b' },
      { score: 0.7, payload: 'd' },
    ])
  })

  it('normalizes stored vectors and rejects malformed payloads', async () => {
    const { parseUnitVector } = await import('../redis-classification-vectors')

    const normalized = parseUnitVector(JSON.stringify([3, 4]))
    expect(normalized).not.toBeNull()
    expect(normalized?.[0]).toBeCloseTo(0.6, 5)
    expect(normalized?.[1]).toBeCloseTo(0.8, 5)

    expect(parseUnitVector(null)).toBeNull()
    expect(parseUnitVector('not json')).toBeNull()
    expect(parseUnitVector('[]')).toBeNull()
    expect(parseUnitVector('[1, "x"]')).toBeNull()
    expect(parseUnitVector('[0, 0]')).toBeNull()
  })

  it('ranks Redis vectors by cosine similarity in streaming mode', async () => {
    vi.stubEnv('CLASSIFICATION_VECTOR_CACHE_TTL_MS', '0')
    setupRedis()
    embeddingMock.getEmbedding.mockResolvedValue([1, 0])

    const { getClassificationSemanticListFromRedis } = await import(
      '../redis-classification-vectors'
    )
    const result = await getClassificationSemanticListFromRedis(
      { type: 'ipc', q: '锂电池隔膜' },
      10,
    )

    expect(result.items.map((item) => item.code_norm)).toEqual([
      'H01M',
      'H01B',
      'H01C',
    ])
    expect(result.items[0].similarity).toBeCloseTo(1, 5)
    expect(result.items[0].similarity_percent).toBe('100.0%')
    expect(result.items[1].similarity).toBeCloseTo(0.7071, 3)
    expect(result.items[0].embedding_model).toBe('test-embedding-model')
    expect(result.items[0].embedding_dimensions).toBe(2)
    expect(result.total).toBe(3)
    expect(embeddingMock.getEmbedding).toHaveBeenCalledWith(
      '锂电池隔膜',
      expect.objectContaining({ model: 'test-embedding-model' }),
    )
  })

  it('reuses the cached index across queries', async () => {
    setupRedis()
    embeddingMock.getEmbedding.mockResolvedValue([0, 1])

    const {
      getClassificationSemanticListFromRedis,
      clearClassificationVectorCache,
    } = await import('../redis-classification-vectors')

    const first = await getClassificationSemanticListFromRedis(
      { type: 'ipc', q: '磁性材料' },
      2,
    )
    const vectorCallsAfterFirst = fakeClient.hmget.mock.calls.filter(
      (call) => call[0] === VECTOR_KEY,
    ).length
    const second = await getClassificationSemanticListFromRedis(
      { type: 'ipc', q: '磁性材料' },
      2,
    )

    expect(first.items[0].code_norm).toBe('H01C')
    expect(second.items.map((item) => item.code_norm)).toEqual(['H01C', 'H01B'])
    // 第二次命中进程内缓存，不再向 Redis 拉取向量（取回分类行的 HMGET 仍会执行）
    expect(
      fakeClient.hmget.mock.calls.filter((call) => call[0] === VECTOR_KEY)
        .length,
    ).toBe(vectorCallsAfterFirst)

    clearClassificationVectorCache()
  })

  it('skips vectors whose dimensions differ from the query', async () => {
    vi.stubEnv('CLASSIFICATION_VECTOR_CACHE_TTL_MS', '0')
    setupRedis({ ...VECTORS, H01B: [1, 0, 0] })
    embeddingMock.getEmbedding.mockResolvedValue([1, 0])

    const { getClassificationSemanticListFromRedis } = await import(
      '../redis-classification-vectors'
    )
    const result = await getClassificationSemanticListFromRedis(
      { type: 'ipc', q: '隔膜' },
      5,
    )

    expect(result.items.map((item) => item.code_norm)).toEqual(['H01M', 'H01C'])
  })

  it('reports the reason when Redis holds no vectors', async () => {
    fakeClient.hlen.mockResolvedValue(0)

    const { getClassificationVectorSearchAvailability } = await import(
      '../redis-classification-vectors'
    )
    const availability = await getClassificationVectorSearchAvailability('ipc')

    expect(availability.available).toBe(false)
    expect(availability.reason).toContain('没有 IPC 向量数据')
  })

  it('reports the reason when the embedding service is not configured', async () => {
    embeddingMock.isEmbeddingConfigured.mockReturnValue(false)

    const { getClassificationVectorSearchAvailability } = await import(
      '../redis-classification-vectors'
    )
    const availability = await getClassificationVectorSearchAvailability('ipc')

    expect(availability.available).toBe(false)
    expect(availability.reason).toContain('未配置 embedding 服务')
    expect(fakeClient.hlen).not.toHaveBeenCalled()
  })

  it('reports the reason when no vector field matches the current embedding config', async () => {
    setupRedis({})
    fakeClient.hlen.mockResolvedValue(3)

    const { getClassificationVectorSearchAvailability } = await import(
      '../redis-classification-vectors'
    )
    const availability = await getClassificationVectorSearchAvailability('ipc')

    expect(availability.available).toBe(false)
    expect(availability.reason).toContain('不匹配')
    expect(availability.readyCount).toBe(0)
  })

  it('reports availability when the sampled fields resolve', async () => {
    setupRedis()

    const { getClassificationVectorSearchAvailability } = await import(
      '../redis-classification-vectors'
    )
    const availability = await getClassificationVectorSearchAvailability('ipc')

    expect(availability.available).toBe(true)
    expect(availability.dimensions).toBe(2)
    expect(availability.vectorCount).toBe(3)
    expect(availability.readyCount).toBeGreaterThan(0)
  })
})
