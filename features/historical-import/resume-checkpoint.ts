import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { SavedImportConfig } from './model.ts'

export async function savePrepared(
  directory: string,
  config: SavedImportConfig,
) {
  const info = await stat(path.join(directory, 'records.jsonl'))
  await writeFile(
    path.join(directory, 'prepared.json'),
    JSON.stringify({ config, size: info.size, mtime: info.mtimeMs }),
    'utf8',
  )
}
export async function hasPrepared(
  directory: string,
  config: SavedImportConfig,
) {
  try {
    const saved = JSON.parse(
      await readFile(path.join(directory, 'prepared.json'), 'utf8'),
    )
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
