import { randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile,
  realpath,
  stat,
  access,
  rm,
} from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import type { HistoryJob, ImportConfig, SavedImportConfig } from './model.ts'
import { emptySummary } from './model.ts'
import { cancellationRequested, stopLegacyWorker } from './cancellation.ts'
import { cleanupIntermediates } from './intermediate-cleanup.ts'
import { hasMetadataScan, hasPrepared } from './resume-checkpoint.ts'

export const jobRoot = process.env.PATENT_D_IMPORT_ROOT
  ? path.resolve(process.env.PATENT_D_IMPORT_ROOT, 'historical-import')
  : path.resolve('data/historical-import')
export const pythonPath = () =>
  process.env.PDF_PYTHON ||
  path.resolve(
    '.venv-pdf',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
  )
export function jobDirectory(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('任务编号无效')
  return path.join(jobRoot, id)
}
export async function saveJob(job: HistoryJob) {
  const directory = jobDirectory(job.id)
  await mkdir(directory, { recursive: true })
  job.updatedAt = new Date().toISOString()
  const temporary = path.join(directory, `state-${randomUUID()}.part`)
  await writeFile(temporary, JSON.stringify(job), 'utf8')
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, path.join(directory, 'state.json'))
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // Windows readers and antivirus can briefly block replacement of state.json.
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(code || ''))
        throw error
      await delay(100 * (attempt + 1))
    }
  }
}
export async function getJob(id: string): Promise<HistoryJob> {
  const job: HistoryJob = JSON.parse(
    await readFile(path.join(jobDirectory(id), 'state.json'), 'utf8'),
  )
  const directory = jobDirectory(id)
  if (
    job.config?.stage === 'text' &&
    job.status === 'processing' &&
    !job.preparationProgress &&
    job.message.startsWith('正在按完整公开号分批匹配已有记录')
  ) {
    job.matchingOutputBytes = await stat(path.join(directory, 'database-records.jsonl'))
      .then((file) => file.size)
      .catch(() => undefined)
  }
  job.resumeAvailable =
    job.mode === 'import' &&
    job.status !== 'completed' &&
    ((await hasPrepared(directory, job.config)) ||
      (job.config?.stage === 'metadata' && job.processed === 0 &&
        ((await hasMetadataScan(directory)) || job.cancellationSupported === true)))
  if (
    ['pending', 'processing', 'cancelling'].includes(job.status) &&
    (await cancellationRequested(jobDirectory(id)))
  ) {
    job.status = 'cancelling'
    job.message = job.mode === 'import'
      ? '正在停止，等待当前操作结束并保存进度。'
      : '正在取消预览。'
  }
  return job
}
export async function cancelJob(id: string) {
  const job = await getJob(id)
  if (!['pending', 'processing', 'cancelling'].includes(job.status)) return job
  if (!job.cancellationSupported) {
    if (!job.pid) throw new Error('旧版任务缺少进程信息，请刷新页面核对状态')
    await stopLegacyWorker(id, job.pid)
    const stopped = await getJob(id)
    if (['completed', 'failed', 'cancelled'].includes(stopped.status))
      return stopped
    stopped.status = 'cancelled'
    stopped.message =
      '任务已取消，已提交的入库数据保留。重新创建任务时会跳过内容一致的已入库记录。'
    delete stopped.pid
    await saveJob(stopped)
    await cleanupIntermediates(jobDirectory(id), stopped.status).catch(() => {})
    return stopped
  }
  await writeFile(
    path.join(jobDirectory(id), 'cancel.json'),
    JSON.stringify({ requestedAt: new Date().toISOString() }),
    'utf8',
  )
  return getJob(id)
}
export async function listJobs() {
  await mkdir(jobRoot, { recursive: true })
  const entries = await readdir(jobRoot, { withFileTypes: true })
  const jobs: HistoryJob[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue
    try {
      const job = await getJob(entry.name)
      if (job.internalValidation) continue
      if (
        job.pid &&
        ['pending', 'processing', 'cancelling'].includes(job.status)
      ) {
        try {
          process.kill(job.pid, 0)
        } catch (error) {
          // A permission boundary does not mean the worker has exited.
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
            jobs.push(job)
            continue
          }
          const cancelled = job.status === 'cancelling'
          job.status = cancelled ? 'cancelled' : 'failed'
          job.message = cancelled
            ? (job.resumeAvailable ? '任务已停止，已保存可恢复的进度。' : '任务已停止，已入库数据保留。')
            : '后台进程已结束，请重新创建任务；已入库记录可在重试时复用。'
          await saveJob(job)
          if (!cancelled && job.resumeAvailable) {
            jobs.push(await resumeJob(job.id))
            continue
          }
        }
      }
      jobs.push(job)
      if (['completed', 'failed', 'cancelled'].includes(job.status))
        await cleanupIntermediates(
          jobDirectory(job.id), job.status, job.previewExpiresAt,
        ).catch(() => {})
    } catch {
      /* An incomplete state file never prevents listing other jobs. */
    }
  }
  return jobs
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 30)
}
export async function validateSources(config: ImportConfig) {
  for (const [key, extension] of [
    ['excelPath', '.xlsx'],
    ['descriptionPath', '.parquet'],
    ['claimsPath', '.parquet'],
    ['pdfPath', '.pdf'],
  ] as const) {
    if (config.stage === 'metadata' && key !== 'excelPath') continue
    if (
      config.stage === 'text' &&
      !['descriptionPath', 'claimsPath'].includes(key)
    )
      continue
    if (config.stage === 'images' && key !== 'pdfPath') continue
    const source = config[key]
    if (!source) continue
    if (!path.isAbsolute(source)) throw new Error('请填写服务器本机的绝对路径')
    let resolved: string
    try {
      resolved = await realpath(source)
    } catch {
      throw new Error(`来源路径不存在或不可读取：${key}`)
    }
    if (
      resolved.toLowerCase().includes(`${path.sep}.git${path.sep}`) ||
      path.basename(resolved).startsWith('.env')
    )
      throw new Error('不能将配置文件作为数据来源')
    if (process.env.HISTORICAL_IMPORT_SOURCE_ROOT) {
      const root = await realpath(process.env.HISTORICAL_IMPORT_SOURCE_ROOT)
      const relative = path.relative(root, resolved)
      if (
        relative === '..' ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      )
        throw new Error('数据来源超出允许目录')
    }
    const physicalJobRoot = await realpath(jobRoot).catch(() => jobRoot)
    const relativeOutput = path.relative(resolved, physicalJobRoot)
    if (
      !relativeOutput ||
      (!relativeOutput.startsWith('..') && !path.isAbsolute(relativeOutput))
    )
      throw new Error('来源目录不能包含任务输出目录')
    const info = await stat(resolved)
    if (
      !info.isDirectory() &&
      !(key === 'pdfPath'
        ? /\.(pdf|tar|tar\.gz|tgz|zip)$/i.test(resolved)
        : resolved.toLowerCase().endsWith(extension))
    )
      throw new Error(`文件格式不符合来源要求：${key}`)
    config[key] = resolved
  }
}
export async function createJob(
  config: SavedImportConfig,
  mode: HistoryJob['mode'],
  previewId?: string,
) {
  try {
    await access(path.resolve('data/historical-import-migration.lock'))
    throw new Error('历史任务目录正在迁移，请稍后创建任务')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await validateSources(config)
  const timestamp = new Date().toISOString()
  const job: HistoryJob = {
    id: randomUUID(),
    mode,
    status: 'pending',
    createdAt: timestamp,
    updatedAt: timestamp,
    message: '等待检查来源文件…',
    config,
    summary: emptySummary(),
    processed: 0,
    cancellationSupported: true,
    previewId,
    sample: [],
  }
  await saveJob(job)
  await writeFile(
    path.join(jobDirectory(job.id), 'config.json'),
    JSON.stringify(config),
    'utf8',
  )
  return launchJob(job)
}

async function launchJob(job: HistoryJob) {
  const child = spawn(
    process.execPath,
    [
      '--env-file-if-exists=.env',
      '--experimental-strip-types',
      path.resolve('features/historical-import/worker.ts'),
      job.id,
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, PYTHONUTF8: '1' },
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    },
  )
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  child.unref()
  // The worker owns subsequent state updates; do not overwrite its progress here.
  return job
}

export async function resumeJob(id: string) {
  const directory = jobDirectory(id)
  const lock = path.join(directory, 'resume.lock')
  await writeFile(lock, 'resuming', { flag: 'wx' })
  try {
    const job = await getJob(id)
    if (!['failed', 'cancelled'].includes(job.status))
      throw new Error('任务尚未结束，不能重复恢复')
    if (!job.resumeAvailable)
      throw new Error('没有完整的恢复检查点，请重新创建任务')
    await rm(path.join(directory, 'cancel.json'), { force: true })
    const results = await readFile(
      path.join(directory, 'results.jsonl'),
      'utf8',
    ).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return ''
    })
    await writeFile(
      path.join(directory, 'results.jsonl'),
      results.split('\n').slice(0, job.processed).filter(Boolean).join('\n') +
        (job.processed ? '\n' : ''),
      'utf8',
    )
    job.status = 'pending'
    job.message = job.processed
      ? `正在从第 ${job.processed + 1} 件文献继续导入…`
      : '正在恢复来源检查或入库进度…'
    delete job.pid
    await saveJob(job)
    return await launchJob(job)
  } finally {
    await rm(lock, { force: true })
  }
}
