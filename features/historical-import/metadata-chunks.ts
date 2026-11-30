import type { ImportRecord } from './model.ts'

export type PublishResult = { skipped: boolean; removed: number }
export type MetadataOutcome = {
  record: ImportRecord
  result?: PublishResult
  error?: unknown
}

// Split only after the failed batch has rolled back. Preserve source order for grant cleanup.
export async function publishMetadataChunks(
  records: ImportRecord[],
  batch: (records: ImportRecord[]) => Promise<PublishResult[]>,
  individual: (record: ImportRecord) => Promise<PublishResult>,
  checkCancellation: () => Promise<void>,
): Promise<MetadataOutcome[]> {
  await checkCancellation()
  const ready = records.filter((r) => r.status === 'ready')
  if (!ready.length) return records.map((record) => ({ record }))
  try {
    const results = await batch(ready)
    let index = 0
    return records.map((record) => ({
      record,
      result: record.status === 'ready' ? results[index++] : undefined,
    }))
  } catch (error) {
    // Availability/permission failures are not bad input rows; do not fan out retries.
    const code = (error as { code?: string })?.code || ''
    if (
      /^(08|28|53|57|58)/.test(code) ||
      ['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET'].includes(code)
    )
      throw error
    await checkCancellation()
    if (records.length > 1) {
      const mid = Math.floor(records.length / 2)
      return [
        ...(await publishMetadataChunks(
          records.slice(0, mid),
          batch,
          individual,
          checkCancellation,
        )),
        ...(await publishMetadataChunks(
          records.slice(mid),
          batch,
          individual,
          checkCancellation,
        )),
      ]
    }
    try {
      return [{ record: records[0], result: await individual(records[0]) }]
    } catch (error) {
      return [{ record: records[0], error }]
    }
  }
}

export async function* metadataBatches(
  records: AsyncIterable<ImportRecord>,
  publish: (records: ImportRecord[]) => Promise<MetadataOutcome[]>,
  size = 500,
) {
  let pending: ImportRecord[] = []
  for await (const record of records) {
    pending.push(record)
    if (pending.length >= size) {
      yield* await publish(pending)
      pending = []
    }
  }
  if (pending.length) yield* await publish(pending)
}
