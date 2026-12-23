import type pg from 'pg'
import type { ImportRecord } from './model.ts'
import { normalizeClassificationCodeNorm } from '../../lib/classification-code.ts'

export function ipcNorm(code: string) {
  try {
    return normalizeClassificationCodeNorm(code)
  } catch {
    return code.replace(/\s/g, '').toUpperCase()
  }
}

// 批量 COPY 与逐件回退共享列及空值策略。SQL 标识符只取自固定清单。
const fields = [
  'app_date',
  'app_type',
  'app_country',
  'priority_info',
  'claim_count',
  'independent_claim_count',
]
export const extraColumns = fields.join(',')
export function extraValues(json: string, existing?: string) {
  return fields
    .map((name) => {
      const expression =
        name === 'priority_info'
          ? `(${json})->'priority_info'`
          : name.endsWith('_count')
            ? `((${json})->>'${name}')::integer`
            : `NULLIF((${json})->>'${name}','')`
      if (!existing) return expression
      const current = `${existing}.${name}`
      const old = name.endsWith('_count')
        ? current
        : name === 'priority_info'
          ? `NULLIF(NULLIF(${current},'{}'::jsonb),'null'::jsonb)`
          : `NULLIF(${current},'')`
      return `${name}=COALESCE(${old},${expression},${current})`
    })
    .join(',')
}

const relations = {
  applicant: [
    'name',
    'address',
    'province',
    'city',
    'county',
    'postcode',
    'country',
  ],
  agent: ['agency', 'agent'],
  examiner: ['name'],
  assignee: ['name', 'address', 'province', 'city', 'postcode', 'country'],
  citation: ['country', 'doc_number', 'kind', 'pub_date'],
} as const

type Row = { id: string; extra?: ImportRecord['extra'] }
export async function writeExtraRelations(
  client: Pick<pg.PoolClient, 'query'>,
  rows: Row[],
) {
  for (const key of Object.keys(relations) as (keyof typeof relations)[]) {
    const input = rows.flatMap((r) =>
      (r.extra?.[key] || []).map((item) => ({ ...item, patent_id: r.id })),
    )
    if (!input.length) continue
    const table = 'cnipa.patent_' + key
    const columns: string[] = [...relations[key]]
    const cte = `WITH incoming AS MATERIALIZED (
      SELECT DISTINCT patent_id,${columns.join(',')} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)
    )`
    const match = (names: string[]) =>
      ['patent_id', ...names]
        .map((n) =>
          n === 'patent_id'
            ? 'p.patent_id=i.patent_id'
            : `p.${n} IS NOT DISTINCT FROM i.${n}`,
        )
        .join(' AND ')
    if (key === 'applicant' || key === 'assignee') {
      // 不用多条同名来源中的任意一条覆盖已有地址。
      const assignments = columns
        .slice(1)
        .map((n) => `${n}=COALESCE(NULLIF(p.${n},''),i.${n},p.${n})`)
      await client.query(
        `${cte} UPDATE ${table} p SET ${assignments.join(',')}
        FROM (SELECT *,count(*) OVER (PARTITION BY patent_id,name) n FROM incoming) i
        WHERE ${match(['name'])} AND i.n=1 AND (${columns
          .slice(1)
          .map((n) => `(NULLIF(p.${n},'') IS NULL AND i.${n} IS NOT NULL)`)
          .join(' OR ')})`,
        [JSON.stringify(input)],
      )
      // 申请人名称已由原流程写入。
      if (key === 'applicant') continue
    }
    const identity =
      key === 'assignee'
        ? ['name']
        : key === 'citation'
          ? columns.slice(0, 3)
          : columns
    await client.query(
      `${cte} INSERT INTO ${table}(patent_id,${columns.join(',')})
      SELECT i.* FROM incoming i WHERE NOT EXISTS(SELECT FROM ${table} p WHERE ${match(identity)})`,
      [JSON.stringify(input)],
    )
  }
}
