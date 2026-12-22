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
): AsyncGenerator<ImportRecord> {
  const child = spawn(
    python,
    [
      path.resolve('features/historical-import/image_stream.py'),
      directory,
      String(offset),
    ],
    {
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null))
    child.once('close', resolve)
  })
  child.stderr.resume()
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
      if (record.error || !record.publication || ++count > total)
        throw new Error('PDF 来源已变化或提取结果异常，请检查来源并新建任务')
      if (count === total || count % 10 === 0 || Date.now() - last > 2000) {
        await update(
          `附图检查与提取 ${count}/${total}，当前 ${record.publication}`,
        )
        last = Date.now()
      }
      yield record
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
