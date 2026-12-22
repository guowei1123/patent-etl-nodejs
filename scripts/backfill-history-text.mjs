// 使用 node --env-file=.env scripts/backfill-history-text.mjs，默认只读预览。
import pg from 'pg'
import { historicalClaims, historicalDescription } from '../features/historical-import/structured-text.ts'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const after = args.find(s => s.startsWith('--after='))?.slice(8)
if (args.some(s => s !== '--apply' && !/^--after=[0-9a-f-]{36}$/i.test(s)))
  throw Error('参数仅支持 --apply 和 --after=专利UUID')
const env = process.env
const db = new pg.Client(env.DATABASE_URL ? { connectionString: env.DATABASE_URL } : {
  host: env.CNIPA_PG_HOST, port: Number(env.CNIPA_PG_PORT || 5432),
  user: env.CNIPA_PG_USER, password: env.CNIPA_PG_PASSWORD, database: env.CNIPA_PG_DB,
})

async function backfill() {
  let cursor = after ?? null
  let reviewed = 0, descriptions = 0, claims = 0, unresolved = 0
  const identity = await db.query('SELECT current_database() AS db, inet_server_port() AS port')
  console.log(apply ? '分批补齐历史正文' : '只读预览，最多检查 500 件', identity.rows[0])
  do {
    await db.query(apply ? 'BEGIN' : 'BEGIN READ ONLY')
    await db.query("SET LOCAL lock_timeout='5s'")
    const { rows } = await db.query(`
      SELECT p.id,
        CASE WHEN p.description = jsonb_build_object('embodiment',p.description->>'embodiment')
          AND EXISTS (SELECT FROM cnipa.history_import_part h WHERE h.patent_id=p.id AND h.part='description')
          THEN p.description->>'embodiment' END AS description,
        CASE WHEN jsonb_typeof(p.claims)='string' AND p.claim_count IS NULL
          AND EXISTS (SELECT FROM cnipa.history_import_part h WHERE h.patent_id=p.id AND h.part='claims')
          AND NOT EXISTS (SELECT FROM cnipa.patent_claim c WHERE c.patent_id=p.id)
          THEN p.claims#>>'{}' END AS claims
      FROM cnipa.patent p
      WHERE ($1::uuid IS NULL OR p.id>$1)
        AND EXISTS (SELECT FROM cnipa.history_import_part h WHERE h.patent_id=p.id AND h.part IN ('description','claims'))
      ORDER BY p.id LIMIT 500 ${apply ? 'FOR UPDATE OF p' : ''}`, [cursor])
    const changes = []
    for (const row of rows) {
      const parsed = row.description && historicalDescription(row.description)
      const description = parsed && Object.keys(parsed).some(k => k !== 'embodiment') ? parsed : null
      const items = row.claims ? historicalClaims(row.claims) : []
      if (row.claims && !items.length) unresolved++
      if (description) descriptions++
      if (items.length) claims++
      if (description || items.length) changes.push({ id: row.id, description, items })
    }
    if (apply && changes.length) {
      await db.query(`WITH changes AS MATERIALIZED (
          SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,description jsonb,items jsonb)
        ), inserted AS (
          INSERT INTO cnipa.patent_claim(patent_id,claim_num,claim_text,is_independent)
          SELECT x.id,c.claim_num,c.claim_text,c.is_independent FROM changes x
          CROSS JOIN LATERAL jsonb_to_recordset(x.items) AS c(claim_num int,claim_text text,is_independent boolean)
          RETURNING patent_id,is_independent
        ), counts AS (
          SELECT patent_id,count(*)::int AS total,count(*) FILTER(WHERE is_independent)::int AS independent
          FROM inserted GROUP BY patent_id
        )
        UPDATE cnipa.patent p SET description=coalesce(x.description,p.description),
          claim_count=coalesce(c.total,p.claim_count),
          independent_claim_count=CASE WHEN c.total IS NULL THEN p.independent_claim_count ELSE nullif(c.independent,0) END,
          updated_at=now()
        FROM changes x LEFT JOIN counts c ON c.patent_id=x.id WHERE p.id=x.id`, [JSON.stringify(changes)])
    }
    await db.query('COMMIT')
    reviewed += rows.length
    cursor = rows.at(-1)?.id ?? cursor
    console.log({ 已检查: reviewed, 可分章: descriptions, 可补权项: claims, 权项待核对: unresolved, 最后编号: cursor })
    if (rows.length < 500) break
  } while (apply)
}

try {
  await db.connect()
  await backfill()
} catch (error) {
  await db.query('ROLLBACK').catch(() => {})
  console.error('补齐中断，已提交批次保留，请核对数据库连接及表结构', error.code)
  process.exitCode = 1
} finally {
  await db.end()
}
