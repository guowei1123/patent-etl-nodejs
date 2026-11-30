import { access, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const files = [
  'index.sqlite',
  'index.sqlite-journal',
  'index.sqlite-wal',
  'index.sqlite-shm',
  'join.duckdb',
  'join.duckdb.wal',
  'requested.duckdb',
  'requested.duckdb.wal',
  'records.jsonl',
  'requested.jsonl',
  'database-records.jsonl',
]

export async function cleanupIntermediates(directory: string, status: string) {
  if (!['completed', 'failed', 'cancelled'].includes(status)) return
  try {
    await access(path.resolve('data/historical-import-migration.lock'))
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const marker = path.join(directory, `intermediate-cleanup-${status}.json`)
  try {
    await access(marker)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const errors: string[] = []
  for (const file of files) {
    if (status !== 'completed' && file === 'records.jsonl') continue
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
