import { access, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { hasMetadataScan } from './resume-checkpoint.ts'

const files = [
  'index.sqlite',
  'index.sqlite-journal',
  'index.sqlite-wal',
  'index.sqlite-shm',
  'metadata-scan.checkpoint',
  'join.duckdb',
  'join.duckdb.wal',
  'requested.duckdb',
  'requested.duckdb.wal',
  'records.jsonl',
  'requested.jsonl',
  'database-records.jsonl',
]

export async function cleanupIntermediates(
  directory: string,
  status: string,
  previewExpiresAt?: number,
) {
  if (!['completed', 'failed', 'cancelled'].includes(status)) return
  try {
    await access(path.resolve('data/historical-import-migration.lock'))
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const preservePreview = status === 'completed' && (previewExpiresAt ?? 0) > Date.now()
  if (status === 'completed' && previewExpiresAt && !preservePreview)
    await rm(path.join(directory, 'records.jsonl'), { force: true })
  const marker = path.join(directory, `intermediate-cleanup-${status}.json`)
  try {
    await access(marker)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const preserveScan =
    status !== 'completed' && (await hasMetadataScan(directory))
  const errors: string[] = []
  for (const file of files) {
    if (file === 'records.jsonl' && (status !== 'completed' || preservePreview)) continue
    if (
      preserveScan &&
      (file.startsWith('index.sqlite') || file === 'metadata-scan.checkpoint')
    )
      continue
    try {
      await rm(path.join(directory, file), { force: true })
    } catch {
      errors.push(file)
    }
  }
  // Extracted PDFs are a disposable cache; final images/manifests remain intact.
  try {
    const root = await realpath(directory)
    const unpacked = await realpath(path.join(directory, 'unpacked'))
    const relative = path.relative(root, unpacked)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('解包缓存路径越界')
    await rm(unpacked, { recursive: true, force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      errors.push('unpacked')
  }
  if (status === 'completed' && !errors.length) {
    try {
      const root = await realpath(directory)
      const index = await realpath(path.join(directory, 'image-index'))
      if (path.relative(root, index) !== 'image-index')
        throw new Error('附图索引路径异常')
      await rm(index, { recursive: true, force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        errors.push('image-index')
    }
  }
  if (errors.length) throw new Error(`中间文件清理未完成：${errors.join('、')}`)
  await writeFile(
    marker,
    JSON.stringify({
      completedAt: new Date().toISOString(),
      files,
      reportsAndImagesPreserved: true,
    }),
    'utf8',
  )
}
