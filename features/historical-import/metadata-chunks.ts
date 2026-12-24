import type { ImportRecord } from './model.ts'

export type PublishResult = { skipped: boolean; removed: number }
export type MetadataOutcome = {
  record: ImportRecord
  result?: PublishResult
  error?: unknown
}

// Split unexpected batch failures only after rollback. Null results have had no write.
export async function* publishMetadataChunks(
  records: ImportRecord[],
  batch: (records: ImportRecord[]) => Promise<(PublishResult | null)[]>,
  individual: (record: ImportRecord) => Promise<PublishResult>,
  checkCancellation: () => Promise<void>,
): AsyncGenerator<MetadataOutcome> {
  await checkCancellation()
  const ready = records.filter((r) => r.status === 'ready')
  if (!ready.length) {
    for (const record of records) yield { record }
    return
  }
  async function publishOne(record: ImportRecord): Promise<MetadataOutcome> {
    try {
      return { record, result: await individual(record) }
    } catch (error) {
      return { record, error }
    }
  }

  let results: (PublishResult | null)[]
  try {
    results = await batch(ready)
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
      yield* publishMetadataChunks(
        records.slice(0, mid), batch, individual, checkCancellation,
      )
      yield* publishMetadataChunks(
        records.slice(mid), batch, individual, checkCancellation,
      )
      return
    }
    yield await publishOne(records[0])
    return
  }
  const lastResolved = results.findLastIndex((result) => result !== null)
  let index = 0
  for (const record of records) {
    if (record.status !== 'ready') {
      yield { record }
      continue
    }
    const result = results[index]
    if (result) yield { record, result }
    else {
      // Finish reporting already committed rows in source order before honoring a stop.
      if (index > lastResolved) await checkCancellation()
      yield await publishOne(record)
    }
    index++
  }
}

export async function* metadataBatches(
  records: AsyncIterable<ImportRecord>,
  publish: (records: ImportRecord[]) => AsyncIterable<MetadataOutcome> | Promise<MetadataOutcome[]>,
  size = 500,
  endBatch?: (record: ImportRecord) => boolean,
) {
  let pending: ImportRecord[] = []
  for await (const record of records) {
    pending.push(record)
    if (pending.length >= size || endBatch?.(record)) {
      yield* await publish(pending)
      pending = []
    }
  }
  if (pending.length) yield* await publish(pending)
}
