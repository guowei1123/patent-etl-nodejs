import { appendFile } from 'node:fs/promises'
import path from 'node:path'

// Batch report writes; database transactions remain per publication.
export function createProgressWriter(
  directory: string,
  save: () => Promise<void>,
) {
  let pending: string[] = []
  let lastSaved = Date.now()
  return {
    add(record: unknown) {
      pending.push(JSON.stringify(record) + '\n')
    },
    async flush(force = false, saveState = true) {
      if (!pending.length) return
      if (!force && pending.length < 100 && Date.now() - lastSaved < 500) return
      await appendFile(path.join(directory, 'results.jsonl'), pending.join(''))
      pending = []
      if (saveState) await save()
      lastSaved = Date.now()
    },
  }
}
