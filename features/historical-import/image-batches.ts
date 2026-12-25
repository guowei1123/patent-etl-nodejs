import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import type pg from 'pg'
import { checkCancellation, stopPreparation } from './cancellation.ts'
import { parseJsonLines } from './json-lines.ts'
import type { MetadataOutcome, PublishResult } from './metadata-chunks.ts'
import type { ImportRecord } from './model.ts'

export const imageBatchSize = 500

export async function* extractedImages(
  python: string,
  directory: string,
  offset: number,
  total: number,
  update: (message: string) => Promise<void>,
  committed: Set<string>,
): AsyncGenerator<ImportRecord> {
  const child = spawn(
    python,
    [
      path.resolve('features/historical-import/image_stream.py'),
      directory,
      String(offset),
      '--cache-protocol',
      '--index-progress',
    ],
    {
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null))
    child.once('close', resolve)
  })
  child.stderr.resume()
  child.stdin.on('error', () => stopPreparation(child))
  child.stdout.setEncoding('utf8')
  let count = offset
  let last = 0
  const timer = setInterval(() => {
    void checkCancellation(directory).catch(() => stopPreparation(child))
  }, 1000)
  try {
    for await (const record of parseJsonLines(
      child.stdout as AsyncIterable<string>,
    )) {
      await checkCancellation(directory)
      if (typeof record.indexProgress === 'string') {
        await update(record.indexProgress)
        continue
      }
      if (record.cacheStart) {
        await update('正在分批缓存并提取 PDF，上传时将提前提取下一批…')
        continue
      }
      if (record.error === 'space')
        throw new Error('附图缓存空间不足，请释放空间或切换直读后继续')
      if (record.error === 'io')
        throw new Error('附图读写失败，请检查来源、缓存目录和磁盘权限')
      if (record.error || !record.publication || ++count > total)
        throw new Error('PDF 来源已变化或提取结果异常，请检查来源并新建任务')
      if (count === total || count % 10 === 0 || Date.now() - last > 2000) {
        await update(
          `附图检查与提取 ${count}/${total}，当前 ${record.publication}`,
        )
        last = Date.now()
      }
      yield record
      // The consumer flushes the transaction and progress before requesting the next row.
      if (record._cacheEnd) {
        child.stdin.write(JSON.stringify([...committed]) + '\n')
        committed.clear()
      }
    }
    const code = await closed
    await checkCancellation(directory)
    if (code !== 0 || count !== total)
      throw new Error('附图提取中断，请检查压缩包、可用内存及 OCR 依赖后继续')
  } finally {
    clearInterval(timer)
    if (child.exitCode === null) stopPreparation(child)
    await closed
  }
}

export async function publishImageBatch(
  pool: pg.Pool,
  records: ImportRecord[],
  publish: (
    record: ImportRecord,
    client: pg.PoolClient,
    affected: Set<string>,
  ) => Promise<PublishResult>,
  deferred: Set<string>,
  check: () => Promise<void>,
  update: (count: number) => Promise<void>,
) {
  await check()
  const client = await pool.connect()
  const affected = new Set<string>()
  const results: MetadataOutcome[] = []
  let last = 0
  try {
    await client.query('BEGIN')
    for (const record of records) {
      await check()
      if (Date.now() - last > 2000) {
        await update(results.length)
        last = Date.now()
      }
      if (record.status === 'blocked') results.push({ record })
      else {
        try {
          results.push({
            record,
            result: await publish(record, client, affected),
          })
        } catch (error) {
          // publishRecord rolls this publication back to its savepoint.
          // Do not checkpoint outages or a broken transaction as completed rows.
          if ((error as NodeJS.ErrnoException)?.code) throw error
          results.push({ record, error })
        }
      }
    }
    const commit = await client.query('COMMIT')
    if (commit.command !== 'COMMIT') throw new Error('附图批次未提交')
    for (const batch of affected) deferred.add(batch)
    return results
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export async function clearImageCache(directory: string, publication: string) {
  if (!/^CN\d{7,12}[ABCUY]\d?$/.test(publication)) return
  await rm(path.join(directory, 'images', publication), {
    recursive: true,
    force: true,
  })
}
