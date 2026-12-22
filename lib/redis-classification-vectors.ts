/**
 * 基于 Redis 的 IPC 语义检索。
 *
 * 数据布局（由 patent-platform 的 `tools/portable-runtime/vectorize-ipc.cjs` 写入）：
 * - `classifications:{type}`          hash，field=code_norm，value=行 JSON
 * - `classifications:{type}:vectors`  hash，field=内容哈希，value=JSON 浮点数组
 *
 * 向量 field 不是 code_norm，而是可由字典行确定性还原的哈希
 * （见 patent-platform `src/modules/patent-search/server/ipc/recommendation.ts`）：
 *
 *   modelKey = JSON.stringify([baseUrl, model, PATENT_EMBEDDING_VERSION])
 *   field    = sha256(JSON.stringify([modelKey, code, text]))
 *
 * 其中 code 为去空格大写后的分类号，text 为层级标题 + 英文标题拼接（截断 500 字符）。
 * 因此查询时按字典重建 catalog 即可批量 HMGET 取向量，无需 HSCAN 全量扫描。
 *
 * 查询向量使用 .env 中配置的 embedding 服务（OPENAI_EMBEDDING_*）生成，
 * 必须与写入向量使用同一模型与同一 base URL，否则 field 哈希对不上、语义空间也不可比。
 */

import { createHash } from 'node:crypto'
import type Redis from 'ioredis'
import { getEmbedding, getEmbeddingModel, isEmbeddingConfigured } from './embedding'
import type {
  ClassificationFilter,
  ClassificationSemanticRow,
  ClassificationType,
  PaginatedResponse,
} from '@/types'

const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_MAX_CACHE_MB = 1024
const DEFAULT_QUERY_TIMEOUT_MS = 30000
const CATALOG_TTL_MS = 5 * 60 * 1000
const HMGET_BATCH_SIZE = 1000
const FETCH_CONCURRENCY = 4
const AVAILABILITY_SAMPLE_SIZE = 20
const MAX_SEMANTIC_LIMIT = 50
const MAX_TEXT_LENGTH = 500

/** 与 patent-platform 保持一致的 IPC 编号格式校验。 */
const IPC_CODE_PATTERN = /^[A-HY](?:\d{2}(?:[A-Z](?:\d{1,4}\/\d{2,6})?)?)?$/

export type ClassificationVectorSearchAvailability = {
  available: boolean
  reason?: string
  warning?: string
  model?: string
  storedModel?: string
  dimensions?: number
  vectorCount?: number
  readyCount?: number
  cacheEnabled?: boolean
}

type CatalogEntry = {
  code: string
  description: string
  text: string
  field: string
}

type DictionaryEntry = {
  description: string
  details: string[]
  parentCode?: string
}

type VectorIndex = {
  key: string
  codes: string[]
  matrix: Float32Array
  dimensions: number
  loadedAt: number
}

type RankedVector = {
  code: string
  similarity: number
}

/** 维护相似度最高的 K 条结果，避免对全量分数排序。 */
export class TopKSelector<T> {
  private readonly limit: number
  private readonly scores: number[] = []
  private readonly payloads: T[] = []

  constructor(limit: number) {
    this.limit = Math.max(1, Math.trunc(limit))
  }

  push(score: number, payload: T): void {
    if (!Number.isFinite(score)) return

    const size = this.scores.length
    if (size === this.limit && score <= this.scores[size - 1]) return

    let position = size
    while (position > 0 && this.scores[position - 1] < score) {
      position -= 1
    }

    this.scores.splice(position, 0, score)
    this.payloads.splice(position, 0, payload)

    if (this.scores.length > this.limit) {
      this.scores.length = this.limit
      this.payloads.length = this.limit
    }
  }

  entries(): { score: number; payload: T }[] {
    return this.scores.map((score, index) => ({
      score,
      payload: this.payloads[index],
    }))
  }
}

function getVectorKey(type: ClassificationType): string {
  const configured = process.env.CLASSIFICATION_VECTOR_KEY?.trim()
  if (configured) return configured
  return `classifications:${type}:vectors`
}

function getRowsKey(type: ClassificationType): string {
  return `classifications:${type}`
}

function getCacheTtlMs(): number {
  const raw = process.env.CLASSIFICATION_VECTOR_CACHE_TTL_MS
  if (!raw) return DEFAULT_CACHE_TTL_MS
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CACHE_TTL_MS
}

function getMaxCacheBytes(): number {
  const raw = process.env.CLASSIFICATION_VECTOR_CACHE_MAX_MB
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN
  const megabytes =
    Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CACHE_MB
  return megabytes * 1024 * 1024
}

function getQueryTimeoutMs(): number {
  const raw = process.env.CLASSIFICATION_VECTOR_QUERY_TIMEOUT_MS
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_QUERY_TIMEOUT_MS
}

function getEmbeddingLocale(): ClassificationSemanticRow['embedding_locale'] {
  const raw = process.env.CLASSIFICATION_VECTOR_LOCALE?.trim()
  if (raw === 'en' || raw === 'zh' || raw === 'mixed') return raw
  return 'mixed'
}

/**
 * 向量 field 的哈希种子，必须与写入侧完全一致。
 * 优先使用 PATENT_EMBEDDING_*（patent-platform 写入时的配置），回退到 OPENAI_EMBEDDING_*。
 */
export function getVectorModelKey(): string | undefined {
  const env = process.env
  const model = (env.PATENT_EMBEDDING_MODEL || env.OPENAI_EMBEDDING_MODEL)?.trim()
  const base = (
    env.PATENT_EMBEDDING_BASE_URL || env.OPENAI_EMBEDDING_BASE_URL
  )?.trim()
  if (!model || !base || /^your-/i.test(model)) return undefined
  return JSON.stringify([
    base.replace(/\/+$/, ''),
    model,
    env.PATENT_EMBEDDING_VERSION,
  ])
}

/** 与写入侧一致的向量 field 计算方式。 */
export function getVectorField(
  modelKey: string,
  code: string,
  text: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([modelKey, code, text]))
    .digest('hex')
}

async function getRedisClient(): Promise<Redis> {
  const { getRedisClassificationClient } = await import('./redis-classifications')
  return getRedisClassificationClient()
}

async function isRedisStoreEnabled(): Promise<boolean> {
  const { isRedisClassificationsConfigured } = await import('./redis-classifications')
  return isRedisClassificationsConfigured()
}

const normalizeCode = (code: string): string =>
  code.replace(/\s+/g, '').toUpperCase()

function structuralParent(code: string): string {
  if (code.length <= 4) {
    return code.slice(0, code.length === 4 ? 3 : code.length === 3 ? 1 : 0)
  }
  const [group, subgroup] = code.split('/')
  return subgroup === '00' ? code.slice(0, 4) : `${group}/00`
}

function semanticTitle(title: string): string {
  return title
    .replace(/^[A-HY]部\s*[—–－-]+\s*/, '')
    .replace(/（[^（）]*）|\([^()]*\)/g, '')
    .trim()
}

function hierarchyTitles(
  code: string,
  entries: Map<string, DictionaryEntry>,
): string[] {
  const titles: string[] = []
  const visited = new Set<string>()
  for (let current = code; current && !visited.has(current);) {
    visited.add(current)
    const entry = entries.get(current)
    if (entry) {
      const title = semanticTitle(entry.description) || entry.description
      titles.unshift(title)
    }
    const parent = entry?.parentCode
    current =
      parent && entries.has(parent) && !visited.has(current)
        ? parent
        : structuralParent(current)
  }
  return titles
}

/** 解析并归一化存储的 JSON 向量；无法解析或含非有限数值时返回 null。 */
export function parseUnitVector(
  raw: string | null | undefined,
): Float32Array | null {
  if (!raw) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null

  const vector = new Float32Array(parsed.length)
  let sum = 0
  for (let index = 0; index < parsed.length; index += 1) {
    const value = parsed[index]
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    vector[index] = value
    sum += value * value
  }

  const norm = Math.sqrt(sum)
  if (!(norm > 0) || !Number.isFinite(norm)) return null
  for (let index = 0; index < vector.length; index += 1) {
    vector[index] /= norm
  }
  return vector
}

function dotProduct(a: Float32Array, b: Float32Array, length: number): number {
  let sum = 0
  for (let index = 0; index < length; index += 1) {
    sum += a[index] * b[index]
  }
  return sum
}

let catalogCache:
  | { key: string; expires: number; entries: Promise<CatalogEntry[]> }
  | undefined

/**
 * 读取字典并重建向量 catalog（含每个条目的向量 field）。
 * 结果按 modelKey + 字典键缓存，避免每次查询都全量扫描字典。
 */
async function readVectorCatalog(
  client: Redis,
  type: ClassificationType,
  modelKey: string,
): Promise<CatalogEntry[]> {
  const rowsKey = getRowsKey(type)
  const cacheKey = JSON.stringify([rowsKey, modelKey])
  if (catalogCache?.key === cacheKey && catalogCache.expires > Date.now()) {
    return catalogCache.entries
  }

  const entriesPromise = (async () => {
    const entries = new Map<string, DictionaryEntry>()
    let cursor = '0'
    do {
      const [next, fields] = await client.hscan(rowsKey, cursor, 'COUNT', 2000)
      cursor = next
      for (let index = 0; index + 1 < fields.length; index += 2) {
        const code = normalizeCode(fields[index])
        if (!IPC_CODE_PATTERN.test(code)) continue
        try {
          const record = JSON.parse(fields[index + 1])
          const storedCode = record?.code_norm || record?.code
          if (
            typeof storedCode === 'string' &&
            normalizeCode(storedCode) !== code
          ) {
            continue
          }
          const description =
            typeof record?.title_zh === 'string' ? record.title_zh.trim() : ''
          if (!description) continue
          const details = [record.description_zh, record.title_en].filter(
            (value: unknown): value is string =>
              typeof value === 'string' && Boolean(value.trim()),
          )
          const storedParent = record.parent_code_norm || record.parent_code
          const parentCode =
            typeof storedParent === 'string'
              ? normalizeCode(storedParent)
              : undefined
          entries.set(code, { description, details, parentCode })
        } catch {
          // 单条损坏记录不影响整体字典读取。
        }
      }
    } while (cursor !== '0')

    const candidates = [...entries].filter(([code]) => code.length >= 4)
    return candidates.map(([code, { description, details }]) => {
      const titles = hierarchyTitles(code, entries)
      const text = [...new Set(titles), ...details]
        .join('；')
        .slice(0, MAX_TEXT_LENGTH)
      return {
        code,
        description,
        text,
        field: getVectorField(modelKey, code, text),
      }
    })
  })()

  catalogCache = {
    key: cacheKey,
    expires: Date.now() + CATALOG_TTL_MS,
    entries: entriesPromise,
  }
  void entriesPromise.catch(() => {
    if (catalogCache?.entries === entriesPromise) catalogCache = undefined
  })
  return entriesPromise
}

const indexCache = new Map<string, VectorIndex>()
const indexLoads = new Map<string, Promise<VectorIndex>>()

export function clearClassificationVectorCache(): void {
  indexCache.clear()
  indexLoads.clear()
  catalogCache = undefined
}

/**
 * 加载全量向量到进程内矩阵。
 *
 * 采用滑动窗口并发拉取 + 边到边解析：网络 I/O 与 JSON 解析重叠，
 * 同时避免一次性持有全部原始字符串（80,005 × 约 21KB ≈ 1.7GB）。
 */
async function loadVectorIndex(
  client: Redis,
  key: string,
  catalog: CatalogEntry[],
): Promise<VectorIndex> {
  const batchCount = Math.ceil(catalog.length / HMGET_BATCH_SIZE)
  const inFlight = new Map<number, Promise<(string | null)[]>>()

  const startBatch = (batchIndex: number): void => {
    if (batchIndex >= batchCount || inFlight.has(batchIndex)) return
    const offset = batchIndex * HMGET_BATCH_SIZE
    const fields = catalog
      .slice(offset, offset + HMGET_BATCH_SIZE)
      .map((entry) => entry.field)
    inFlight.set(batchIndex, client.hmget(key, ...fields))
  }

  for (let index = 0; index < Math.min(FETCH_CONCURRENCY, batchCount); index += 1) {
    startBatch(index)
  }

  let dimensions = 0
  let matrix: Float32Array | null = null
  const codes: string[] = []

  for (let batchIndex = 0; batchIndex < batchCount; batchIndex += 1) {
    startBatch(batchIndex + FETCH_CONCURRENCY)
    const pending = inFlight.get(batchIndex)
    if (!pending) continue
    const values = await pending
    inFlight.delete(batchIndex)

    const offset = batchIndex * HMGET_BATCH_SIZE
    for (let index = 0; index < values.length; index += 1) {
      const vector = parseUnitVector(values[index])
      if (!vector) continue
      if (!matrix) {
        dimensions = vector.length
        matrix = new Float32Array(catalog.length * dimensions)
      }
      if (vector.length !== dimensions) continue
      matrix.set(vector, codes.length * dimensions)
      codes.push(catalog[offset + index].code)
    }
  }

  if (!matrix || codes.length === 0) {
    throw new Error(
      `Redis 向量键 ${key} 中没有可解析的向量，请确认向量已按当前 embedding 配置构建`,
    )
  }

  return {
    key,
    codes,
    matrix,
    dimensions,
    loadedAt: Date.now(),
  }
}

async function getVectorIndex(
  client: Redis,
  key: string,
  catalog: CatalogEntry[],
): Promise<VectorIndex> {
  const ttlMs = getCacheTtlMs()
  const cached = indexCache.get(key)
  if (cached && Date.now() - cached.loadedAt < ttlMs) return cached

  const pending = indexLoads.get(key)
  if (pending) return pending

  const loading = loadVectorIndex(client, key, catalog)
    .then((index) => {
      indexCache.set(key, index)
      return index
    })
    .finally(() => {
      indexLoads.delete(key)
    })

  indexLoads.set(key, loading)
  return loading
}

/**
 * 预热向量索引，供服务启动后后台调用。
 * 冷加载全量向量约需 20 秒，预热后用户查询可直接命中进程内缓存。
 */
export async function warmupClassificationVectorIndex(
  type: ClassificationType = 'ipc',
): Promise<{ warmed: boolean; reason?: string; count?: number }> {
  if (!(await isRedisStoreEnabled())) {
    return { warmed: false, reason: '未启用 Redis 分类存储' }
  }
  const modelKey = getVectorModelKey()
  if (!modelKey) {
    return { warmed: false, reason: '未配置 embedding 模型或地址' }
  }
  if (getCacheTtlMs() <= 0) {
    return { warmed: false, reason: '向量缓存已关闭（CLASSIFICATION_VECTOR_CACHE_TTL_MS=0）' }
  }

  const client = await getRedisClient()
  const vectorKey = getVectorKey(type)
  const catalog = await readVectorCatalog(client, type, modelKey)
  if (catalog.length === 0) {
    return { warmed: false, reason: `${type.toUpperCase()} 字典为空` }
  }

  const index = await getVectorIndex(client, vectorKey, catalog)
  return { warmed: true, count: index.codes.length }
}

function rankFromIndex(
  index: VectorIndex,
  query: Float32Array,
  limit: number,
): RankedVector[] {
  const { dimensions, matrix, codes } = index
  const selector = new TopKSelector<number>(limit)

  for (let row = 0; row < codes.length; row += 1) {
    const offset = row * dimensions
    let score = 0
    for (let dim = 0; dim < dimensions; dim += 1) {
      score += matrix[offset + dim] * query[dim]
    }
    selector.push(score, row)
  }

  return selector.entries().map((entry) => ({
    code: codes[entry.payload],
    similarity: entry.score,
  }))
}

async function rankByStreaming(
  client: Redis,
  key: string,
  catalog: CatalogEntry[],
  query: Float32Array,
  limit: number,
): Promise<RankedVector[]> {
  const selector = new TopKSelector<string>(limit)

  for (let offset = 0; offset < catalog.length; offset += HMGET_BATCH_SIZE) {
    const batch = catalog.slice(offset, offset + HMGET_BATCH_SIZE)
    const values = await client.hmget(key, ...batch.map((entry) => entry.field))
    for (let index = 0; index < batch.length; index += 1) {
      const vector = parseUnitVector(values[index])
      if (!vector || vector.length !== query.length) continue
      selector.push(dotProduct(vector, query, query.length), batch[index].code)
    }
  }

  return selector.entries().map((entry) => ({
    code: entry.payload,
    similarity: entry.score,
  }))
}

/** 判断语义检索是否可用，返回不可用原因供界面展示。 */
export async function getClassificationVectorSearchAvailability(
  type: ClassificationType,
): Promise<ClassificationVectorSearchAvailability> {
  if (!(await isRedisStoreEnabled())) {
    return {
      available: false,
      reason: '未启用 Redis 分类存储（CLASSIFICATION_STORE=redis）',
    }
  }

  if (!isEmbeddingConfigured()) {
    return {
      available: false,
      reason:
        '未配置 embedding 服务（缺少 OPENAI_EMBEDDING_API_KEY 或 OPENAI_EMBEDDING_MODEL），无法生成查询向量',
    }
  }

  const modelKey = getVectorModelKey()
  if (!modelKey) {
    return {
      available: false,
      reason:
        '未配置 embedding 模型或地址（OPENAI_EMBEDDING_MODEL / OPENAI_EMBEDDING_BASE_URL），无法定位向量',
    }
  }

  let client: Redis
  try {
    client = await getRedisClient()
  } catch (error) {
    return {
      available: false,
      reason: `Redis 连接失败：${error instanceof Error ? error.message : '未知错误'}`,
    }
  }

  const vectorKey = getVectorKey(type)
  const vectorCount = await client.hlen(vectorKey)
  if (vectorCount === 0) {
    return {
      available: false,
      reason: `Redis 中没有 ${type.toUpperCase()} 向量数据（${vectorKey} 为空）`,
    }
  }

  let catalog: CatalogEntry[]
  try {
    catalog = await readVectorCatalog(client, type, modelKey)
  } catch (error) {
    return {
      available: false,
      reason: `读取 ${type.toUpperCase()} 字典失败：${error instanceof Error ? error.message : '未知错误'}`,
    }
  }

  if (catalog.length === 0) {
    return {
      available: false,
      reason: `${type.toUpperCase()} 字典为空，无法定位向量`,
    }
  }

  // 抽样验证 field 是否与当前 embedding 配置匹配，避免全量加载后才发现对不上。
  const sample = catalog.slice(0, AVAILABILITY_SAMPLE_SIZE)
  const sampleValues = await client.hmget(
    vectorKey,
    ...sample.map((entry) => entry.field),
  )
  let readyCount = 0
  let dimensions = 0
  for (const raw of sampleValues) {
    const vector = parseUnitVector(raw)
    if (vector) {
      readyCount += 1
      if (!dimensions) dimensions = vector.length
    }
  }

  if (readyCount === 0) {
    const base =
      process.env.PATENT_EMBEDDING_BASE_URL ||
      process.env.OPENAI_EMBEDDING_BASE_URL
    return {
      available: false,
      reason: `Redis 向量键 ${vectorKey} 中的向量与当前 embedding 配置不匹配（抽样 ${sample.length} 条全部未命中）。向量由 ${getEmbeddingModel()} + ${base} 构建，查询配置需保持一致`,
      model: getEmbeddingModel(),
      vectorCount,
      readyCount: 0,
    }
  }

  const model = getEmbeddingModel()
  const cacheTtlMs = getCacheTtlMs()
  const cacheEnabled =
    cacheTtlMs > 0 && catalog.length * dimensions * 4 <= getMaxCacheBytes()

  return {
    available: true,
    model,
    dimensions,
    vectorCount,
    readyCount,
    cacheEnabled,
  }
}

/** 在 Redis 向量上做语义检索，返回带相似度的分类行。 */
export async function getClassificationSemanticListFromRedis(
  filter: ClassificationFilter,
  limit = 20,
): Promise<PaginatedResponse<ClassificationSemanticRow>> {
  const query = filter.q?.trim()
  if (!query) {
    throw new Error('语义搜索需要输入技术描述或关键词')
  }

  const type: ClassificationType = filter.type === 'cpc' ? 'cpc' : 'ipc'
  const normalizedLimit = Math.min(
    Math.max(1, Math.trunc(limit) || 20),
    MAX_SEMANTIC_LIMIT,
  )

  const modelKey = getVectorModelKey()
  if (!modelKey) {
    throw new Error(
      '未配置 embedding 模型或地址（OPENAI_EMBEDDING_MODEL / OPENAI_EMBEDDING_BASE_URL），无法定位向量',
    )
  }

  const client = await getRedisClient()
  const vectorKey = getVectorKey(type)
  const catalog = await readVectorCatalog(client, type, modelKey)
  if (catalog.length === 0) {
    throw new Error(`${type.toUpperCase()} 字典为空，无法定位向量`)
  }

  const model = getEmbeddingModel()
  const queryValues = await getEmbedding(query, {
    model,
    timeout: getQueryTimeoutMs(),
    maxRetries: 1,
  })
  const queryVector = parseUnitVector(JSON.stringify(queryValues))
  if (!queryVector) {
    throw new Error(`embedding 服务返回的查询向量无效（模型 ${model}）`)
  }

  const totalBytes = catalog.length * queryVector.length * 4
  const canCache =
    getCacheTtlMs() > 0 && totalBytes > 0 && totalBytes <= getMaxCacheBytes()

  const ranked = canCache
    ? rankFromIndex(
        await getVectorIndex(client, vectorKey, catalog),
        queryVector,
        normalizedLimit,
      )
    : await rankByStreaming(
        client,
        vectorKey,
        catalog,
        queryVector,
        normalizedLimit,
      )

  if (ranked.length === 0) {
    return {
      items: [],
      total: 0,
      page: 1,
      limit: normalizedLimit,
      total_pages: 0,
    }
  }

  const { parseJsonToRow } = await import('./redis-classifications')
  const rowsRaw = await client.hmget(
    getRowsKey(type),
    ...ranked.map((entry) => entry.code),
  )

  const locale = getEmbeddingLocale()
  const items: ClassificationSemanticRow[] = []

  ranked.forEach((entry, index) => {
    const raw = rowsRaw[index]
    if (!raw) return
    const row = parseJsonToRow(raw)
    if (!row) return

    items.push({
      ...row,
      similarity: entry.similarity,
      similarity_percent: `${(entry.similarity * 100).toFixed(1)}%`,
      embedding_model: model,
      embedding_locale: locale,
      embedding_dimensions: queryVector.length,
      content_hash: '',
    })
  })

  return {
    items,
    total: items.length,
    page: 1,
    limit: normalizedLimit,
    total_pages: items.length > 0 ? 1 : 0,
  }
}
