import type pg from 'pg'
import { appendFile, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import type { ImportConfig, ImportRecord } from './model.ts'
import { applicationKey, documentNumbers } from './identity.ts'
import { parseJsonLines } from './json-lines.ts'

// 附图任务只做一次主表匹配，匹配结果写进可恢复清单。正文仍按小批读取。
export async function snapshotRequested(
  pool: pg.Pool,
  directory: string,
  config: ImportConfig,
  checkCancelled: () => Promise<void> = async () => {},
  report?: (checked: number) => Promise<void>,
  preservePng = false,
) {
  if (!['text', 'images'].includes(config.stage))
    throw new Error('本阶段不需要公开号匹配')
  const target = path.join(directory, 'database-records.jsonl')
  const errors = path.join(directory, 'database-errors.jsonl')
  await writeFile(target, '')
  await writeFile(errors, '')
  const requested = parseJsonLines(
    createReadStream(path.join(directory, 'requested.jsonl'), 'utf8'),
  ) as AsyncIterable<string>
  let chunk: string[] = []
  let checked = 0
  const images = config.stage === 'images'
  async function flush() {
    await checkCancelled()
    if (!chunk.length) return
    const retainFormat = images && preservePng
    const matched = `SELECT p.id,
      'CN' || regexp_replace(regexp_replace(upper(p.doc_number),'^CN',''),'[ABCUY][0-9]?$','') || p.kind AS publication,
      COALESCE(p.app_number,'') AS application,
      p.kind,COALESCE(p.pub_date,'') AS date,COALESCE(p.title,'') AS title,${images ? "''" : "COALESCE(p.abstract,'')"} AS abstract,
      COALESCE(p.grant_number,'') AS grant,COALESCE(p.grant_date,'')::text AS "grantDate"
      ${retainFormat ? `,EXISTS (
        SELECT 1 FROM cnipa.patent_image i WHERE i.patent_id=p.id
          AND i.source_section='PDF-history' AND i.file_name LIKE '%.png'
      ) AS "keepPng"` : ''}
      FROM cnipa.patent p WHERE p.kind ~ '^[ABCUY][0-9]?$'
      AND p.doc_number=ANY($1::text[])
      AND COALESCE(p.pub_country,'CN')='CN'`
    // 暂存图可能尚无专利主表记录，不能因切换编码丢失原 PNG 关联。
    const numbers = chunk.flatMap((pub) => images ? documentNumbers(pub) : documentNumbers(pub).slice(0, 3))
    const result = await pool.query<ImportRecord & { id: string; pendingPng?: string }>(
      retainFormat ? `SELECT m.*,h.publication AS "pendingPng" FROM (${matched}) m
        FULL JOIN (SELECT publication FROM cnipa.history_pending_image
          WHERE publication=ANY($2::text[]) AND position=0 AND link->>'file_name' LIKE '%.png') h
        ON h.publication=m.publication` : matched,
      retainFormat ? [numbers, chunk] : [numbers],
    )
    const rows = new Map<string, Array<ImportRecord & { id: string }>>()
    const pendingPng = new Set<string>()
    for (const { pendingPng: publication, ...row } of result.rows) {
      if (publication) pendingPng.add(publication)
      if (!row.publication) continue
      rows.set(row.publication, [...(rows.get(row.publication) || []), row])
    }
    await checkCancelled()
    const recordLines: string[] = []
    const errorLines: string[] = []
    for (const publication of chunk) {
      if (recordLines.length >= 500) {
        await appendFile(target, recordLines.join('\n') + '\n')
        recordLines.length = 0
        await checkCancelled()
      }
      const matches = rows.get(publication) || []
      if (matches.length > 1) {
        errorLines.push(
          JSON.stringify({ publication, error: '数据库存在重复公开号，请核对冲突记录后重试' }),
        )
        continue
      }
      const row = matches[0]
      let application = ''
      if (row?.application) {
        try {
          application = `CN${applicationKey(row.application)}`
        } catch {
          /* Wait for valid metadata. */
        }
      }
      recordLines.push(
        JSON.stringify({
          ...row,
          ...(pendingPng.has(publication) ? { keepPng: true } : {}),
          ...(images ? { imageTargetId: row?.id ?? null } : {}),
          publication,
          kind: publication.match(/[ABCUY]\d?$/)![0],
          application,
          date: row?.date || '',
          title: row?.title || '',
          abstract: row?.abstract || '',
          grant: row?.grant || '',
          grantDate: row?.grantDate || '',
          description: '',
          claims: '',
          applicant: '',
          inventor: '',
          ipc: '',
          raw: {},
          source: row ? `database:${row.id}` : `publication:${publication}`,
          metadataPending: !application || !row?.date || !row?.title,
          status: 'ready',
          reasons: [],
        }),
      )
    }
    if (recordLines.length) await appendFile(target, recordLines.join('\n') + '\n')
    if (errorLines.length) await appendFile(errors, errorLines.join('\n') + '\n')
    checked += chunk.length
    chunk = []
    await report?.(checked)
  }
  for await (const publication of requested) {
    chunk.push(publication)
    if (!images && chunk.length >= 250) await flush()
    if (images && chunk.length % 5000 === 0) await checkCancelled()
  }
  await flush()
}
