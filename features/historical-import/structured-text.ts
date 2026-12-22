import type pg from 'pg'
import {
  extractReferencedDocuments,
  isIndependentClaim,
  splitDisclosureSections,
} from '../../lib/xml-parser.ts'

const headings = new Map([
  ['技术领域', 'technical_field'],
  ['所属技术领域', 'technical_field'],
  ['背景技术', 'background_art'],
  ['现有技术', 'background_art'],
  ['发明内容', 'disclosure'],
  ['实用新型内容', 'disclosure'],
  ['本实用新型内容', 'disclosure'],
  ['附图说明', 'drawings_description'],
  ['具体实施方式', 'embodiment'],
  ['具体实施例', 'embodiment'],
  ['实施方式', 'embodiment'],
])

export function historicalDescription(raw: string) {
  const parts: Record<string, string> = {}
  let section = ''
  let lines: string[] = []
  const flush = () => {
    const body = lines.join('\n').trim()
    if (section && body) parts[section] = [parts[section], body].filter(Boolean).join('\n')
    lines = []
  }
  for (const line of raw.split(/\r\n?|\n/)) {
    const heading = line.match(/^\s*(?:\[\d+\]\s*)?([^\n:：]{2,24}?)(?:[：:](.*))?\s*$/)
    const title = heading?.[1].replace(/\s/g, '')
      .replace(/^(?:[（(][一二三四五六七八九十\d]+[）)]|[一二三四五六七八九十\d]+[.．、，,])/, '')
      .replace(/^【(.+)】$/, '$1')
    const key = title && headings.get(title)
    if (!heading || !key) {
      lines.push(line)
      continue
    }
    // 保留标题前的非空原文，防止丢失未标注章节。
    if (section) flush()
    section = key
    if (heading[2]) lines.push(heading[2])
  }
  flush()
  if (!Object.keys(parts).length) return { embodiment: raw }
  const refs = extractReferencedDocuments(parts.background_art, parts.disclosure)
  return {
    ...parts,
    ...splitDisclosureSections(parts.disclosure?.split('\n') ?? []),
    ...(refs.length ? { referenced_documents: refs } : {}),
  }
}

export function historicalClaims(raw: string) {
  const body = raw.trim().replace(/^权利要求书[：:]?\s*/, '').replace(/\r\n?/g, '\n')
  const markers = [...body.matchAll(/^[ \t　]*(?:权利要求\s*)?([0-9０-９]{1,4})[ \t　]*[.．、:：](?![0-9０-９])[ \t　]*/gm)]
  // 只有从 1 开始且连续的编号才生成明细，防止将小数、缺号或残缺正文误拆。
  if (!markers.length || markers[0].index !== 0) return []
  const claims = []
  for (const [index, marker] of markers.entries()) {
    if (Number(marker[1].normalize('NFKC')) !== index + 1) return []
    const text = body.slice(marker.index! + marker[0].length, markers[index + 1]?.index).trim()
    if (!text) return []
    claims.push({ claim_num: index + 1, claim_text: text, is_independent: isIndependentClaim(text) })
  }
  return claims
}

// 与主表正文共用调用者事务。缺少权利要求的任务不触碰已有明细。
export async function writeHistoricalClaims(
  client: Pick<pg.PoolClient, 'query'>,
  id: string,
  claims: ReturnType<typeof historicalClaims>,
) {
  if (!claims.length) {
    const existing = await client.query('SELECT 1 FROM cnipa.patent_claim WHERE patent_id=$1 LIMIT 1', [id])
    if (existing.rows.length) throw new Error('权利要求编号无法确认，已保留原明细，请核对来源')
    return
  }
  await client.query('DELETE FROM cnipa.patent_claim WHERE patent_id=$1', [id])
  await client.query(
    `WITH inserted AS (
      INSERT INTO cnipa.patent_claim(patent_id,claim_num,claim_text,is_independent)
      SELECT $1,claim_num,claim_text,is_independent
      FROM jsonb_to_recordset($2::jsonb) AS c(claim_num integer,claim_text text,is_independent boolean)
      RETURNING is_independent
    )
    UPDATE cnipa.patent SET claim_count=stats.total, independent_claim_count=NULLIF(stats.independent,0)
    FROM (SELECT count(*)::int AS total, count(*) FILTER (WHERE is_independent)::int AS independent FROM inserted) stats
    WHERE id=$1`,
    [id, JSON.stringify(claims)],
  )
}
