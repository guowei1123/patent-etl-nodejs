import { createReadStream } from 'node:fs'
import { appendFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import pg from 'pg'
import { getJob, saveJob, jobDirectory, pythonPath } from './jobs.ts'
import {
  setupHistorySchema,
  publishRecord,
  refreshHistoryBatchCounts,
} from './publish.ts'
import { isOssConfigured, putPatentImage } from '../../lib/oss-client.ts'
import type { HistoryJob, ImportRecord } from './model.ts'
import { snapshotRequested } from './database-snapshot.ts'
import { parseJsonLines } from './json-lines.ts'
import { createProgressWriter } from './progress-writer.ts'
import { publishMetadataBatch } from './metadata-batch.ts'
import {
  metadataBatches,
  publishMetadataChunks,
  type MetadataOutcome,
} from './metadata-chunks.ts'
import { cleanupIntermediates } from './intermediate-cleanup.ts'
import { hasPrepared, savePrepared } from './resume-checkpoint.ts'
import {
  cancellationRequested,
  checkCancellation,
  JobCancelledError,
  stopPreparation,
} from './cancellation.ts'

const id = process.argv[2]
const job: HistoryJob = await getJob(id)
const directory = jobDirectory(id)
const progressWriter = createProgressWriter(directory, () => saveJob(job))
const deferredBatches = new Set<string>()
let lastBatchRefresh = Date.now()
async function refreshBatches(force = false) {
  if (
    !deferredBatches.size ||
    (!force &&
      job.processed % 100 !== 0 &&
      Date.now() - lastBatchRefresh < 5000)
  )
    return
  await refreshHistoryBatchCounts(pool, [...deferredBatches])
  deferredBatches.clear()
  lastBatchRefresh = Date.now()
}
const pool = new pg.Pool(
  process.env.DATABASE_URL
    ? {
        connectionString: process.env.DATABASE_URL,
        connectionTimeoutMillis: 10000,
      }
    : {
        host: process.env.CNIPA_PG_HOST,
        port: Number(process.env.CNIPA_PG_PORT || 5432),
        database: process.env.CNIPA_PG_DB,
        user: process.env.CNIPA_PG_USER,
        password: process.env.CNIPA_PG_PASSWORD,
        connectionTimeoutMillis: 10000,
      },
)
class PreparationSourceError extends Error {}

async function runPreparation(keys = false) {
  await checkCancellation(directory)
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      pythonPath(),
      [
        path.resolve('features/historical-import/prepare.py'),
        '--config',
        path.join(directory, 'config.json'),
        '--output',
        directory,
        ...(keys ? ['--keys'] : []),
      ],
      {
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let updates = Promise.resolve()
    let sourceError = ''
    let stopping = false
    const cancellationTimer = setInterval(() => {
      void cancellationRequested(directory)
        .then((requested) => {
          if (requested && !stopping) {
            stopping = true
            stopPreparation(child)
          }
        })
        .catch(reject)
    }, 500)
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      try {
        const item = JSON.parse(line)
        if (item.message) {
          job.message = String(item.message).slice(0, 240)
          updates = updates.then(() => saveJob(job))
        }
        if (typeof item.sourceError === 'string')
          sourceError = item.sourceError.slice(0, 240)
        if (item.error) job.message = String(item.error).slice(0, 240)
      } catch {
        /* OCR library diagnostics are not job messages. */
      }
    })
    child.stderr.resume()
    child.on('error', () => {
      clearInterval(cancellationTimer)
      reject(new Error('无法启动 Python 环境'))
    })
    child.on('close', (code) => {
      clearInterval(cancellationTimer)
      updates
        .then(() => {
          if (stopping) reject(new JobCancelledError())
          else if (code === 0) resolve()
          else if (sourceError) reject(new PreparationSourceError(sourceError))
          else
            reject(new Error('来源关联失败，请检查路径、列映射和 Python 依赖'))
        })
        .catch(reject)
    })
  })
}
try {
  await checkCancellation(directory)
  job.pid = process.pid
  job.cancellationSupported = true
  job.status = 'processing'
  job.message = '正在检查本阶段来源…'
  await saveJob(job)
  if (job.mode === 'import') {
    if (['all', 'images'].includes(job.config.stage) && !isOssConfigured())
      throw new Error('对象存储未配置')
    job.message = '正在初始化阶段记录与申请号归并索引…'
    await saveJob(job)
    await setupHistorySchema(pool)
  }
  const prepared = await hasPrepared(directory, job.config)
  if (!prepared) {
    if (['text', 'images'].includes(job.config.stage)) {
      await runPreparation(true)
      job.message = '正在按完整公开号分批匹配已有记录，准备待补齐文献…'
      await saveJob(job)
      await snapshotRequested(pool, directory, job.config, () =>
        checkCancellation(directory),
      )
    }
    await runPreparation()
    if (['text', 'images'].includes(job.config.stage))
      await appendFile(
        path.join(directory, 'source-errors.jsonl'),
        await readFile(path.join(directory, 'database-errors.jsonl')),
      )
    await savePrepared(directory, job.config)
  }
  const resumeFrom = job.processed
  const records = parseJsonLines(
    createReadStream(path.join(directory, 'records.jsonl'), 'utf8'),
  )
  async function* remaining() {
    let position = 0
    for await (const record of records as AsyncIterable<ImportRecord>) {
      await checkCancellation(directory)
      if (position++ >= resumeFrom) yield record
    }
  }
  const individual = (record: ImportRecord) =>
    publishRecord(
      pool,
      record,
      job.config,
      id,
      putPatentImage,
      0,
      deferredBatches,
    )
  async function* ordinary(): AsyncGenerator<MetadataOutcome> {
    for await (const record of remaining()) yield { record }
  }
  const outcomes =
    job.mode === 'import' && job.config.stage === 'metadata'
      ? metadataBatches(remaining(), (rows) =>
          publishMetadataChunks(
            rows,
            (items) =>
              publishMetadataBatch(
                pool,
                items,
                job.config,
                id,
                deferredBatches,
              ),
            individual,
            () => checkCancellation(directory),
          ),
        )
      : ordinary()
  for await (const {
    record,
    result: bulkResult,
    error: bulkError,
  } of outcomes) {
    await checkCancellation(directory)
    job.summary.total++
    if (record.status === 'blocked') job.summary.blocked++
    else job.summary.ready++
    if (record.status === 'ready' && job.mode === 'import') {
      try {
        if (bulkError) throw bulkError
        const result = bulkResult || (await individual(record))
        if (result.skipped) job.summary.skipped++
        else job.summary.imported++
        job.summary.removedApplications += result.removed
      } catch (error) {
        job.summary.failed++
        record.status = 'blocked'
        const safeErrors = new Set([
          '同一公开号的申请号冲突，请核对基础信息',
          '数据库存在冲突的文献记录',
          '基础信息正在更新，请重新预览后重试',
          '公告日期超出原预览范围，请重新生成预览',
          '公开号与种类码不一致',
        ])
        record.reasons.push(
          error instanceof Error && safeErrors.has(error.message)
            ? error.message
            : '入库失败，请检查数据库、对象存储连接或冲突记录',
        )
      }
    }
    if (job.sample.length < 30)
      job.sample.push({ ...record, raw: {}, description: '', claims: '' })
    job.processed++
    job.message = `已检查 ${job.processed} 件文献，已导入 ${job.summary.imported} 件`
    progressWriter.add({
      publication: record.publication,
      status: record.status,
      metadataPending: !!record.metadataPending,
      reasons: record.reasons,
    })
    await progressWriter.flush()
    await refreshBatches()
  }
  await checkCancellation(directory)
  if (!job.summary.total)
    throw new Error('未找到可处理文献，请检查公开号、来源异常报告和日期范围')
  job.status = job.summary.failed ? 'failed' : 'completed'
  job.message =
    job.mode === 'preview'
      ? '预览完成，请检查待补齐项及来源错误报告。'
      : '导入结束，已保存本阶段数据；基础信息待补齐记录可在后续任务补入，校验异常记录未写入。'
} catch (error) {
  const cancelled =
    error instanceof JobCancelledError ||
    (await cancellationRequested(directory))
  job.status = cancelled ? 'cancelled' : 'failed'
  if (cancelled)
    job.message =
      '任务已取消，已入库数据保留。重新创建任务时会跳过内容一致的已入库记录。'
  else if (error instanceof PreparationSourceError) job.message = error.message
  else if (
    error instanceof Error &&
    /^预览数据第 \d+ 行格式错误，请重新生成预览$/.test(error.message)
  ) {
    job.message = error.message
  } else if (!job.message || !job.message.includes('错误'))
    job.message =
      error instanceof Error &&
      [
        '没有符合日期范围的文献，请检查列映射和日期',
        '未找到可处理文献，请检查公开号、来源异常报告和日期范围',
        '对象存储未配置',
        '数据库尚未初始化，请先打开专利数据页面',
        '无法启动 Python 环境',
        '来源关联失败，请检查路径、列映射和 Python 依赖',
      ].includes(error.message)
        ? error.message
        : '任务失败，请检查路径、字段映射、依赖与服务配置。'
} finally {
  try {
    try {
      await refreshBatches(true)
    } catch {
      if (job.status !== 'cancelled') job.status = 'failed'
      job.message = '已入库数据保留，但批次统计更新失败，请检查数据库后重试。'
    }
    await progressWriter.flush(true)
    await saveJob(job)
  } finally {
    await pool.end()
    await cleanupIntermediates(directory, job.status).catch((error) => {
      console.error(error instanceof Error ? error.message : '中间文件清理失败')
    })
  }
}
