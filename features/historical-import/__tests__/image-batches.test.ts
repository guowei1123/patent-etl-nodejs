import type pg from 'pg'
import { expect, it, vi } from 'vitest'
import { imageBatchSize, publishImageBatch } from '../image-batches'
import { metadataBatches } from '../metadata-chunks'
import type { ImportRecord } from '../model'

const row = { status: 'ready' } as ImportRecord
function database() {
  const queries: string[] = []
  const client = {
    query: async (sql: string) => {
      queries.push(sql)
      return { command: sql }
    },
    release: vi.fn(),
  }
  return {
    queries,
    client,
    pool: { connect: async () => client } as unknown as pg.Pool,
  }
}
const noop = async () => {}
const success = { skipped: false, removed: 0 }

it('缓存提前达到容量时先提交进度，再向上游请求下一批', async () => {
  const sizes: number[] = []
  async function* source() {
    yield row
    yield { ...row, _cacheEnd: true }
    expect(sizes).toEqual([2])
    yield { ...row, _cacheEnd: true }
  }
  for await (const item of metadataBatches(source(), async (rows) => {
    sizes.push(rows.length)
    return rows.map(record => ({ record }))
  }, imageBatchSize, record => !!record._cacheEnd)) {
    expect(item.record.status).toBe('ready')
  }
  expect(sizes).toEqual([2, 1])
})

it('501 件按 500 + 1 提交，提交前不报告成果', async () => {
  const { pool, queries, client } = database()
  async function* source() {
    for (let i = 0; i < 501; i++) yield row
  }
  let seen = 0
  for await (const item of metadataBatches(
    source(),
    (rows) =>
      publishImageBatch(pool, rows, async () => success, new Set(), noop, noop),
    imageBatchSize,
  )) {
    expect(item.result).toEqual(success)
    expect(queries.at(-1)).toBe('COMMIT')
    seen++
  }
  expect(seen).toBe(501)
  expect(queries).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT'])
  expect(client.release).toHaveBeenCalledTimes(2)
})
it('中途停止会回滚本批，不发布本批待刷新的批次号', async () => {
  const { pool, queries } = database()
  const deferred = new Set<string>()
  let calls = 0
  await expect(
    publishImageBatch(
      pool,
      [row, row],
      async (_, client, set) => {
        set.add('batch')
        return success
      },
      deferred,
      async () => {
        if (++calls === 3) throw Error('停止')
      },
      noop,
    ),
  ).rejects.toThrow('停止')
  expect(queries).toEqual(['BEGIN', 'ROLLBACK'])
  expect(deferred.size).toBe(0)
})
it('上传连接中断不会被当作已完成记录', async () => {
  const { pool, queries } = database()
  await expect(
    publishImageBatch(
      pool,
      [row],
      async () => {
        throw Object.assign(Error('offline'), { code: 'ECONNRESET' })
      },
      new Set(),
      noop,
      noop,
    ),
  ).rejects.toThrow('offline')
  expect(queries).toEqual(['BEGIN', 'ROLLBACK'])
})
