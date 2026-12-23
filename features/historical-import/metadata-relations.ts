import type pg from 'pg'
import { ipcNorm } from './extra-metadata.ts'
import type { ImportRecord } from './model.ts'

function names(value: string) {
  return [
    ...new Set(
      value
        .split(/[;；\n]/)
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ]
}

// Caller holds the publication advisory lock in the per-patent transaction.
// Read existing links once, rather than probing disk for every input name/code.
export async function writeMetadataRelations(
  client: Pick<pg.PoolClient, 'query'>,
  patentId: string,
  record: Pick<ImportRecord, 'applicant' | 'inventor' | 'ipc'>,
  isNewPatent = false,
) {
  for (const [table, value] of [
    ['patent_applicant', record.applicant],
    ['patent_inventor', record.inventor],
  ] as const) {
    const values = names(value)
    if (!values.length) continue
    await client.query(
      isNewPatent
        ? `INSERT INTO cnipa.${table}(patent_id,name)
      SELECT $1,item.name FROM unnest($2::text[]) AS item(name)`
        : `WITH existing AS MATERIALIZED (
      SELECT name FROM cnipa.${table} WHERE patent_id=$1
    ) INSERT INTO cnipa.${table}(patent_id,name)
      SELECT $1,item.name FROM unnest($2::text[]) AS item(name)
      WHERE NOT EXISTS(SELECT 1 FROM existing WHERE existing.name=item.name)`,
      [patentId, values],
    )
  }
  const codes = new Map<string, string>()
  for (const code of names(record.ipc)) {
    const normalized = ipcNorm(code)
    if (!codes.has(normalized)) codes.set(normalized, code)
  }
  if (codes.size)
    await client.query(
      isNewPatent
        ? `INSERT INTO cnipa.patent_ipc(patent_id,ipc_code,code_norm)
      SELECT $1,item.code,item.norm FROM unnest($2::text[],$3::text[]) AS item(code,norm)`
        : `WITH existing AS MATERIALIZED (
      SELECT code_norm FROM cnipa.patent_ipc WHERE patent_id=$1
    ) INSERT INTO cnipa.patent_ipc(patent_id,ipc_code,code_norm)
      SELECT $1,item.code,item.norm
      FROM unnest($2::text[],$3::text[]) AS item(code,norm)
      WHERE NOT EXISTS(SELECT 1 FROM existing WHERE existing.code_norm=item.norm)`,
      [patentId, [...codes.values()], [...codes.keys()]],
    )
}
