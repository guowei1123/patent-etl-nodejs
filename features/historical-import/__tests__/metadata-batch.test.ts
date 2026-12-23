import pg from 'pg'
import { mkdir, writeFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { publishMetadataBatch } from '../metadata-batch'
import { metadataBatches, publishMetadataChunks, type MetadataOutcome } from '../metadata-chunks'
import { publishRecord, setupHistorySchema } from '../publish'
import { configSchema, type ImportRecord } from '../model'

const config = configSchema.parse({
  stage: 'metadata',
  excelPath: 'test.xlsx',
  columns: {},
  cleanupApplications: false,
})
const record = (n: number): ImportRecord => ({
  publication: `CN${9000000 + n}B`,
  kind: 'B',
  application: `CN202010${String(n).padStart(6, '0')}`,
  date: '2020-11-01',
  title: `测试${n}`,
  abstract: '引号"、逗号,\n换行',
  applicant: '甲；乙；甲',
  inventor: '张三;李四',
  ipc: 'B60L 1/00;B60L1/00',
  grant: '',
  grantDate: '',
  description: '',
  claims: '',
  raw: { n, text: '中文\n"' },
  source: 'test.xlsx',
  status: 'ready',
  reasons: [],
})

async function collect(outcomes: AsyncIterable<MetadataOutcome>) {
  const records: MetadataOutcome[] = []
  for await (const outcome of outcomes) records.push(outcome)
  return records
}

describe('metadata chunk recovery', () => {
  it('processes bounded chunks and the final partial chunk', async () => {
    async function* source() {
      for (let i = 0; i < 5; i++) yield record(i)
    }
    const sizes: number[] = []
    const publications: string[] = []
    for await (const o of metadataBatches(
      source(),
      async (rows) => {
        sizes.push(rows.length)
        return rows.map((record) => ({
          record,
          result: { skipped: false, removed: 0 },
        }))
      },
      2,
    ))
      publications.push(o.record.publication)
    expect(sizes).toEqual([2, 2, 1])
    expect(publications).toHaveLength(5)
  })
  it('stops before writing when cancellation is requested', async () => {
    let written = false
    await expect(
      collect(publishMetadataChunks(
        [record(1)],
        async () => {
          written = true
          return []
        },
        async () => ({ skipped: false, removed: 0 }),
        async () => {
          throw new Error('cancelled')
        },
      )),
    ).rejects.toThrow('cancelled')
    expect(written).toBe(false)
  })
  it('reports a committed sub-batch before observing a stop on the next sub-batch', async () => {
    let stopped = false
    const first = record(1)
    const second = record(2)
    const write = async (items: ImportRecord[]) => {
      if (items.length > 1) throw new Error('split the batch')
      expect(items).toEqual([first])
      stopped = true
      return [{ skipped: false, removed: 0 }]
    }
    const outcomes = publishMetadataChunks(
      [first, second],
      write,
      async () => { throw new Error('unexpected retry') },
      async () => { if (stopped) throw new Error('stopped') },
    )
    expect((await outcomes.next()).value).toMatchObject({
      record: first,
      result: { skipped: false },
    })
    await expect(outcomes.next()).rejects.toThrow('stopped')
  })

  it('reports committed rows in source order before stopping a mixed batch', async () => {
    const rows = [record(1), record(2), record(3)]
    const written: ImportRecord[] = []
    let stopping = false
    const outcomes = publishMetadataChunks(
      rows,
      async () => {
        stopping = true
        return [null, { skipped: false, removed: 0 }, null]
      },
      async (item) => {
        written.push(item)
        return { skipped: false, removed: 1 }
      },
      async () => { if (stopping) throw new Error('stopped') },
    )
    expect((await outcomes.next()).value).toMatchObject({ record: rows[0], result: { removed: 1 } })
    expect((await outcomes.next()).value).toMatchObject({ record: rows[1], result: { removed: 0 } })
    await expect(outcomes.next()).rejects.toThrow('stopped')
    expect(written).toEqual([rows[0]])
  })

  it('isolates failed rows in source order without replaying committed batches', async () => {
    const calls: number[] = []
    const rows = [record(1), record(2), record(3)]
    const outcomes = await collect(publishMetadataChunks(
      rows,
      async (items) => {
        if (items.some((r) => r === rows[1])) throw new Error('conflict')
        calls.push(...items.map((r) => Number(r.raw.n)))
        return items.map(() => ({ skipped: false, removed: 0 }))
      },
      async () => {
        throw new Error('row failure')
      },
      async () => {},
    ))
    expect(calls).toEqual([1, 3])
    expect(outcomes.map((o) => o.record)).toEqual(rows)
    expect(outcomes[1].error).toBeInstanceOf(Error)
  })
})

// Requires a disposable, empty database; never point this at a business database.
describe.skipIf(process.env.HISTORY_BATCH_TEST !== '1')(
  'metadata COPY integration',
  () => {
    const base = process.env.DATABASE_URL
      ? { connectionString: process.env.DATABASE_URL }
      : {
          host: process.env.CNIPA_PG_HOST,
          port: Number(process.env.CNIPA_PG_PORT || 5432),
          database: process.env.CNIPA_PG_DB,
          user: process.env.CNIPA_PG_USER,
          password: process.env.CNIPA_PG_PASSWORD,
        }
    const name = `patent_batch_test_${Date.now()}`
    const admin = new pg.Client({ ...base, connectionTimeoutMillis: 10000 })
    let pool: pg.Pool
    let created = false
    const batches = new Set<string>()
    beforeAll(async () => {
      await admin.connect()
      await admin.query(`CREATE DATABASE ${name} TABLESPACE pg_default`)
      created = true
      const connection = base.connectionString
        ? new URL(base.connectionString)
        : null
      if (connection) connection.pathname = `/${name}`
      pool = new pg.Pool(
        connection
          ? { connectionString: connection.toString() }
          : { ...base, database: name },
      )
      const db = await pool.query('SELECT current_database() AS name')
      if (!db.rows[0].name.startsWith('patent_batch_test_'))
        throw new Error('只允许使用隔离测试数据库')
      await pool.query(`CREATE SCHEMA cnipa;
      CREATE TABLE sync_batches(batch_code text PRIMARY KEY,data_type text,status text,total_patents int,
        imported_patents int,started_at timestamptz,completed_at timestamptz,ftp_folder text);
      CREATE TABLE cnipa.patent(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),doc_number text NOT NULL,
        kind text,pub_country text,pub_date text,app_number text,title text,abstract text,description jsonb,
        claims jsonb,batch_id text,source_file text,grant_number text,grant_date text,lang text,
        app_date text,app_type text,app_country text,priority_info jsonb,status text,
        claim_count int,independent_claim_count int,
        updated_at timestamptz DEFAULT now(),UNIQUE(doc_number,kind));
      CREATE TABLE cnipa.image_asset(id uuid PRIMARY KEY,oss_key text);
      CREATE TABLE cnipa.patent_image(patent_id uuid,asset_id uuid,oss_key text,image_role text);
      CREATE TABLE cnipa.patent_applicant(patent_id uuid REFERENCES cnipa.patent(id),name text);
      CREATE TABLE cnipa.patent_inventor(LIKE cnipa.patent_applicant INCLUDING ALL);
      ALTER TABLE cnipa.patent_applicant ADD address text, ADD province text, ADD city text,
        ADD county text, ADD postcode text, ADD country text;
      CREATE TABLE cnipa.patent_agent(patent_id uuid,agency text,agent text);
      CREATE TABLE cnipa.patent_assignee(LIKE cnipa.patent_applicant);
      CREATE TABLE cnipa.patent_citation(patent_id uuid,country text,doc_number text,kind text,pub_date date);
      CREATE TABLE cnipa.patent_examiner(patent_id uuid,name text);
      CREATE TABLE cnipa.patent_ipc(patent_id uuid REFERENCES cnipa.patent(id),ipc_code text,code_norm text);`)
      await setupHistorySchema(pool)
    }, 30000)
    afterAll(async () => {
      await pool?.end()
      if (created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`)
      await admin.end()
    })
    it('copies quoted Chinese text, deduplicates links, and matches individual fingerprints', async () => {
      const rows = [record(1), record(2)]
      expect(
        await publishMetadataBatch(pool, rows, config, 'job', batches),
      ).toEqual([
        { skipped: false, removed: 0 },
        { skipped: false, removed: 0 },
      ])
      const q = await pool.query(
        'SELECT abstract FROM cnipa.patent ORDER BY doc_number',
      )
      expect(q.rows[0].abstract).toBe(rows[0].abstract)
      expect(
        (await pool.query('SELECT * FROM cnipa.patent_applicant')).rowCount,
      ).toBe(4)
      expect(
        (await pool.query('SELECT * FROM cnipa.patent_ipc')).rowCount,
      ).toBe(2)
      expect(
        await publishRecord(
          pool,
          record(1),
          config,
          'job',
          async () => {
            throw new Error('no upload')
          },
          0,
          batches,
        ),
      ).toEqual({ skipped: true, removed: 0 })
      expect(
        (await publishMetadataBatch(pool, rows, config, 'job', batches)).every(
          (r) => r?.skipped,
        ),
      ).toBe(true)
    })
    it('fills metadata without overwriting text or FTP batch and preserves missing values', async () => {
      await pool.query(`INSERT INTO sync_batches(batch_code,ftp_folder) VALUES('ftp','/ftp');
      UPDATE cnipa.patent SET description='{"text":"正文"}',claims='["权利要求"]',
      batch_id='ftp',pub_date='2019-01-01' WHERE doc_number='9000001'`)
      const r = {
        ...record(1),
        title: '更新标题',
        date: '2021-01-01',
        abstract: '',
      }
      await publishMetadataBatch(pool, [r], config, 'job2', batches)
      const p = (
        await pool.query(
          "SELECT * FROM cnipa.patent WHERE doc_number='9000001'",
        )
      ).rows[0]
      expect(p).toMatchObject({
        title: '更新标题',
        pub_date: '2019-01-01',
        batch_id: 'ftp',
        description: { text: '正文' },
        claims: ['权利要求'],
        abstract: record(1).abstract,
      })
    })
    it('rolls back the entire batch on conflicts, then isolates errors', async () => {
      const good = record(3)
      const bad = {
        ...record(2),
        application: 'CN202010999999',
        title: '不应覆盖',
      }
      await expect(
        publishMetadataBatch(pool, [good, bad], config, 'conflict', batches),
      ).rejects.toThrow()
      expect(
        (
          await pool.query(
            "SELECT 1 FROM cnipa.patent WHERE doc_number='9000003'",
          )
        ).rowCount,
      ).toBe(0)
      const outcomes = await collect(publishMetadataChunks(
        [good, bad],
        (items) => publishMetadataBatch(pool, items, config, 'retry', batches),
        (r) =>
          publishRecord(
            pool,
            r,
            config,
            'retry',
            async () => {
              throw new Error('no upload')
            },
            0,
            batches,
          ),
        async () => {},
      ))
      expect(outcomes[0].result?.skipped).toBe(false)
      expect(outcomes[1].error).toBeInstanceOf(Error)
    })
    it('keeps grant cleanup on the established transactional path', async () => {
      const r = { ...record(1), title: '待清理' }
      await expect(
        publishMetadataBatch(
          pool,
          [r],
          { ...config, cleanupApplications: true },
          'cleanup',
          batches,
        ),
      ).resolves.toEqual([null])
    })
    it('bulk writes independent applications and isolates only records requiring grant cleanup', async () => {
      const application = (n: number): ImportRecord => {
        const grant = record(n)
        return {
          ...grant,
          publication: grant.publication.replace(/B$/, 'A'),
          kind: 'A',
          applicant: '',
          inventor: '',
          ipc: '',
        }
      }
      const rows = [application(600), application(601), application(602), application(603), record(604)]
      const cleanupConfig = { ...config, cleanupApplications: true }
      for (const n of [601, 602, 603, 604, 605]) {
        const r = record(n)
        await pool.query(
          `INSERT INTO cnipa.patent(doc_number,kind,app_number,pub_date,title,description,claims)
          VALUES($1,'B',$2,$3,'授权标题','{"embodiment":"正文"}','["权利要求"]')`,
          [r.publication.slice(2, -1), n >= 604 ? null : r.application, r.date],
        )
        if (n !== 602) await pool.query(
          `INSERT INTO cnipa.history_import_part(patent_id,part,fingerprint,job_id)
          SELECT id,'images','seed','test-fixture' FROM cnipa.patent WHERE doc_number=$1 AND kind='B'`,
          [r.publication.slice(2, -1)],
        )
      }
      for (const n of [603, 604, 605]) {
        const r = application(n)
        await pool.query(
          `INSERT INTO cnipa.patent(doc_number,kind,app_number,pub_date,title)
          VALUES($1,'A',$2,$3,'原申请标题')`,
          [r.publication.slice(2, -1), r.application, r.date],
        )
      }
      let attempts = 0
      const individual: string[] = []
      const publish = (items: ImportRecord[]) => publishMetadataChunks(
        items,
        async (candidates) => {
          attempts++
          return publishMetadataBatch(pool, candidates, cleanupConfig, 'targeted', batches)
        },
        async (item) => {
          individual.push(item.publication)
          return publishRecord(pool, item, cleanupConfig, 'targeted', async () => {
            throw new Error('no upload')
          }, 0, batches)
        },
        async () => {},
      )
      const outcomes = await collect(publish(rows))
      expect(attempts).toBe(1)
      expect(individual).toEqual([rows[3].publication, rows[4].publication])
      expect(outcomes.map(({ record: r }) => r.publication)).toEqual(rows.map((r) => r.publication))
      expect(outcomes.map(({ result }) => result)).toEqual([
        { skipped: false, removed: 0 },
        { skipped: true, removed: 0 },
        { skipped: false, removed: 0 },
        { skipped: false, removed: 1 },
        { skipped: false, removed: 1 },
      ])
      const existingApplications = await pool.query(
        "SELECT doc_number FROM cnipa.patent WHERE kind='A' AND doc_number BETWEEN '9000600' AND '9000604' ORDER BY doc_number",
      )
      expect(existingApplications.rows.map((p) => p.doc_number)).toEqual(['9000600', '9000602'])

      const linked = [application(605), record(605)]
      const linkedOutcomes = await collect(publish(linked))
      expect(attempts).toBe(2)
      expect(individual.slice(2)).toEqual(linked.map((r) => r.publication))
      expect(linkedOutcomes.map(({ result }) => result)).toEqual([
        { skipped: false, removed: 0 },
        { skipped: false, removed: 1 },
      ])
    })
    it('supports cleanup-enabled new grants through COPY', async () => {
      const results = await publishMetadataBatch(
        pool,
        [record(500)],
        { ...config, cleanupApplications: true },
        'new-grant',
        batches,
      )
      expect(results).toEqual([{ skipped: false, removed: 0 }])
    })
    it('批量写入与单件补录保留状态和已有字段，关联表不重复', async () => {
      const r = record(710)
      r.extra = {
        patent: { app_date: '2019-11-01', app_type: '10', app_country: 'CN', status: '错误' },
        applicant: [{ name: '甲', city: '厦门' }],
        agent: [{ agency: '机构', agent: '代理人' }],
        assignee: [{ name: '受让人' }],
        citation: [{ country: 'CN', doc_number: '1234567', kind: 'B' }],
        examiner: [{ name: '审查员' }],
      }
      await publishMetadataBatch(pool, [r], config, 'bulk', batches)
      const { rows: [p] } = await pool.query("SELECT * FROM cnipa.patent WHERE doc_number='9000710'")
      expect(p).toMatchObject({ app_date: '2019-11-01', app_type: '10', app_country: 'CN', status: null })
      await pool.query("UPDATE cnipa.patent SET status='C' WHERE id=$1", [p.id])
      r.extra.patent = { app_date: '2020-01-01', claim_count: 6 }
      await publishRecord(pool, r, config, 'single', async () => { throw new Error() }, 0, batches)
      expect((await pool.query('SELECT * FROM cnipa.patent WHERE id=$1', [p.id])).rows[0])
        .toMatchObject({ status: 'C', app_date: '2019-11-01', claim_count: 6 })
      expect((await pool.query("SELECT city FROM cnipa.patent_applicant WHERE patent_id=$1 AND name='甲'", [p.id])).rows)
        .toEqual([{ city: '厦门' }])
      for (const table of ['agent', 'assignee', 'citation', 'examiner'])
        expect((await pool.query(`SELECT * FROM cnipa.patent_${table} WHERE patent_id=$1`, [p.id])).rowCount).toBe(1)
    })
    it('compares bounded COPY and individual throughput', async () => {
      const rows = Array.from({ length: 200 }, (_, i) => record(1000 + i))
      let start = performance.now()
      for (const r of rows)
        await publishRecord(
          pool,
          r,
          config,
          'baseline',
          async () => {
            throw new Error('no upload')
          },
          0,
          batches,
        )
      const individualMs = performance.now() - start
      start = performance.now()
      await publishMetadataBatch(
        pool,
        rows.map((_, i) => record(2000 + i)),
        config,
        'bulk',
        batches,
      )
      const bulkMs = performance.now() - start
      const result = {
        rows: rows.length,
        individualMs: Math.round(individualMs),
        bulkMs: Math.round(bulkMs),
        speedup: Number((individualMs / bulkMs).toFixed(2)),
      }
      await mkdir('outputs', { recursive: true })
      await writeFile(
        'outputs/metadata-copy-benchmark.json',
        JSON.stringify(result, null, 2),
      )
      console.info(JSON.stringify(result))
    }, 60000)
  },
)
