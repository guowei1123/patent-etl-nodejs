import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type pg from 'pg'
import { from } from 'pg-copy-streams'
import { applicationKey, applicationSql } from './identity.ts'
import { completeSql } from './publish.ts'
import {
  announcementBatch,
  type ImportRecord,
  type SavedImportConfig,
} from './model.ts'

import { extraColumns, extraValues, ipcNorm, writeExtraRelations } from './extra-metadata.ts'

export class IndividualMetadataRequired extends Error {}

// Match publishRecord's metadata-stage fingerprint, including the cleanup policy.
export function metadataFingerprint(
  r: ImportRecord,
  cleanupApplications: boolean,
) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        publication: r.publication,
        metadata: {
          application: r.application,
          date: r.date,
          title: r.title,
          abstract: r.abstract,
          applicant: r.applicant,
          inventor: r.inventor,
          ipc: r.ipc,
          grant: r.grant,
          grantDate: r.grantDate,
          extra: r.extra,
          raw: r.raw,
        },
        description: '',
        claims: '',
        pdfHash: null,
        imageStorageLayout: null,
        images: [],
        cleanupApplications,
        stage: 'metadata',
      }),
    )
    .digest('hex')
}

export function csvJson(value: unknown) {
  return '"' + JSON.stringify(value).replaceAll('"', '""') + '"\n'
}

function split(value: string) {
  return [
    ...new Set(
      value
        .split(/[;；\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ]
}

/** Resolve independent rows in one transaction. Return null for rows that need the individual publisher. */
export async function publishMetadataBatch(
  pool: pg.Pool,
  records: ImportRecord[],
  config: SavedImportConfig,
  jobId: string,
  affectedBatches: Set<string>,
) {
  if (!records.length) return []
  const inputs = records.map((r) => {
    if (
      r.status !== 'ready' ||
      !/^CN\d{7,12}[ABCUY]\d?$/.test(r.publication) ||
      r.publication.match(/[ABCUY]\d?$/)?.[0] !== r.kind
    )
      throw new IndividualMetadataRequired()
    return {
      publication: r.publication,
      kind: r.kind,
      digits: r.publication.replace(/^CN/, '').replace(/[ABCUY]\d?$/, ''),
      application: r.application ? applicationKey(r.application) : '',
    }
  })
  if (new Set(inputs.map((r) => r.publication)).size !== inputs.length)
    throw new IndividualMetadataRequired()
  const client = await pool.connect()
  const batches = new Set<string>()
  try {
    await client.query('BEGIN')
    await client.query(
      `CREATE TEMP TABLE history_metadata_input(data jsonb) ON COMMIT DROP`,
    )
    await pipeline(
      Readable.from(inputs.map(csvJson)),
      client.query(
        from('COPY history_metadata_input(data) FROM STDIN WITH (FORMAT csv)'),
      ),
    )
    const lookup = () =>
      client.query<{
        publication: string
        id: string
        app_number: string | null
        pub_date: string | null
        title: string | null
        batch_id: string | null
        ftp_folder: string | null
        fingerprint: string | null
        has_text: boolean
      }>(`SELECT t.data->>'publication' AS publication,p.id,p.app_number,p.pub_date,p.title,
      p.batch_id,b.ftp_folder,h.fingerprint,(p.description IS NOT NULL AND p.claims IS NOT NULL) AS has_text
      FROM history_metadata_input t
      JOIN cnipa.patent p ON p.doc_number=ANY(ARRAY[t.data->>'digits',
        'CN'||(t.data->>'digits'),t.data->>'publication']) AND p.kind=t.data->>'kind'
        AND COALESCE(p.pub_country,'CN')='CN'
      LEFT JOIN sync_batches b ON b.batch_code=p.batch_id
      LEFT JOIN cnipa.history_import_part h ON h.patent_id=p.id AND h.part='metadata'`)
    const before = await lookup()
    const keys = new Set(inputs.map((i) => i.application).filter(Boolean))
    for (const p of before.rows)
      if (p.app_number) keys.add(applicationKey(p.app_number))
    // Same lock order as the individual publisher: application first, publication second.
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended(k,0))
      FROM unnest($1::text[]) k ORDER BY k`,
      [[...keys].map((k) => `CN${k}`).sort()],
    )
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended(k,0))
      FROM unnest($1::text[]) k ORDER BY k`,
      [inputs.map((i) => `publication:${i.publication}`).sort()],
    )
    await client.query(`SELECT p.id FROM history_metadata_input t
      JOIN cnipa.patent p ON p.doc_number=ANY(ARRAY[t.data->>'digits',
        'CN'||(t.data->>'digits'),t.data->>'publication']) AND p.kind=t.data->>'kind'
      AND COALESCE(p.pub_country,'CN')='CN' ORDER BY p.id FOR UPDATE OF p`)
    const old = await lookup()
    if (
      old.rows.some(
        (p) => p.app_number && !keys.has(applicationKey(p.app_number)),
      )
    )
      throw new IndividualMetadataRequired()
    const byPublication = new Map<string, (typeof old.rows)[number]>()
    for (const row of old.rows) {
      if (byPublication.has(row.publication)) throw new IndividualMetadataRequired()
      byPublication.set(row.publication, row)
    }
    const applicationCounts = new Map<string, number>()
    const candidates = records.map((record, index) => {
      const input = inputs[index]
      const stored = byPublication.get(record.publication)
      const storedApplication = stored?.app_number ? applicationKey(stored.app_number) : ''
      if (storedApplication && input.application && storedApplication !== input.application)
        throw new IndividualMetadataRequired()
      const date =
        record.date ||
        (stored?.pub_date || '').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
      if (config.beforeDate && date && date >= config.beforeDate)
        throw new IndividualMetadataRequired()
      const application = input.application || storedApplication
      if (application) applicationCounts.set(application, (applicationCounts.get(application) ?? 0) + 1)
      return { record, input, stored, date, application }
    })
    const completeGrants = new Set<string>()
    if (config.cleanupApplications) {
      const applications = candidates
        .filter(({ record, application }) => record.kind.startsWith('A') && applicationCounts.get(application) === 1)
        .map(({ application }) => application)
      if (applications.length) {
        const grants = await client.query<{ application: string }>(
          `SELECT input.application FROM unnest($1::text[]) AS input(application)
          CROSS JOIN LATERAL (
            SELECT 1 FROM cnipa.patent p WHERE (${applicationSql})=input.application
              AND p.kind ~ '^[ABC]' AND p.kind ~ '^[BC]' AND ${completeSql}
            LIMIT 1
          ) AS grant_match`,
          [applications],
        )
        for (const grant of grants.rows) completeGrants.add(grant.application)
      }
    }
    const plans: (Record<string, unknown> & {id:string;extra?:ImportRecord['extra']})[] = []
    const results = candidates.map(({ record: r, input, stored: p, date, application }) => {
      // A write or cleanup could change a later version of the same application.
      const checkCleanup = config.cleanupApplications && application && /^[ABC]/.test(r.kind)
      if (checkCleanup && (applicationCounts.get(application) ?? 0) > 1) return null
      r.metadataPending = !application || !date || !(r.title || p?.title)
      const fingerprint = metadataFingerprint(r, config.cleanupApplications)
      if (p?.fingerprint === fingerprint) return { skipped: true, removed: 0 }
      if (checkCleanup) {
        if (r.kind.startsWith('A') && completeGrants.has(application))
          return p ? null : { skipped: true, removed: 0 }
        // Metadata can make the grant complete, including by supplying its missing application number.
        if (/^[BC]/.test(r.kind) && p?.has_text) return null
      }
      const batch = date ? announcementBatch(date, r.kind) : null
      for (const b of [batch, p?.batch_id]) if (b) batches.add(b)
      const ipc = new Map<string, string>()
      for (const c of split(r.ipc)) {
        const norm = ipcNorm(c)
        if (!ipc.has(norm)) ipc.set(norm, c)
      }
      plans.push({
        ...r,
        id: p?.id || randomUUID(),
        digits: input.digits,
        batch,
        isNew: !p,
        preserveBatch: !!p?.ftp_folder,
        fingerprint,
        applicants: split(r.applicant),
        inventors: split(r.inventor),
        codes: [...ipc].map(([norm, code]) => ({ norm, code })),
      })
      return { skipped: false, removed: 0 }
    })
    if (plans.length) {
      await client.query('TRUNCATE history_metadata_input')
      await pipeline(
        Readable.from(plans.map(csvJson)),
        client.query(
          from(
            'COPY history_metadata_input(data) FROM STDIN WITH (FORMAT csv)',
          ),
        ),
      )
      await client.query(`INSERT INTO sync_batches(batch_code,data_type,status,total_patents,started_at)
        SELECT DISTINCT data->>'batch',CASE WHEN data->>'kind' LIKE 'A%' THEN 'invention_application'
        WHEN data->>'kind' ~ '^[BC]' THEN 'invention' ELSE 'utility_model' END,'importing',0,now()
        FROM history_metadata_input WHERE data->>'batch' IS NOT NULL ON CONFLICT(batch_code) DO NOTHING`)
      await client.query(`INSERT INTO cnipa.patent(id,doc_number,kind,pub_country,pub_date,app_number,
        title,abstract,batch_id,source_file,grant_number,grant_date,lang,${extraColumns})
        SELECT (data->>'id')::uuid,data->>'digits',data->>'kind','CN',NULLIF(data->>'date',''),
        NULLIF(data->>'application',''),NULLIF(data->>'title',''),NULLIF(data->>'abstract',''),
        data->>'batch',data->>'source',NULLIF(data->>'grant',''),NULLIF(data->>'grantDate',''),'zh',
        ${extraValues("data->'extra'->'patent'")}
        FROM history_metadata_input WHERE (data->>'isNew')::boolean`)
      await client.query(`UPDATE cnipa.patent p SET title=COALESCE(NULLIF(t.data->>'title',''),p.title),
        abstract=COALESCE(NULLIF(t.data->>'abstract',''),p.abstract),
        app_number=COALESCE(NULLIF(t.data->>'application',''),p.app_number),
        pub_date=CASE WHEN (t.data->>'preserveBatch')::boolean THEN
          COALESCE(NULLIF(p.pub_date,''),NULLIF(t.data->>'date',''))
          ELSE COALESCE(NULLIF(t.data->>'date',''),p.pub_date) END,
        grant_number=COALESCE(NULLIF(t.data->>'grant',''),p.grant_number),
        grant_date=COALESCE(NULLIF(t.data->>'grantDate',''),p.grant_date),
        batch_id=CASE WHEN (t.data->>'preserveBatch')::boolean THEN p.batch_id ELSE t.data->>'batch' END,
        ${extraValues("t.data->'extra'->'patent'",'p')},
        updated_at=now() FROM history_metadata_input t WHERE p.id=(t.data->>'id')::uuid
        AND NOT (t.data->>'isNew')::boolean`)
      for (const [table, field] of [
        ['patent_applicant', 'applicants'],
        ['patent_inventor', 'inventors'],
      ])
        await client.query(`INSERT INTO cnipa.${table}(patent_id,name)
          SELECT (t.data->>'id')::uuid,n.name FROM history_metadata_input t
          CROSS JOIN LATERAL jsonb_array_elements_text(t.data->'${field}') n(name)
          LEFT JOIN LATERAL (
            SELECT 1 AS found FROM cnipa.${table} e
            WHERE e.patent_id=(t.data->>'id')::uuid AND e.name=n.name LIMIT 1
          ) existing ON true
          WHERE existing.found IS NULL`)
      await writeExtraRelations(client, plans)
      await client.query(`INSERT INTO cnipa.patent_ipc(patent_id,ipc_code,code_norm)
        SELECT (t.data->>'id')::uuid,c->>'code',c->>'norm' FROM history_metadata_input t
        CROSS JOIN LATERAL jsonb_array_elements(t.data->'codes') c
        LEFT JOIN LATERAL (
          SELECT 1 AS found FROM cnipa.patent_ipc e
          WHERE e.patent_id=(t.data->>'id')::uuid AND e.code_norm=c->>'norm' LIMIT 1
        ) existing ON true
        WHERE existing.found IS NULL`)
      await client.query(
        `INSERT INTO cnipa.history_import_source
        (patent_id,job_id,announcement_batch,publication,metadata,source_file,fingerprint)
        SELECT (data->>'id')::uuid,$1,data->>'batch',data->>'publication',data->'raw',
        data->>'source',data->>'fingerprint' FROM history_metadata_input
        ON CONFLICT(patent_id) DO UPDATE SET job_id=EXCLUDED.job_id,
        announcement_batch=EXCLUDED.announcement_batch,publication=EXCLUDED.publication,
        metadata=cnipa.history_import_source.metadata||jsonb_strip_nulls(EXCLUDED.metadata),
        source_file=EXCLUDED.source_file,fingerprint=EXCLUDED.fingerprint,updated_at=now()`,
        [jobId],
      )
      await client.query(
        `INSERT INTO cnipa.history_import_part(patent_id,part,fingerprint,job_id)
        SELECT (data->>'id')::uuid,'metadata',data->>'fingerprint',$1 FROM history_metadata_input
        ON CONFLICT(patent_id,part) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,
        job_id=EXCLUDED.job_id,updated_at=now()`,
        [jobId],
      )
    }
    await client.query('COMMIT')
    for (const b of batches) affectedBatches.add(b)
    return results
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
