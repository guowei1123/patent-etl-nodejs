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
import { clearImageCache, extractedImages, imageBatchSize, publishImageBatch } from './image-batches.ts'
import {
  metadataBatches,
  publishMetadataChunks,
  type MetadataOutcome,
} from './metadata-chunks.ts'
import { cleanupIntermediates } from './intermediate-cleanup.ts'
import {
  hasMetadataScan,
  hasPrepared,
  metadataPreviewLifetime,
  metadataSourceFingerprint,
  reuseMetadataPreview,
  savePrepared,
} from './resume-checkpoint.ts'
import {
  cancellationRequested,
  checkCancellation,
  JobCancelledError,
  stopPreparation,
} from './cancellation.ts'

const id = process.argv[2]
const job: HistoryJob = await getJob(id)
delete job.matchingOutputBytes
const directory = jobDirectory(id)
const checkpointExcel = job.mode === 'import' && job.config.stage === 'metadata'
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

function errorCode(value: unknown) {
  const code = typeof value === 'number' || typeof value === 'string' ? String(value) : ''
  return /^[A-Za-z0-9_-]{1,40}$/.test(code) ? code : ''
}

let phase = '初始化任务'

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
        ...(job.streamImages ? ['--image-plan'] : []),
        ...(checkpointExcel ? ['--checkpoint-excel'] : []),
      ],
      {
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    if (!checkpointExcel) child.stdin.end()
    let updates = Promise.resolve()
    let sourceError = ''
    let pythonError = ''
    let progressError: unknown
    let stopping = false
    const cancellationTimer = checkpointExcel ? undefined : setInterval(() => {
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
          if (checkpointExcel && Number.isSafeInteger(item.scannedRows))
            job.scannedRows = item.scannedRows
          if (Number.isSafeInteger(item.candidateTotal))
            job.candidateTotal = item.candidateTotal
          if (Number.isSafeInteger(item.requestedTotal))
            requestedTotal = item.requestedTotal
          if (item.preparationProgress)
            job.preparationProgress = item.preparationProgress
          updates = updates.then(() => saveJob(job)).catch((error) => {
            progressError ??= error
          })
        }
        if (typeof item.sourceError === 'string')
          sourceError = item.sourceError.slice(0, 240)
        pythonError = [errorCode(item.errorType), errorCode(item.errorCode)].filter(Boolean).join(' / ') || pythonError
      } catch {
        /* OCR library diagnostics are not job messages. */
      }
    })
    child.stderr.resume()
    child.on('error', () => {
      clearInterval(cancellationTimer)
      reject(new Error('无法启动 Python 环境'))
    })
    child.on('close', (code, signal) => {
      clearInterval(cancellationTimer)
      updates
        .then(() => {
          if (stopping || (checkpointExcel && code === 2)) reject(new JobCancelledError())
          else if (progressError) reject(progressError)
          else if (code === 0) resolve()
          else if (sourceError) reject(new PreparationSourceError(sourceError))
          else {
            const detail = pythonError || errorCode(signal) || errorCode(code)
            reject(new PreparationSourceError(
              detail ? `${phase}失败（${detail}）。` : `${phase}失败，请检查来源文件和 Python 环境。`,
            ))
          }
        })
        .catch(reject)
    })
  })
}
let requestedTotal = 0
try {
  await checkCancellation(directory)
  job.pid = process.pid
  job.cancellationSupported = true
  job.status = 'processing'
  delete job.preparationProgress
  job.message = '正在启动导入任务…'
  await saveJob(job)
  if (job.mode === 'import') {
    if (['all', 'images'].includes(job.config.stage) && !isOssConfigured())
      throw new Error('对象存储未配置')
    job.message = '正在初始化阶段记录与申请号归并索引…'
    await saveJob(job)
    await setupHistorySchema(pool)
  }
  let prepared = await hasPrepared(directory, job.config)
  if (!prepared && checkpointExcel && job.previewId && !job.processed) {
    const preview = await getJob(job.previewId).catch(() => undefined)
    if (
      preview?.mode === 'preview' &&
      preview.status === 'completed' &&
      (preview.previewExpiresAt ?? 0) > Date.now()
    ) {
      job.message = '正在核对并复用基础信息预览…'
      await saveJob(job)
      prepared = await reuseMetadataPreview(
        jobDirectory(preview.id),
        directory,
        job.config,
      )
      if (prepared)
        job.candidateTotal = preview.candidateTotal ?? preview.summary.total
    }
  }
  if (!prepared) {
    if (job.mode === 'import' && job.config.stage === 'images') {
      if (job.processed) throw new Error('附图处理清单已变化，请重新创建任务')
      job.streamImages = true
    }
    job.message = checkpointExcel && (await hasMetadataScan(directory))
      ? '正在恢复基础信息检查进度…'
      : '正在检查本阶段来源…'
    await saveJob(job)
    if (['text', 'images'].includes(job.config.stage)) {
      phase = '提取来源公开号'
      await runPreparation(true)
      phase = '匹配数据库公开号'
      job.message = job.config.stage === 'images' ? '正在一次性匹配本批专利主表，未命中附图将暂存…' : '正在按完整公开号分批匹配已有记录，准备待补齐文献…'
      if (job.config.stage === 'text' || job.streamImages)
        job.preparationProgress = { phase: 'match', completed: 0, total: requestedTotal }
      await saveJob(job)
      let lastMatchUpdate = 0
      await snapshotRequested(
        pool, directory, job.config, () => checkCancellation(directory),
        job.config.stage === 'text' || job.streamImages ? async (checked) => {
          if (checked !== requestedTotal && Date.now() - lastMatchUpdate < 1500) return
          lastMatchUpdate = Date.now()
          job.preparationProgress = { phase: 'match', completed: checked, total: requestedTotal }
          await saveJob(job)
        } : undefined,
        !!job.streamImages && job.mode === 'import',
      )
    }
    const previewSource =
      job.mode === 'preview' && job.config.stage === 'metadata'
        ? await metadataSourceFingerprint(job.config.excelPath).catch(() => undefined)
        : undefined
    phase = job.config.stage === 'text' ? '读取并整理正文' : '整理来源数据'
    await runPreparation()
    phase = '保存校验结果和恢复进度'
    if (['text', 'images'].includes(job.config.stage))
      await appendFile(
        path.join(directory, 'source-errors.jsonl'),
        await readFile(path.join(directory, 'database-errors.jsonl')),
      )
    const cachePreview =
      previewSource &&
      previewSource ===
        (await metadataSourceFingerprint(job.config.excelPath).catch(() => undefined))
    await savePrepared(
      directory,
      job.config,
      cachePreview ? previewSource : undefined,
    )
    if (cachePreview) job.previewExpiresAt = Date.now() + metadataPreviewLifetime
  }
  delete job.preparationProgress
  phase = job.mode === 'import' ? '写入数据库' : '生成预览'
  if (job.mode === 'import') {
    job.message = `正在入库，已处理 ${job.processed} 件文献…`
    await saveJob(job)
  }
  const resumeFrom = job.processed
  async function* remaining() {
    const records = parseJsonLines(
      createReadStream(path.join(directory, 'records.jsonl'), 'utf8'),
    )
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
  async function* streamBatches() {
    const update = async (message: string) => {
      job.message = message
      await saveJob(job)
    }
    phase = '分批提取并导入附图'
    await update(`正在核对 PDF 来源，已处理 ${job.processed} 件…`)
    const committed = new Set<string>()
    const source = extractedImages(pythonPath(), directory, resumeFrom, job.candidateTotal!, update, committed)
    yield* metadataBatches(source, async (rows) => {
      const outcomes = await publishImageBatch(
        pool, rows,
        (record, client, affected) =>
          publishRecord(pool, record, job.config, id, putPatentImage, 0, affected, client),
        deferredBatches,
        () => checkCancellation(directory),
        (n) => update(`正在上传附图并入库，本批 ${n}/${rows.length}，已提交处理进度 ${job.processed} 件`),
      )
      if (rows.at(-1)?._cacheEnd) {
        for (const { record, result } of outcomes)
          if (result && !result.skipped) committed.add(record.publication)
      }
      return outcomes
    }, imageBatchSize, (record) => !!record._cacheEnd)
  }
  const outcomes = job.streamImages ? streamBatches() :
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
  const cleanupAfterFlush: string[] = []
  for await (const {
    record,
    result: bulkResult,
    error: bulkError,
  } of outcomes) {
    // The iterator checks before submitting work. Record every committed outcome.
    job.summary.total++
    if (record.status === 'blocked') job.summary.blocked++
    else job.summary.ready++
    if (record.status === 'ready' && job.mode === 'import') {
      try {
        if (bulkError) throw bulkError
        const result = bulkResult || (await individual(record))
        if (record.pendingMapping)
          job.summary.pendingMapping = (job.summary.pendingMapping || 0) + 1
        else if (result.skipped) job.summary.skipped++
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
          '权利要求编号无法确认，已保留原明细，请核对来源',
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
      pendingMapping: !!record.pendingMapping,
      reasons: record.reasons,
    })
    if (job.streamImages) {
      if (job.processed > 30 && bulkResult && record.pdfManifest)
        cleanupAfterFlush.push(record.publication)
      if (record._cacheEnd || (job.processed - resumeFrom) % imageBatchSize === 0 || job.processed === job.candidateTotal) {
        await progressWriter.flush(true)
        while (cleanupAfterFlush.length) {
          await Promise.all(cleanupAfterFlush.splice(0, 8).map((publication) =>
            clearImageCache(directory, publication).catch(() => {
              console.warn('本批附图缓存清理失败', publication)
            })))
        }
        await refreshBatches(true)
      }
    } else {
      await progressWriter.flush()
      await refreshBatches()
    }
  }
  await checkCancellation(directory)
  if (!job.summary.total)
    throw new Error('未找到可处理文献，请检查公开号、来源异常报告和日期范围')
  job.status = job.summary.failed ? 'failed' : 'completed'
  job.message =
    job.mode === 'preview'
      ? '预览完成，请检查待补齐项及来源错误报告。'
      : job.summary.pendingMapping
        ? `导入结束，${job.summary.pendingMapping} 件文献的附图已暂存。请在专利主表到位后运行附图关联工具。`
      : '导入结束，已保存本阶段数据；基础信息待补齐记录可在后续任务补入，校验异常记录未写入。'
} catch (error) {
  const cancelled =
    error instanceof JobCancelledError ||
    (await cancellationRequested(directory).catch(() => false))
  const code = errorCode((error as NodeJS.ErrnoException | null)?.code)
  job.status = cancelled ? 'cancelled' : 'failed'
  if (cancelled) {
    if (job.mode === 'preview') job.message = '预览已取消。'
    else if (job.processed)
      job.message = `任务已停止，已保存 ${job.processed} 件文献的处理进度。`
    else if (job.scannedRows !== undefined)
      job.message = `任务已停止，基础信息已检查 ${job.scannedRows} 行。`
    else job.message = '任务已停止，已入库数据保留。'
  } else if (error instanceof PreparationSourceError) job.message = error.message
  else if (code === 'ENOSPC' || code === '53100')
    job.message = `${phase}失败（${code}），请检查任务目录或数据库所在磁盘的可用空间。`
  else if (code) job.message = `${phase}失败（${code}）。`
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
        '附图处理清单已变化，请重新创建任务',
        'PDF 来源已变化或提取结果异常，请检查来源并新建任务',
        '附图提取中断，请检查压缩包、可用内存及 OCR 依赖后继续',
        '附图缓存空间不足，请释放空间或切换直读后继续',
        '附图读写失败，请检查来源、缓存目录和磁盘权限',
      ].includes(error.message)
        ? error.message
        : `${phase}失败，请检查来源文件、任务目录和数据库连接。`
} finally {
  try {
    try {
      await refreshBatches(true)
    } catch {
      if (job.status !== 'cancelled') job.status = 'failed'
      job.message = '已入库数据保留，但批次统计更新失败，请检查数据库后重试。'
    }
    await progressWriter.flush(true, false)
    await saveJob(job)
    await cleanupIntermediates(directory, job.status, job.previewExpiresAt).catch((error) => {
      console.error(error instanceof Error ? error.message : '中间文件清理失败')
    })
  } finally {
    await pool.end()
  }
}
