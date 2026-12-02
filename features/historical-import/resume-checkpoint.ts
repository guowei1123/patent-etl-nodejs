import { createHash } from 'node:crypto'
import { copyFile, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { SavedImportConfig } from './model.ts'

export const metadataPreviewLifetime = 24 * 60 * 60 * 1000

type PreparedCheckpoint = {
  config: SavedImportConfig
  size: number
  mtime: number
  sourceFingerprint?: string
}

async function readPrepared(directory: string): Promise<PreparedCheckpoint> {
  return JSON.parse(await readFile(path.join(directory, 'prepared.json'), 'utf8'))
}

export async function savePrepared(
  directory: string,
  config: SavedImportConfig,
  sourceFingerprint?: string,
) {
  const info = await stat(path.join(directory, 'records.jsonl'))
  await writeFile(
    path.join(directory, 'prepared.json'),
    JSON.stringify({
      config,
      size: info.size,
      mtime: info.mtimeMs,
      sourceFingerprint,
    }),
    'utf8',
  )
}
export async function hasPrepared(
  directory: string,
  config: SavedImportConfig,
) {
  try {
    const saved = await readPrepared(directory)
    const info = await stat(path.join(directory, 'records.jsonl'))
    return (
      JSON.stringify(saved.config) === JSON.stringify(config) &&
      saved.size === info.size &&
      saved.mtime === info.mtimeMs
    )
  } catch {
    return false
  }
}

export async function metadataSourceFingerprint(source: string) {
  const directory = (await stat(source)).isDirectory()
  const candidates = directory
    ? (await readdir(source, { recursive: true, withFileTypes: true }))
        .filter(
          (entry) =>
            (entry.isFile() || entry.isSymbolicLink()) &&
            /[.]xlsx$/i.test(entry.name) &&
            !entry.name.startsWith('~$'),
        )
        .map((entry) => path.join(entry.parentPath, entry.name))
    : [source]
  const files = []
  for (const file of candidates.sort()) {
    const info = await stat(file, { bigint: true })
    if (info.isFile())
      files.push([
        file,
        String(info.size),
        String(info.mtimeNs),
        String(info.ctimeNs),
      ])
  }
  return createHash('sha256').update(JSON.stringify(files)).digest('hex')
}

export async function reuseMetadataPreview(
  previewDirectory: string,
  targetDirectory: string,
  config: SavedImportConfig,
) {
  try {
    const saved = await readPrepared(previewDirectory)
    if (
      !saved.sourceFingerprint ||
      !(await hasPrepared(previewDirectory, config)) ||
      (await metadataSourceFingerprint(config.excelPath)) !== saved.sourceFingerprint
    )
      return false

    await copyFile(
      path.join(previewDirectory, 'records.jsonl'),
      path.join(targetDirectory, 'records.jsonl'),
    )
    await copyFile(
      path.join(previewDirectory, 'source-errors.jsonl'),
      path.join(targetDirectory, 'source-errors.jsonl'),
    )
    if (
      (await stat(path.join(targetDirectory, 'records.jsonl'))).size !== saved.size ||
      !(await hasPrepared(previewDirectory, config)) ||
      (await metadataSourceFingerprint(config.excelPath)) !== saved.sourceFingerprint
    )
      return false

    await savePrepared(targetDirectory, config)
    return true
  } catch {
    // Any invalid or missing cache leaves normal source preparation available.
    return false
  }
}

export async function hasMetadataScan(directory: string) {
  try {
    const marker = await stat(path.join(directory, 'metadata-scan.checkpoint'))
    const database = await stat(path.join(directory, 'index.sqlite'))
    return marker.isFile() && database.isFile()
  } catch {
    return false
  }
}
