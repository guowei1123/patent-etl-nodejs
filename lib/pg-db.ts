import { getRepairPool } from './repair-db'
import { Pool, PoolClient } from 'pg'
import type {
  SyncBatch,
  SyncLog,
  Patent,
  PatentListItem,
  ParsedPatent,
  DashboardStats,
  PatentFilter,
  PaginatedResponse,
  BatchStatus,
  LogLevel,
  PatentType,
  PatentApplicantRow,
  PatentAgentRow,
  PatentCitationRow,
  PatentClaimRow,
  PatentImage,
  PatentImportFailure,
  PatentImportResult,
  ClassificationFilter,
  ClassificationRow,
  ClassificationSemanticRow,
  ClassificationTreeNode,
  ClassificationTreeResponse,
} from '@/types'
import { searchSimilarClassifications } from './classification-vector-search'
import { getEmbeddingDimensions } from './embedding'
import { buildPatentSearchExpressionCondition } from './patent-search-expression'
import { applicationKey, applicationSql } from '../features/historical-import/identity'
import {
  getClassificationAncestorCodeNorms,
  getClassificationDepth,
  getClassificationParentCodeNorm,
  normalizeClassificationCodeNorm,
  splitClassificationCode,
} from './classification-code'

function getConnectionString(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  const host = process.env.CNIPA_PG_HOST
  const port = process.env.CNIPA_PG_PORT || '5432'
  const db = process.env.CNIPA_PG_DB
  const user = process.env.CNIPA_PG_USER
  const password = process.env.CNIPA_PG_PASSWORD
  if (host && db && user) {
    return `postgresql://${user}:${password}@${host}:${port}/${db}`
  }
  return ''
}

export function isDbConfigured(): boolean {
  return !!(
    process.env.DATABASE_URL ||
    (process.env.CNIPA_PG_HOST && process.env.CNIPA_PG_USER)
  )
}

function patentNumberVariants(number:string):string[] {
  return [number, ...['CN','Cn','cN','cn'].map(prefix=>prefix+number)]
}

export async function getSmsReviewSource(number: string) {
  const match=/^CN(\d{7,12})([ABCUSY]\d?)$/.exec(number)
  if(!match) throw new Error('请输入完整公开号')
  const patent=await getRepairPool().query<{id:string;batch_id:string;description:unknown}>(`SELECT id,batch_id,description FROM cnipa.patent WHERE doc_number=ANY($1::text[]) AND upper(kind)=$2`,[patentNumberVariants(match[1]),match[2]])
  if(patent.rowCount!==1) throw new Error('公开号没有唯一对应的专利，请检查批次')
  const images=await getRepairPool().query<{file_name:string}>(`SELECT DISTINCT file_name FROM cnipa.patent_image WHERE patent_id=$1 AND NOT is_abstract AND file_name ~* '^SMS_[1-9][0-9]*\\.JPG$'`,[patent.rows[0].id])
  return {batch:patent.rows[0].batch_id,description:patent.rows[0].description,originalNames:images.rows.map(row=>row.file_name.toUpperCase())}
}

// Load once per continuous run, before deleting SMS images or downloading PDFs.
export async function getCompletedDrawingRepairs() {
  const pool=getRepairPool()
  const table=await pool.query("SELECT to_regclass('cnipa.pdf_image_repair_backup') AS name")
  if(!table.rows[0].name) return new Set<string>()
  const result=await pool.query<{publication_number:string;batch_id:string}>(`
    SELECT b.publication_number,p.batch_id FROM cnipa.pdf_image_repair_backup b
    JOIN cnipa.patent p ON p.id=b.patent_id WHERE cardinality(b.new_image_ids)>0`)
  return new Set(result.rows.map(row=>`${row.batch_id}\0${row.publication_number}`))
}

function requireRepairPatent(count:number,batch:string) {
  if(!count) throw Object.assign(new Error(`修复库未找到批次 ${batch} 的该专利，请核对离线导入清单`),{code:'REPAIR_PATENT_MISSING'})
  if(count!==1) throw new Error(`修复库批次 ${batch} 内匹配到 ${count} 条同公开号记录，请检查重复数据`)
}

export async function getSmsCleanupPatent(number:string,batch:string) {
  const match=/^CN(\d{7,12})([ABCUSY]\d?)$/.exec(number)
  if(!match) throw new Error('请输入完整公开号')
  const result=await getRepairPool().query<{id:string}>(`SELECT id FROM cnipa.patent WHERE batch_id=$1 AND doc_number=ANY($2::text[]) AND upper(kind)=$3`,[batch,patentNumberVariants(match[1]),match[2]])
  requireRepairPatent(result.rows.length,batch)
  return result.rows[0].id
}

export async function getSmsOriginals(number:string) {
  const match=/^CN(\d{7,12})([ABCUSY]\d?)$/.exec(number)
  if(!match) throw new Error('请输入完整公开号')
  const p=await getRepairPool().query<{id:string;batch_id:string}>(`SELECT id,batch_id FROM cnipa.patent WHERE doc_number=ANY($1::text[]) AND upper(kind)=$2`,[patentNumberVariants(match[1]),match[2]])
  if(p.rowCount!==1) throw new Error('公开号没有唯一对应的专利')
  const r=await getRepairPool().query<{id:string;file_name:string;oss_key:string;asset_id:string;is_abstract:boolean;image_role:string;asset_key:string|null}>(`SELECT i.id,i.file_name,i.oss_key,i.asset_id,i.is_abstract,i.image_role,a.oss_key asset_key FROM cnipa.patent_image i LEFT JOIN cnipa.image_asset a ON a.id=i.asset_id WHERE i.patent_id=$1 AND i.file_name ~* '^SMS_[1-9][0-9]*\\.JPG$'`,[p.rows[0].id])
  return {patentId:p.rows[0].id,batch:p.rows[0].batch_id,images:r.rows}
}

export async function getPatentDrawingKeys(number:string,batch:string) {
  const match=/^CN(\d{7,12})([ABCUSY]\d?)$/.exec(number)
  if(!match) throw new Error('请输入完整公开号')
  const result=await getRepairPool().query<{id:string;oss_key:string|null}>(`
    SELECT p.id,COALESCE(a.oss_key,i.oss_key) AS oss_key FROM cnipa.patent p
    LEFT JOIN cnipa.patent_image i ON i.patent_id=p.id AND i.image_role='drawing' AND NOT i.is_abstract
    LEFT JOIN cnipa.image_asset a ON a.id=i.asset_id
    WHERE p.batch_id=$1 AND p.doc_number=ANY($2::text[]) AND upper(p.kind)=$3`,[batch,patentNumberVariants(match[1]),match[2]])
  requireRepairPatent(new Set(result.rows.map(row=>row.id)).size,batch)
  if(result.rows.some(row=>!row.oss_key)) throw new Error('修复库未找到完整的旧附图关联，请核对导入数据')
  return result.rows.map(row=>row.oss_key!)
}

export async function getSmsExternalReferences(patentId:string,ids:string[],assetIds:string[],keys:string[]) {
  const refs=await getRepairPool().query<{n:number}>(`SELECT count(*)::int n FROM cnipa.patent_image WHERE (asset_id=ANY($1::uuid[]) OR lower(oss_key)=ANY($2::text[])) AND NOT (id=ANY($3::uuid[]))`,[assetIds,keys.map(key=>key.toLowerCase()),ids])
  const abstract=await getRepairPool().query<{n:number}>(`SELECT count(*)::int n FROM cnipa.patent WHERE lower(abstract_fig_key)=ANY($1::text[]) OR (id=$2 AND lower(abstract_fig_key)=ANY($3::text[]))`,[keys.map(key=>key.toLowerCase()),patentId,keys.map(key=>key.split('/').at(-1)!.toLowerCase())])
  return refs.rows[0].n+abstract.rows[0].n
}

const pool = new Pool({
  connectionString: getConnectionString() || undefined,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
})

export function acquireSmsUpdateClient() { return getRepairPool().connect() }

let databaseInitialization: Promise<void> | null = null

type DependentView = {
  schema_name: string
  view_name: string
  definition: string
}

// 濞村鐦弫鐗堝祦鎼存捁绻涢幒?
export async function testConnection(): Promise<{
  success: boolean
  error?: string
}> {
  try {
    const client = await pool.connect()
    await client.query('SELECT 1')
    client.release()
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }
  }
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

function getQualifiedName(schema: string, name: string): string {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`
}

async function getDependentViewsForColumns(
  client: PoolClient,
  schema: string,
  table: string,
  columns: string[],
): Promise<DependentView[]> {
  const { rows } = await client.query<DependentView>(
    `SELECT DISTINCT view_ns.nspname AS schema_name,
            view_cls.relname AS view_name,
            pg_get_viewdef(view_cls.oid, true) AS definition
       FROM pg_depend dep
       JOIN pg_rewrite rewrite ON rewrite.oid = dep.objid
       JOIN pg_class view_cls ON view_cls.oid = rewrite.ev_class
       JOIN pg_namespace view_ns ON view_ns.oid = view_cls.relnamespace
       JOIN pg_class table_cls ON table_cls.oid = dep.refobjid
       JOIN pg_namespace table_ns ON table_ns.oid = table_cls.relnamespace
       JOIN pg_attribute attr
         ON attr.attrelid = table_cls.oid AND attr.attnum = dep.refobjsubid
      WHERE table_ns.nspname = $1
        AND table_cls.relname = $2
        AND attr.attname = ANY($3)
        AND view_cls.relkind = 'v'
      ORDER BY view_ns.nspname, view_cls.relname`,
    [schema, table, columns],
  )
  return rows
}

// 娴犲懎婀崚妤€鐡ㄩ崷銊ょ瑬缁鐎锋稉宥嗘Ц text 閺冭埖澧?ALTER閿涘矂浼╅崗宥嗙槨濞喡ゎ嚞濮瑰倿鍣告径?DDL
async function alterColumnsToTextIfNeeded(
  client: PoolClient,
  tableFqcn: string,
  columns: string[],
): Promise<void> {
  const [schema, table] = tableFqcn.split('.')
  const { rows } = await client.query(
    `SELECT column_name, data_type FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2 AND column_name = ANY($3)`,
    [schema, table, columns],
  )
  const needsAlter = rows
    .filter(
      (r: { column_name: string; data_type: string }) => r.data_type !== 'text',
    )
    .map((r: { column_name: string }) => r.column_name)
  if (needsAlter.length === 0) return
  const alters = needsAlter.map(
    (c) => `ALTER COLUMN ${c} TYPE TEXT USING ${c}::TEXT`,
  )
  const dependentViews = await getDependentViewsForColumns(
    client,
    schema,
    table,
    needsAlter,
  )

  const droppedViews: DependentView[] = []
  try {
    for (const view of dependentViews) {
      await client.query(
        `DROP VIEW ${getQualifiedName(view.schema_name, view.view_name)}`,
      )
      droppedViews.push(view)
    }

    await client.query(`ALTER TABLE ${tableFqcn} ${alters.join(', ')}`)
  } finally {
    for (const view of droppedViews) {
      await client.query(
        `CREATE VIEW ${getQualifiedName(view.schema_name, view.view_name)} AS ${view.definition}`,
      )
    }
  }
}

async function relaxPatentKindConstraintIfNeeded(
  client: PoolClient,
): Promise<void> {
  const { rows } = await client.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid, true) AS definition
       FROM pg_constraint
      WHERE conrelid = to_regclass('cnipa.patent')
        AND conname = 'chk_patent_kind'
        AND contype = 'c'`,
  )
  if (rows.length === 0) return

  const definition = rows[0]?.definition ?? ''
  if (definition.includes('kind ~')) return

  await client.query('ALTER TABLE cnipa.patent DROP CONSTRAINT chk_patent_kind')
  await client.query(
    `ALTER TABLE cnipa.patent
       ADD CONSTRAINT chk_patent_kind
       CHECK (kind ~ '^[A-Za-z0-9]{1,4}$')`,
  )
}

// 閸掓繂顫愰崠鏍ㄦ殶閹诡喖绨辩悰顭掔礄public: sync_batches + sync_logs; cnipa: patent + 鐎涙劘銆冮敍?
async function runDatabaseInitialization(): Promise<void> {
  const client = await pool.connect()
  try {
    // === public schema: sync_batches ===
    await client.query(`
      CREATE TABLE IF NOT EXISTS sync_batches (
        batch_code      VARCHAR(100) PRIMARY KEY,
        data_type       TEXT NOT NULL,
        ftp_folder      VARCHAR(500),
        status          VARCHAR(20) DEFAULT 'pending',
        total_files     INTEGER DEFAULT 0,
        processed_files INTEGER DEFAULT 0,
        total_patents   INTEGER DEFAULT 0,
        imported_patents INTEGER DEFAULT 0,
        error_message   TEXT,
        started_at      TIMESTAMP,
        completed_at    TIMESTAMP,
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)


    await client.query(`
      ALTER TABLE sync_batches
        ALTER COLUMN data_type TYPE TEXT USING data_type::TEXT
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS sync_logs (
        id          SERIAL PRIMARY KEY,
        batch_code  VARCHAR(100) REFERENCES sync_batches(batch_code) ON DELETE CASCADE,
        level       VARCHAR(10),
        message     TEXT,
        details     JSONB,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)

    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_sync_logs_batch_code ON sync_logs(batch_code)',
    )

    // 自动同步任务与既有的手动流程隔离：仅新建批次或用户明确触发时写入。
    // 不接管历史 sync_job_tasks，避免遗留任务在服务启动后被误执行。
    await client.query(`
      CREATE TABLE IF NOT EXISTS auto_sync_tasks (
        id                BIGSERIAL PRIMARY KEY,
        batch_code        VARCHAR(100) NOT NULL REFERENCES sync_batches(batch_code) ON DELETE CASCADE,
        stage             VARCHAR(20) NOT NULL CHECK (stage IN ('download', 'process', 'import', 'cleanup')),
        queue_version     INTEGER NOT NULL DEFAULT 1,
        status            VARCHAR(20) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
        priority          INTEGER NOT NULL DEFAULT 0,
        attempt_count     INTEGER NOT NULL DEFAULT 0,
        max_attempts      INTEGER NOT NULL DEFAULT 3,
        next_run_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        worker_id         VARCHAR(120),
        lease_expires_at  TIMESTAMP,
        heartbeat_at      TIMESTAMP,
        cancel_requested  BOOLEAN NOT NULL DEFAULT FALSE,
        last_error        TEXT,
        progress_details  JSONB,
        created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        started_at        TIMESTAMP,
        completed_at      TIMESTAMP,
        updated_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(batch_code, stage, queue_version)
      )
    `)
    await client.query(`
      ALTER TABLE auto_sync_tasks
        ADD COLUMN IF NOT EXISTS manual_override BOOLEAN NOT NULL DEFAULT FALSE
    `)
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_auto_sync_tasks_claim
         ON auto_sync_tasks (queue_version, stage, status, next_run_at, priority DESC, id)`,
    )
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_auto_sync_tasks_batch
         ON auto_sync_tasks (batch_code, queue_version, status)`,
    )

    // === cnipa schema ===
    await client.query('CREATE SCHEMA IF NOT EXISTS cnipa')
    await client.query(`CREATE TABLE IF NOT EXISTS cnipa.ftp_import_skipped (
      batch_code VARCHAR(100) NOT NULL REFERENCES sync_batches(batch_code) ON DELETE CASCADE,
      doc_number TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(batch_code,doc_number,kind)
    )`)

    // 娑撴槒銆冮敍姘弿閺傜増鏆熼幑顔肩氨閺冨爼娓剁憰浣稿灡瀵?
    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        doc_number      TEXT NOT NULL,
        kind            TEXT,
        pub_country     TEXT,
        pub_date        TEXT,
        app_number      TEXT,
        app_date        TEXT,
        app_country     TEXT,
        app_type        TEXT,
        title           TEXT,
        abstract        TEXT,
        description     JSONB,
        claims          JSONB,
        status          TEXT,
        lang            TEXT,
        abstract_fig_key TEXT,
        batch_id        VARCHAR(100) REFERENCES sync_batches(batch_code) ON DELETE CASCADE,
        source_file     TEXT,
        grant_number    TEXT,
        grant_date      TEXT,
        priority_info   JSONB,
        claim_count     INTEGER,
        independent_claim_count INTEGER,
        raw_xml         TEXT,
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(doc_number, kind)
      )
    `)

    // 閸忕厧顔愰弮褍绨?娑撳搫鍑￠張澶夌瑩閸掆晞銆冪悰銉ュ帠閺傛澘顤冮崚?lang/claim_count/independent_claim_count)
    await client.query(`
      ALTER TABLE cnipa.patent
        ADD COLUMN IF NOT EXISTS lang TEXT,
        ADD COLUMN IF NOT EXISTS claim_count INTEGER,
        ADD COLUMN IF NOT EXISTS independent_claim_count INTEGER
    `)

    // 閸忕厧顔愰弮褍绨遍惃?CHAR(1) kind 閸掓绱盋NIPA 閹哄牊娼堥崗顒€鎲￠崣顖濆厴閸戣櫣骞?B8閵嗕竻9 缁涘顦跨€涙顑?kind
    await alterColumnsToTextIfNeeded(client, 'cnipa.patent', ['kind'])
    await relaxPatentKindConstraintIfNeeded(client)

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent_applicant (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        patent_id   UUID NOT NULL REFERENCES cnipa.patent(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        address     TEXT,
        province    TEXT,
        city        TEXT,
        county      TEXT,
        postcode    TEXT,
        country     TEXT
      )
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pa_patent_id ON cnipa.patent_applicant(patent_id)',
    )
    await alterColumnsToTextIfNeeded(client, 'cnipa.patent_applicant', [
      'name',
      'address',
      'province',
      'city',
      'county',
      'postcode',
      'country',
    ])
    // 閸忕厧顔愰弮褍绨?patent_applicant 鐞涖儱鍘?country 閸?
    await client.query(`
      ALTER TABLE cnipa.patent_applicant
        ADD COLUMN IF NOT EXISTS country TEXT
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent_inventor (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        patent_id   UUID NOT NULL REFERENCES cnipa.patent(id) ON DELETE CASCADE,
        name        TEXT NOT NULL
      )
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pi_patent_id ON cnipa.patent_inventor(patent_id)',
    )

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent_agent (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        patent_id   UUID NOT NULL REFERENCES cnipa.patent(id) ON DELETE CASCADE,
        agency      TEXT,
        agent       TEXT
      )
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pag_patent_id ON cnipa.patent_agent(patent_id)',
    )

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.ipc_classification (
        code_norm       TEXT PRIMARY KEY,
        code            TEXT NOT NULL,
        source_code     TEXT NOT NULL,
        version         TEXT NOT NULL,
        section         CHAR(1),
        class_code      TEXT,
        subclass        TEXT,
        main_group      TEXT,
        subgroup        TEXT,
        level           INTEGER,
        title_en        TEXT NOT NULL,
        title_zh        TEXT,
        title_zh_source TEXT,
        source_file     TEXT,
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT chk_ipc_title_zh_source
          CHECK (title_zh_source IS NULL OR title_zh_source IN ('cnipa', 'manual', 'machine'))
      )
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_ipc_classification_section ON cnipa.ipc_classification(section)',
    )
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_ipc_classification_class_code ON cnipa.ipc_classification(class_code)',
    )
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_ipc_classification_subclass ON cnipa.ipc_classification(subclass)',
    )

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.cpc_classification (
        code_norm       TEXT PRIMARY KEY,
        code            TEXT NOT NULL,
        source_code     TEXT NOT NULL,
        version         TEXT NOT NULL,
        section         CHAR(1),
        class_code      TEXT,
        subclass        TEXT,
        main_group      TEXT,
        subgroup        TEXT,
        level           INTEGER,
        title_en        TEXT NOT NULL,
        title_zh        TEXT,
        title_zh_source TEXT,
        source_file     TEXT,
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT chk_cpc_title_zh_source
          CHECK (title_zh_source IS NULL OR title_zh_source IN ('official', 'manual', 'machine'))
      )
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_cpc_classification_section ON cnipa.cpc_classification(section)',
    )
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_cpc_classification_class_code ON cnipa.cpc_classification(class_code)',
    )
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_cpc_classification_subclass ON cnipa.cpc_classification(subclass)',
    )

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent_ipc (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        patent_id   UUID NOT NULL REFERENCES cnipa.patent(id) ON DELETE CASCADE,
        ipc_code    TEXT NOT NULL,
        code_norm   TEXT NOT NULL
      )
    `)
    await client.query(`
      ALTER TABLE cnipa.patent_ipc 
        ADD COLUMN IF NOT EXISTS code_norm TEXT NOT NULL DEFAULT ''
    `)
    await client.query(`
      UPDATE cnipa.patent_ipc 
         SET code_norm = regexp_replace(ipc_code, '\\s+', '', 'g')::TEXT 
       WHERE code_norm = ''
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pic_patent_id ON cnipa.patent_ipc(patent_id)',
    )
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pic_code_norm ON cnipa.patent_ipc(code_norm)',
    )

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent_citation (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        patent_id   UUID NOT NULL REFERENCES cnipa.patent(id) ON DELETE CASCADE,
        country     TEXT,
        doc_number  TEXT,
        kind        TEXT,
        pub_date    DATE
      )
    `)
    // 閸欐垶妲戦幒鍫熸綀瀵洜鏁ら弬鍥╁盀閸欘垵鍏橀崠鍛儓 A1閵嗕竻2 缁涘顦跨€涙顑?kind閿涙稑鍚嬬€硅妫惔鎾舵畱 CHAR(1) 閸掓ぜ鈧?
    await alterColumnsToTextIfNeeded(client, 'cnipa.patent_citation', ['kind'])
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pc_patent_id ON cnipa.patent_citation(patent_id)',
    )

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent_examiner (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        patent_id   UUID NOT NULL REFERENCES cnipa.patent(id) ON DELETE CASCADE,
        name        TEXT NOT NULL
      )
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pe_patent_id ON cnipa.patent_examiner(patent_id)',
    )

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent_assignee (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        patent_id   UUID NOT NULL REFERENCES cnipa.patent(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        address     TEXT,
        province    TEXT,
        city        TEXT,
        postcode    TEXT,
        country     TEXT
      )
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pas_patent_id ON cnipa.patent_assignee(patent_id)',
    )
    await alterColumnsToTextIfNeeded(client, 'cnipa.patent_assignee', [
      'name',
      'address',
      'province',
      'city',
      'postcode',
      'country',
    ])
    // 閸忕厧顔愰弮褍绨?patent_assignee 鐞涖儱鍘?country 閸?
    await client.query(`
      ALTER TABLE cnipa.patent_assignee
        ADD COLUMN IF NOT EXISTS country TEXT
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent_claim (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        patent_id   UUID NOT NULL REFERENCES cnipa.patent(id) ON DELETE CASCADE,
        claim_num   INTEGER NOT NULL,
        claim_text  TEXT NOT NULL,
        is_independent BOOLEAN NOT NULL DEFAULT FALSE
      )
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pcl_patent_id ON cnipa.patent_claim(patent_id)',
    )
    // 閸忕厧顔愰弮褍绨?patent_claim 鐞涖儱鍘?is_independent 閸?
    await client.query(`
      ALTER TABLE cnipa.patent_claim
        ADD COLUMN IF NOT EXISTS is_independent BOOLEAN NOT NULL DEFAULT FALSE
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.image_asset (
        id              UUID DEFAULT gen_random_uuid() PRIMARY KEY USING INDEX TABLESPACE pg_default,
        oss_key         TEXT NOT NULL UNIQUE USING INDEX TABLESPACE pg_default,
        content_hash    TEXT NOT NULL,
        perceptual_hash TEXT,
        content_type    TEXT NOT NULL,
        size            INTEGER NOT NULL,
        width           INTEGER,
        height          INTEGER,
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_image_asset_content_hash ON cnipa.image_asset(content_hash) TABLESPACE pg_default',
    )
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_image_asset_perceptual_hash ON cnipa.image_asset(perceptual_hash) TABLESPACE pg_default',
    )

    await client.query(`
      CREATE TABLE IF NOT EXISTS cnipa.patent_image (
        id           UUID DEFAULT gen_random_uuid() PRIMARY KEY USING INDEX TABLESPACE pg_default,
        patent_id    UUID NOT NULL REFERENCES cnipa.patent(id) ON DELETE CASCADE,
        asset_id     UUID NOT NULL REFERENCES cnipa.image_asset(id) ON DELETE RESTRICT,
        file_name    TEXT NOT NULL,
        oss_key      TEXT,
        content_type TEXT,
        size         INTEGER,
        width        INTEGER,
        height       INTEGER,
        is_abstract  BOOLEAN NOT NULL DEFAULT FALSE,
        image_role   TEXT NOT NULL DEFAULT 'drawing',
        figure_label TEXT,
        source_section TEXT,
        display_rotation INTEGER NOT NULL DEFAULT 0,
        match_method TEXT,
        match_score DOUBLE PRECISION,
        matched_file_name TEXT,
        sort_order   INTEGER,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
    await client.query(`
      ALTER TABLE cnipa.patent_image
        ADD COLUMN IF NOT EXISTS asset_id UUID REFERENCES cnipa.image_asset(id) ON DELETE RESTRICT,
        ADD COLUMN IF NOT EXISTS sort_order INTEGER,
        ADD COLUMN IF NOT EXISTS oss_key TEXT,
        ADD COLUMN IF NOT EXISTS content_type TEXT,
        ADD COLUMN IF NOT EXISTS size INTEGER,
        ADD COLUMN IF NOT EXISTS width INTEGER,
        ADD COLUMN IF NOT EXISTS height INTEGER,
        ADD COLUMN IF NOT EXISTS image_role TEXT NOT NULL DEFAULT 'drawing',
        ADD COLUMN IF NOT EXISTS figure_label TEXT,
        ADD COLUMN IF NOT EXISTS source_section TEXT,
        ADD COLUMN IF NOT EXISTS display_rotation INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS match_method TEXT,
        ADD COLUMN IF NOT EXISTS match_score DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS matched_file_name TEXT
    `)
    await client.query('DROP INDEX IF EXISTS cnipa.idx_pimg_oss_key')
    await client.query(`
      INSERT INTO cnipa.image_asset (
        oss_key,
        content_hash,
        content_type,
        size,
        width,
        height
      )
      SELECT DISTINCT
        pimg.oss_key,
        'legacy:' || md5(pimg.oss_key),
        COALESCE(pimg.content_type, 'image/jpeg'),
        COALESCE(pimg.size, 0),
        pimg.width,
        pimg.height
      FROM cnipa.patent_image pimg
      WHERE pimg.asset_id IS NULL AND pimg.oss_key IS NOT NULL
      ON CONFLICT (oss_key) DO NOTHING
    `)
    await client.query(`
      UPDATE cnipa.patent_image pimg
         SET asset_id = asset.id
        FROM cnipa.image_asset asset
       WHERE pimg.asset_id IS NULL
         AND pimg.oss_key = asset.oss_key
    `)
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pimg_patent_id ON cnipa.patent_image(patent_id) TABLESPACE pg_default',
    )
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pimg_asset_id ON cnipa.patent_image(asset_id) TABLESPACE pg_default',
    )
  } finally {
    client.release()
  }
}

export function initializeDatabase(): Promise<void> {
  if (databaseInitialization) return databaseInitialization

  const initialization = runDatabaseInitialization()
  databaseInitialization = initialization

  void initialization.catch(() => {
    // 初始化失败时允许后续请求在数据库恢复后重新尝试。
    if (databaseInitialization === initialization) {
      databaseInitialization = null
    }
  })

  return initialization
}

// ============ Batch 閹垮秳缍旈敍鍧blic schema閿涘奔绗夐崣姗堢礆 ============

export async function createBatch(
  batchCode: string,
  dataType: PatentType,
  ftpFolder?: string,
): Promise<SyncBatch> {
  const result = await pool.query<SyncBatch>(
    `INSERT INTO sync_batches (batch_code, data_type, ftp_folder)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [batchCode, dataType, ftpFolder || null],
  )
  return result.rows[0]
}

export async function getBatchByCode(code: string): Promise<SyncBatch | null> {
  const result = await pool.query<SyncBatch>(
    'SELECT * FROM sync_batches WHERE batch_code = $1',
    [code],
  )
  return result.rows[0] || null
}

export async function getBatchByFtpFolder(
  ftpFolder: string,
): Promise<SyncBatch | null> {
  const result = await pool.query<SyncBatch>(
    'SELECT * FROM sync_batches WHERE ftp_folder = $1 ORDER BY created_at DESC LIMIT 1',
    [ftpFolder],
  )
  return result.rows[0] || null
}

export async function getAllBatches(
  page = 1,
  limit = 20,
  status?: BatchStatus,
  activeOnly = false,
): Promise<PaginatedResponse<SyncBatch>> {
  const offset = (page - 1) * limit
  // Historical imports also create announcement batches in sync_batches.
  const conditions = [
    "NULLIF(BTRIM(ftp_folder), '') IS NOT NULL",
    "batch_code NOT LIKE 'HIST-%'",
  ]
  const params: string[] = []

  if (activeOnly) {
    conditions.push("status IN ('downloading', 'processing', 'importing')")
  } else if (status) {
    conditions.push('status = $1')
    params.push(status)
  }

  const whereClause = `WHERE ${conditions.join(' AND ')}`
  const countResult = await pool.query(
    `SELECT COUNT(*) FROM sync_batches ${whereClause}`,
    params,
  )
  const total = parseInt(countResult.rows[0].count)

  const result = await pool.query<SyncBatch>(
    `SELECT * FROM sync_batches ${whereClause}
     ORDER BY created_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  )

  return {
    items: result.rows,
    total,
    page,
    limit,
    total_pages: Math.ceil(total / limit),
  }
}

export async function updateBatchStatus(
  batchCode: string,
  status: BatchStatus,
  errorMessage?: string,
): Promise<void> {
  const updates: string[] = ['status = $2']
  const params: (string | null)[] = [batchCode, status]

  if (
    status === 'downloading' ||
    status === 'processing' ||
    status === 'importing'
  ) {
    if (!(await getBatchStartedAt(batchCode))) {
      updates.push('started_at = CURRENT_TIMESTAMP')
    }
  }

  if (status === 'completed' || status === 'failed') {
    updates.push('completed_at = CURRENT_TIMESTAMP')
  }

  if (errorMessage !== undefined) {
    params.push(errorMessage)
    updates.push(`error_message = $${params.length}`)
  }

  await pool.query(
    `UPDATE sync_batches SET ${updates.join(', ')} WHERE batch_code = $1`,
    params,
  )
}

async function getBatchStartedAt(batchCode: string): Promise<Date | null> {
  const result = await pool.query(
    'SELECT started_at FROM sync_batches WHERE batch_code = $1',
    [batchCode],
  )
  return result.rows[0]?.started_at || null
}

export async function updateBatchProgress(
  batchCode: string,
  totalFiles?: number,
  processedFiles?: number,
  totalPatents?: number,
  importedPatents?: number,
): Promise<void> {
  const updates: string[] = []
  const params: (string | number)[] = [batchCode]

  if (totalFiles !== undefined) {
    params.push(totalFiles)
    updates.push(`total_files = $${params.length}`)
  }
  if (processedFiles !== undefined) {
    params.push(processedFiles)
    updates.push(`processed_files = $${params.length}`)
  }
  if (totalPatents !== undefined) {
    params.push(totalPatents)
    updates.push(`total_patents = $${params.length}`)
  }
  if (importedPatents !== undefined) {
    params.push(importedPatents)
    updates.push(`imported_patents = $${params.length}`)
  }

  if (updates.length > 0) {
    await pool.query(
      `UPDATE sync_batches SET ${updates.join(', ')} WHERE batch_code = $1`,
      params,
    )
  }
}

export async function countImportedPatentsByBatch(
  batchCode: string,
): Promise<number> {
  const result = await pool.query(
    `SELECT COUNT(*) FROM (SELECT doc_number,kind FROM cnipa.patent WHERE batch_id=$1 UNION SELECT doc_number,kind FROM cnipa.ftp_import_skipped WHERE batch_code=$1) processed`,
    [batchCode],
  )
  return parseInt(result.rows[0].count)
}

export async function getImportedPatentKeysByBatch(
  batchCode: string,
): Promise<Set<string>> {
  const result = await pool.query<{ doc_number: string; kind: string }>(
    'SELECT doc_number, kind FROM cnipa.patent WHERE batch_id = $1 UNION SELECT doc_number, kind FROM cnipa.ftp_import_skipped WHERE batch_code = $1',
    [batchCode],
  )
  return new Set(result.rows.map((row) => `${row.doc_number}\u0000${row.kind}`))
}

async function deletePatentsByBatch(
  client: PoolClient,
  batchCode: string,
): Promise<number> {
  const result = await client.query<{ count: string }>(
    `WITH deleted AS (
       DELETE FROM cnipa.patent
       WHERE batch_id = $1
       RETURNING id
     )
     SELECT COUNT(*) AS count FROM deleted`,
    [batchCode],
  )
  return parseInt(result.rows[0]?.count || '0')
}

export async function deleteBatch(batchCode: string): Promise<{
  deletedPatents: number
}> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const deletedPatents = await deletePatentsByBatch(client, batchCode)
    await client.query('DELETE FROM sync_batches WHERE batch_code = $1', [
      batchCode,
    ])
    await client.query('COMMIT')
    return { deletedPatents }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

// ============ Patent 閹垮秳缍旈敍鍧坣ipa schema閿?============

function buildMultiRowInsert(
  table: string,
  columns: string[],
  rows: unknown[][],
): { sql: string; params: unknown[] } | null {
  if (rows.length === 0) return null
  const colCount = columns.length
  const MAX_PARAMS = 30000
  if (rows.length * colCount > MAX_PARAMS) {
    const chunkSize = Math.floor(MAX_PARAMS / colCount)
    const chunk = rows.slice(0, chunkSize)
    return buildMultiRowInsert(table, columns, chunk)
  }
  const placeholders = rows.map((_, ri) => {
    const base = ri * colCount
    return '(' + columns.map((_, ci) => `$${base + ci + 1}`).join(',') + ')'
  })
  return {
    sql: `INSERT INTO ${table} (${columns.join(',')}) VALUES ${placeholders.join(',')}`,
    params: rows.flat(),
  }
}

async function multiRowInsert(
  client: PoolClient,
  table: string,
  columns: string[],
  rows: unknown[][],
): Promise<void> {
  const colCount = columns.length
  const MAX_PARAMS = 30000
  const chunkSize = Math.max(1, Math.floor(MAX_PARAMS / colCount))
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize)
    const q = buildMultiRowInsert(table, columns, chunk)
    if (q) await client.query(q.sql, q.params)
  }
}

function uniqueRows(rows: unknown[][]): unknown[][] {
  const seen = new Set<string>()
  return rows.filter((row) => {
    const key = JSON.stringify(row)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function uniqueRowsByColumn(rows: unknown[][], columnIndex: number): unknown[][] {
  const seen = new Set<unknown>()
  return rows.filter((row) => {
    const key = row[columnIndex]
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

async function upsertImageAssets(
  client: PoolClient,
  rows: unknown[][],
): Promise<Map<string, string>> {
  const uniqueAssetRows = uniqueRowsByColumn(rows, 0)
  const assetIdsByOssKey = new Map<string, string>()
  if (uniqueAssetRows.length === 0) return assetIdsByOssKey

  const columns = [
    'oss_key',
    'content_hash',
    'perceptual_hash',
    'content_type',
    'size',
    'width',
    'height',
  ]
  const colCount = columns.length
  const MAX_PARAMS = 30000
  const chunkSize = Math.max(1, Math.floor(MAX_PARAMS / colCount))

  for (let offset = 0; offset < uniqueAssetRows.length; offset += chunkSize) {
    const chunk = uniqueAssetRows.slice(offset, offset + chunkSize)
    const q = buildMultiRowInsert('cnipa.image_asset', columns, chunk)
    if (!q) continue
    const result = await client.query<{ id: string; oss_key: string }>(
      `${q.sql}
       ON CONFLICT (oss_key) DO UPDATE SET
         content_hash = EXCLUDED.content_hash,
         perceptual_hash = COALESCE(EXCLUDED.perceptual_hash, cnipa.image_asset.perceptual_hash),
         content_type = EXCLUDED.content_type,
         size = EXCLUDED.size,
         width = EXCLUDED.width,
         height = EXCLUDED.height
       RETURNING id, oss_key`,
      q.params,
    )
    for (const row of result.rows) {
      assetIdsByOssKey.set(row.oss_key, row.id)
    }
  }

  return assetIdsByOssKey
}

function getPatentKind(p: ParsedPatent): string {
  return (
    p.kind ||
    (p.patent_type === 'invention'
      ? 'B'
      : p.patent_type === 'invention_application'
        ? 'A'
        : 'U')
  )
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error'
}

function getPatentImportFailure(
  patent: ParsedPatent,
  error: unknown,
): PatentImportFailure {
  return {
    patent_number: patent.patent_number,
    kind: getPatentKind(patent),
    title: patent.title,
    source_file: patent.source_file || null,
    error: getErrorMessage(error),
  }
}

function getPatentDescriptionJson(p: ParsedPatent): string | null {
  const descJson: Record<string, unknown> = {}
  if (p.description_structured) {
    const d = p.description_structured
    if (d.technical_field) descJson.technical_field = d.technical_field
    if (d.background_art) descJson.background_art = d.background_art
    if (d.disclosure) descJson.disclosure = d.disclosure
    if (d.technical_problem) descJson.technical_problem = d.technical_problem
    if (d.technical_solution) descJson.technical_solution = d.technical_solution
    if (d.beneficial_effect) descJson.beneficial_effect = d.beneficial_effect
    if (d.drawings_description)
      descJson.drawings_description = d.drawings_description
    if (d.embodiment) descJson.embodiment = d.embodiment
    if (d.referenced_documents && d.referenced_documents.length > 0)
      descJson.referenced_documents = d.referenced_documents
  }
  return Object.keys(descJson).length > 0 ? JSON.stringify(descJson) : null
}

function ftpApplicationKey(value?:string|null):string|null {
  if(!value) return null
  try {return applicationKey(value)} catch {return null}
}
const ftpCompleteGrant = (historyImages:boolean) => `NULLIF(btrim(p.title),'') IS NOT NULL AND NULLIF(p.pub_date,'') IS NOT NULL
  AND NULLIF(p.app_number,'') IS NOT NULL AND p.description IS NOT NULL
  AND regexp_replace(p.description::text,'[[:space:]]','','g') NOT IN ('null','{}','""','{"embodiment":""}')
  AND p.claims IS NOT NULL AND regexp_replace(p.claims::text,'[[:space:]]','','g') NOT IN ('null','[]','{}','""')
  AND (EXISTS(SELECT 1 FROM cnipa.patent_image i WHERE i.patent_id=p.id AND i.image_role='drawing')${historyImages ? " OR EXISTS(SELECT 1 FROM cnipa.history_import_part h WHERE h.patent_id=p.id AND h.part='images')" : ''})`

/** Build outside a transaction so existing readers and writers can continue. */
export async function ensureFtpApplicationIndex(): Promise<void> {
  const client = await pool.connect()
  let locked = false
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended('ftp-application-index', 0))")
    locked = true
    const existing = await client.query<{ valid: boolean; is_patent: boolean }>(`
      SELECT i.indisvalid AND i.indisready AS valid,
             i.indrelid = 'cnipa.patent'::regclass AS is_patent
      FROM pg_class x
      JOIN pg_namespace n ON n.oid = x.relnamespace
      JOIN pg_index i ON i.indexrelid = x.oid
      WHERE n.nspname = 'cnipa' AND x.relname = 'idx_ftp_application_core_all'
    `)
    const index = existing.rows[0]
    if (index && !index.is_patent) {
      throw new Error('FTP 申请号索引名称已被其他表使用，请检查数据库索引')
    }
    if (index?.valid) return
    if (index) {
      await client.query('DROP INDEX CONCURRENTLY cnipa.idx_ftp_application_core_all')
    }
    await client.query(`CREATE INDEX CONCURRENTLY idx_ftp_application_core_all
      ON cnipa.patent ((${applicationSql}))`)
  } finally {
    try {
      if (locked) await client.query("SELECT pg_advisory_unlock(hashtextextended('ftp-application-index', 0))")
    } finally {
      client.release()
    }
  }
}

async function removeFtpSupersededApplications(client:PoolClient,applications:string[],historyImages:boolean) {
  if(!applications.length) return
  await client.query(`WITH complete_grants AS (SELECT DISTINCT ${applicationSql} AS application FROM cnipa.patent p WHERE ${applicationSql}=ANY($1::text[]) AND upper(p.kind) ~ '^B' AND COALESCE(p.pub_country,'CN')='CN' AND ${ftpCompleteGrant(historyImages)}),
    removed AS (DELETE FROM cnipa.patent p WHERE ${applicationSql} IN (SELECT application FROM complete_grants) AND upper(p.kind) ~ '^A' AND COALESCE(p.pub_country,'CN')='CN' RETURNING p.batch_id,p.doc_number,p.kind)
    INSERT INTO cnipa.ftp_import_skipped(batch_code,doc_number,kind,reason)
    SELECT batch_id,doc_number,kind,'同申请完整授权版本已入库' FROM removed WHERE batch_id IS NOT NULL
    ON CONFLICT(batch_code,doc_number,kind) DO NOTHING`,[applications])
}

// 鐏?ParsedPatent 閸愭瑥鍙?cnipa.patent + 鐎涙劘銆?
export async function insertPatents(
  batchCode: string,
  patents: ParsedPatent[],
): Promise<PatentImportResult> {
  if (patents.length === 0) return { insertedCount: 0, failures: [] }

  const client = await pool.connect()
  let clientReleased = false
  const releaseClient = () => {
    if (!clientReleased) {
      client.release()
      clientReleased = true
    }
  }

  try {
    await client.query('BEGIN')
    const applications=[...new Set(patents.filter(p=>/^[AB]/i.test(getPatentKind(p))).map(p=>ftpApplicationKey(p.application_number)).filter((key):key is string=>!!key))].sort()
    for(const application of applications) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`CN${application}`])
    const grants=new Set<string>()
    let historyImages=false
    const applicationVersions=[...new Set(patents.filter(p=>/^A/i.test(getPatentKind(p))).map(p=>ftpApplicationKey(p.application_number)).filter((key):key is string=>!!key))]
    if(applications.length) {
      const relation=await client.query<{name:string|null}>("SELECT to_regclass('cnipa.history_import_part')::text AS name")
      historyImages=!!relation.rows[0]?.name
      if(applicationVersions.length) {
        const rows=await client.query<{application:string}>(`SELECT DISTINCT ${applicationSql} AS application FROM cnipa.patent p WHERE ${applicationSql}=ANY($1::text[]) AND upper(p.kind) ~ '^B' AND COALESCE(p.pub_country,'CN')='CN' AND ${ftpCompleteGrant(historyImages)}`,[applicationVersions])
        for(const row of rows.rows) grants.add(row.application)
      }
    }
    const skipped=patents.filter(p=>/^A/i.test(getPatentKind(p)) && grants.has(ftpApplicationKey(p.application_number)||''))
    const activePatents=patents.filter(p=>!skipped.includes(p))
    if(skipped.length) await client.query(`INSERT INTO cnipa.ftp_import_skipped(batch_code,doc_number,kind,reason) SELECT $1,x.doc_number,x.kind,'同申请完整授权版本已存在' FROM unnest($2::text[],$3::text[]) AS x(doc_number,kind) ON CONFLICT(batch_code,doc_number,kind) DO NOTHING`,[batchCode,skipped.map(p=>p.patent_number),skipped.map(p=>getPatentKind(p))])
    if(skipped.length) await removeFtpSupersededApplications(client,[...grants],historyImages)
    const mainColumns = [
      'doc_number',
      'kind',
      'pub_country',
      'pub_date',
      'app_number',
      'app_date',
      'app_country',
      'app_type',
      'title',
      'abstract',
      'description',
      'claims',
      'status',
      'lang',
      'abstract_fig_key',
      'batch_id',
      'source_file',
      'grant_number',
      'grant_date',
      'priority_info',
      'claim_count',
      'independent_claim_count',
      'raw_xml',
    ]
    const mainRows = activePatents.map((p) => [
      p.patent_number,
      getPatentKind(p),
      p.pub_country || null,
      p.publication_date || null,
      p.application_number || null,
      p.application_date || null,
      p.app_country || null,
      p.app_type || null,
      p.title,
      p.abstract || null,
      getPatentDescriptionJson(p),
      p.claims ? JSON.stringify(p.claims) : null,
      p.doc_status || null,
      p.lang || null,
      p.abstract_figure || null,
      batchCode,
      p.source_file || null,
      p.grant_number || null,
      p.grant_date || null,
      p.priority_info ? JSON.stringify(p.priority_info) : null,
      p.claim_count ?? null,
      p.independent_claim_count ?? null,
      p.raw_xml || null,
    ])
    const mainInsert = buildMultiRowInsert(
      'cnipa.patent',
      mainColumns,
      mainRows,
    )

    if (!mainInsert) {
      await client.query('COMMIT')
      return { insertedCount: skipped.length, failures: [], ...(skipped.length ? {skippedCount:skipped.length} : {}) }
    }

    const mainResult = await client.query<{
      id: string
      doc_number: string
      kind: string
      is_new: boolean
    }>(
      `${mainInsert.sql}
       ON CONFLICT (doc_number, kind) DO UPDATE SET
         title = EXCLUDED.title,
         abstract = EXCLUDED.abstract,
         app_number = COALESCE(NULLIF(EXCLUDED.app_number,''),cnipa.patent.app_number),
         pub_date = COALESCE(NULLIF(EXCLUDED.pub_date,''),cnipa.patent.pub_date),
         description = COALESCE(EXCLUDED.description, cnipa.patent.description),
         claims = EXCLUDED.claims,
         grant_number = EXCLUDED.grant_number,
         grant_date = EXCLUDED.grant_date,
         lang = EXCLUDED.lang,
         abstract_fig_key = COALESCE(NULLIF(EXCLUDED.abstract_fig_key,''),cnipa.patent.abstract_fig_key),
         batch_id = EXCLUDED.batch_id,
         source_file = EXCLUDED.source_file,
         claim_count = EXCLUDED.claim_count,
         independent_claim_count = EXCLUDED.independent_claim_count,
         updated_at = CURRENT_TIMESTAMP
       RETURNING id, doc_number, kind, (xmax = 0) AS is_new`,
      mainInsert.params,
    )

    const patentsByKey = new Map<string, ParsedPatent>()
    for (const p of activePatents) {
      patentsByKey.set(`${p.patent_number}\u0000${getPatentKind(p)}`, p)
    }

    const patentIdsByKey = new Map<string, string>()
    const updatedPatentIds: string[] = []
    for (const row of mainResult.rows) {
      patentIdsByKey.set(`${row.doc_number}\u0000${row.kind}`, row.id)
      if (!row.is_new) updatedPatentIds.push(row.id)
    }

    if (updatedPatentIds.length > 0) {
      const childTables = [
        'cnipa.patent_applicant',
        'cnipa.patent_inventor',
        'cnipa.patent_agent',
        'cnipa.patent_ipc',
        'cnipa.patent_citation',
        'cnipa.patent_examiner',
        'cnipa.patent_assignee',
        'cnipa.patent_claim',
      ]
      await client.query(
        `DELETE FROM cnipa.patent_image WHERE patent_id = ANY($1::uuid[])
         AND COALESCE(source_section,'') NOT IN ('PDF-history','PDF-repair')`,
        [updatedPatentIds],
      )
      for (const table of childTables) {
        await client.query(
          `DELETE FROM ${table} WHERE patent_id = ANY($1::uuid[])`,
          [updatedPatentIds],
        )
      }
    }

    const applicantRows: unknown[][] = []
    const inventorRows: unknown[][] = []
    const agentRows: unknown[][] = []
    const ipcRows: unknown[][] = []
    const citationRows: unknown[][] = []
    const examinerRows: unknown[][] = []
    const assigneeRows: unknown[][] = []
    const claimRows: unknown[][] = []
    const imageAssetRows: unknown[][] = []
    const imageRows: unknown[][] = []

    for (const [key, p] of patentsByKey) {
      const patentId = patentIdsByKey.get(key)
      if (!patentId) continue

      for (const a of p.applicants_structured || []) {
        applicantRows.push([
          patentId,
          a.name,
          a.address || null,
          a.province || null,
          a.city || null,
          a.county || null,
          a.postcode || null,
          a.country || null,
        ])
      }
      for (const name of p.inventors_structured || []) {
        inventorRows.push([patentId, name])
      }
      for (const a of p.agents_structured || []) {
        agentRows.push([patentId, a.agency_name || null, a.agent_name || null])
      }
      for (const code of p.ipc_codes || []) {
        let norm: string
        try {
          norm = normalizeClassificationCodeNorm(code)
        } catch {
          norm = code.replace(/\s+/g, '').toUpperCase()
        }
        ipcRows.push([patentId, code, norm])
      }
      for (const c of p.citations || []) {
        citationRows.push([
          patentId,
          c.country || null,
          c.doc_number || null,
          c.kind || null,
          c.pub_date || null,
        ])
      }
      for (const name of p.examiners || []) {
        examinerRows.push([patentId, name])
      }
      for (const a of p.assignees || []) {
        assigneeRows.push([
          patentId,
          a.name,
          a.address || null,
          a.province || null,
          a.city || null,
          a.postcode || null,
          a.country || null,
        ])
      }
      for (let ci = 0; ci < (p.claims_structured || []).length; ci++) {
        const claim = p.claims_structured?.[ci]
        if (claim)
          claimRows.push([
            patentId,
            ci + 1,
            claim.texts.join('\n'),
            claim.is_independent ?? false,
          ])
      }
      for (const image of p.images || []) {
        const contentHash = image.content_hash || 'legacy:' + image.oss_key
        imageAssetRows.push([
          image.oss_key,
          contentHash,
          image.perceptual_hash || null,
          image.content_type,
          image.size,
          image.width || null,
          image.height || null,
        ])
        imageRows.push([
          patentId,
          image.oss_key,
          image.file_name,
          image.content_type,
          image.size,
          image.width || null,
          image.height || null,
          image.is_abstract,
          image.image_role || (image.is_abstract ? 'abstract' : 'drawing'),
          image.figure_label || null,
          image.source_section || null,
          image.display_rotation || 0,
          image.match_method || null,
          image.match_score || null,
          image.matched_file_name || null,
        ])
      }
    }

    await multiRowInsert(
      client,
      'cnipa.patent_applicant',
      [
        'patent_id',
        'name',
        'address',
        'province',
        'city',
        'county',
        'postcode',
        'country',
      ],
      uniqueRows(applicantRows),
    )
    await multiRowInsert(
      client,
      'cnipa.patent_inventor',
      ['patent_id', 'name'],
      uniqueRows(inventorRows),
    )
    await multiRowInsert(
      client,
      'cnipa.patent_agent',
      ['patent_id', 'agency', 'agent'],
      uniqueRows(agentRows),
    )
    await multiRowInsert(
      client,
      'cnipa.patent_ipc',
      ['patent_id', 'ipc_code', 'code_norm'],
      uniqueRows(ipcRows),
    )
    await multiRowInsert(
      client,
      'cnipa.patent_citation',
      ['patent_id', 'country', 'doc_number', 'kind', 'pub_date'],
      uniqueRows(citationRows),
    )
    await multiRowInsert(
      client,
      'cnipa.patent_examiner',
      ['patent_id', 'name'],
      uniqueRows(examinerRows),
    )
    await multiRowInsert(
      client,
      'cnipa.patent_assignee',
      ['patent_id', 'name', 'address', 'province', 'city', 'postcode', 'country'],
      uniqueRows(assigneeRows),
    )
    await multiRowInsert(
      client,
      'cnipa.patent_claim',
      ['patent_id', 'claim_num', 'claim_text', 'is_independent'],
      uniqueRows(claimRows),
    )
    const assetIdsByOssKey = await upsertImageAssets(client, imageAssetRows)
    const retained = new Set<string>()
    if (updatedPatentIds.length && imageRows.length) {
      const saved = await client.query(
        `SELECT i.patent_id,i.image_role,i.figure_label,a.content_hash
         FROM cnipa.patent_image i JOIN cnipa.image_asset a ON a.id=i.asset_id
         WHERE i.patent_id=ANY($1::uuid[]) AND i.source_section IN ('PDF-history','PDF-repair')`,
        [updatedPatentIds],
      )
      for (const row of saved.rows)
        retained.add(JSON.stringify([row.patent_id,row.image_role,row.figure_label,row.content_hash]))
    }
    const incomingHashes = new Map(imageAssetRows.map(row => [row[0],row[1]]))
    const patentImageRows = imageRows
      .map(
        ([
          patentId,
          ossKey,
          fileName,
          contentType,
          size,
          width,
          height,
          isAbstract,
          imageRole,
          figureLabel,
          sourceSection,
          displayRotation,
          matchMethod,
          matchScore,
          matchedFileName,
        ]) => {
          const assetId = assetIdsByOssKey.get(String(ossKey))
          if (retained.has(JSON.stringify([patentId,imageRole,figureLabel,incomingHashes.get(ossKey)])))
            return null
          return assetId
            ? [
                patentId,
                assetId,
                fileName,
                ossKey,
                contentType,
                size,
                width,
                height,
                isAbstract,
                imageRole,
                figureLabel,
                sourceSection,
                displayRotation,
                matchMethod,
                matchScore,
                matchedFileName,
              ]
            : null
        },
      )
      .filter((row): row is unknown[] => row !== null)

    await multiRowInsert(
      client,
      'cnipa.patent_image',
      [
        'patent_id',
        'asset_id',
        'file_name',
        'oss_key',
        'content_type',
        'size',
        'width',
        'height',
        'is_abstract',
        'image_role',
        'figure_label',
        'source_section',
        'display_rotation',
        'match_method',
        'match_score',
        'matched_file_name',
      ],
      uniqueRows(patentImageRows),
    )

    const grantApplications=[...new Set(activePatents.filter(p=>/^B/i.test(getPatentKind(p))).map(p=>ftpApplicationKey(p.application_number)).filter((key):key is string=>!!key))]
    await removeFtpSupersededApplications(client,grantApplications,historyImages)

    await client.query('COMMIT')
    return { insertedCount: (mainResult.rowCount || 0)+skipped.length, failures: [], ...(skipped.length ? {skippedCount:skipped.length} : {}) }
  } catch (error) {
    await client.query('ROLLBACK')
    // A user-requested query cancellation must not be retried as smaller chunks.
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '57014') throw error
    if (patents.length === 1) {
      return {
        insertedCount: 0,
        failures: [getPatentImportFailure(patents[0], error)],
      }
    }

    releaseClient()
    const mid = Math.floor(patents.length / 2)
    const left = await insertPatents(batchCode, patents.slice(0, mid))
    const right = await insertPatents(batchCode, patents.slice(mid))
    return {
      insertedCount: left.insertedCount + right.insertedCount,
      failures: [...left.failures, ...right.failures],
      ...((left.skippedCount||0)+(right.skippedCount||0) ? {skippedCount:(left.skippedCount||0)+(right.skippedCount||0)} : {}),
    }
  } finally {
    releaseClient()
  }
}

// 鐏忓棙鏆熼幑顔肩氨鐞涘矁娴嗘稉?Patent 鐎电钖勯敍鍫滃瘜鐞?+ 鐎涙劘銆冮懕姘値閿?
function rowToPatent(row: Record<string, unknown>): Patent {
  return {
    id: row.id as string,
    doc_number: row.doc_number as string,
    kind: row.kind as string,
    pub_country: (row.pub_country as string) || null,
    pub_date: (row.pub_date as Date) || null,
    app_number: (row.app_number as string) || null,
    app_date: (row.app_date as Date) || null,
    app_country: (row.app_country as string) || null,
    app_type: (row.app_type as string) || null,
    title: row.title as string,
    abstract: (row.abstract as string) || null,
    description: row.description as Record<string, string> | null,
    claims: (row.claims_text as string) || (row.claims as string) || null,
    status: (row.status as string) || null,
    lang: (row.lang as string) || null,
    abstract_fig_key: (row.abstract_fig_key as string) || null,
    images: ((row.images as PatentImage[]) || []).sort((a, b) => {
      if (a.is_abstract !== b.is_abstract) return a.is_abstract ? -1 : 1
      const roleRank = (role: string | null | undefined) =>
        role === 'drawing' ? 0 : role === 'inline' ? 1 : 2
      const roleDiff = roleRank(a.image_role) - roleRank(b.image_role)
      if (roleDiff !== 0) return roleDiff
      return a.file_name.localeCompare(b.file_name)
    }),
    batch_id: (row.batch_id as string) || null,
    source_file: (row.source_file as string) || null,
    grant_number: (row.grant_number as string) || null,
    grant_date: (row.grant_date as Date) || null,
    priority_info: row.priority_info as Record<string, unknown> | null,
    claim_count: (row.claim_count as number) ?? null,
    independent_claim_count: (row.independent_claim_count as number) ?? null,
    created_at: row.created_at as Date,
    updated_at: row.updated_at as Date,
    // 鐎涙劘銆冮懕姘値閿涘牏鏁遍弻銉嚄婵夘偄鍘栭敍?
    applicants: (row.applicants as PatentApplicantRow[]) || [],
    inventors: (row.inventors as string[]) || [],
    agents: (row.agents as PatentAgentRow[]) || [],
    citations: (row.citations as PatentCitationRow[]) || [],
    examiners: (row.examiners as string[]) || [],
    assignees: (row.assignees as PatentApplicantRow[]) || [],
    ipc_codes: (row.ipc_codes as string[]) || [],
    claims_structured: ((row.claims_structured as PatentClaimRow[]) || [])
      .sort((a, b) => a.claim_num - b.claim_num),
  }
}

function rowToPatentListItem(row: Record<string, unknown>): PatentListItem {
  return {
    id: row.id as string,
    doc_number: row.doc_number as string,
    kind: row.kind as string,
    title: row.title as string,
    pub_date: (row.pub_date as Date) || null,
    grant_date: (row.grant_date as Date) || null,
    applicants: (row.applicants as PatentApplicantRow[]) || [],
  }
}

function escapeLike(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_')
}

function makeLikePattern(value: string): string {
  return `%${escapeLike(value)}%`
}

function getClassificationTableName(
  type: ClassificationFilter['type'],
): string {
  return type === 'ipc'
    ? 'cnipa.ipc_classification'
    : 'cnipa.cpc_classification'
}

export async function getClassificationList(
  filter: ClassificationFilter,
  page = 1,
  limit = 20,
): Promise<PaginatedResponse<ClassificationRow>> {
  const normalizedPage = Math.max(1, page)
  const normalizedLimit = Math.min(Math.max(1, limit), 100)
  const offset = (normalizedPage - 1) * normalizedLimit
  const tableName = getClassificationTableName(filter.type)
  const params: string[] = []
  const conditions: string[] = []
  const query = filter.q?.trim()

  if (query) {
    const codePrefix = `${escapeLike(normalizeClassificationCodeNorm(query))}%`
    params.push(codePrefix, makeLikePattern(query))
    conditions.push(`(
      code_norm ILIKE $1 ESCAPE '\\'
      OR code ILIKE $2 ESCAPE '\\'
      OR source_code ILIKE $2 ESCAPE '\\'
      OR title_en ILIKE $2 ESCAPE '\\'
      OR title_zh ILIKE $2 ESCAPE '\\'
    )`)
  }

  const whereClause =
    conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const orderPrefix = query ? `(code_norm ILIKE $1 ESCAPE '\\') DESC,` : ''

  const countResult = await pool.query(
    `SELECT COUNT(*) FROM ${tableName} ${whereClause}`,
    params,
  )
  const total = parseInt(countResult.rows[0]?.count || '0')

  const result = await pool.query<ClassificationRow>(
    `SELECT code_norm, code, source_code, version, section, class_code,
            subclass, main_group, subgroup, level, title_en, title_zh,
            title_zh_source, source_file
       FROM ${tableName}
       ${whereClause}
      ORDER BY ${orderPrefix}
               section NULLS LAST,
               class_code NULLS LAST,
               subclass NULLS LAST,
               main_group NULLS LAST,
               subgroup NULLS LAST,
               code_norm
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, normalizedLimit, offset],
  )

  return {
    items: result.rows,
    total,
    page: normalizedPage,
    limit: normalizedLimit,
    total_pages: Math.ceil(total / normalizedLimit),
  }
}

export async function getClassificationSemanticList(
  filter: ClassificationFilter,
  limit = 20,
): Promise<PaginatedResponse<ClassificationSemanticRow>> {
  const query = filter.q?.trim()
  if (!query) {
    throw new Error('Semantic search requires a query')
  }

  const normalizedLimit = Math.min(Math.max(1, limit), 50)
  const client = await pool.connect()

  try {
    const rows = await searchSimilarClassifications(client, {
      type: filter.type,
      query,
      locale: 'mixed',
      model: process.env.OPENAI_EMBEDDING_MODEL,
      dimensions: getEmbeddingDimensions(),
      limit: normalizedLimit,
    })

    return {
      items: rows,
      total: rows.length,
      page: 1,
      limit: normalizedLimit,
      total_pages: rows.length > 0 ? 1 : 0,
    }
  } finally {
    client.release()
  }
}

function mapClassificationTreeNode(
  row: ClassificationRow,
  matches: Set<string>,
): ClassificationTreeNode {
  return {
    ...row,
    parent_code_norm: getClassificationParentCodeNorm(row.code_norm),
    depth: getClassificationDepth(row.code_norm),
    has_children:
      !row.main_group ||
      (row.main_group !== null && row.subgroup === '00'),
    is_match: matches.has(row.code_norm),
  }
}

function getClassificationChildCondition(
  parentCodeNorm: string | null,
): { sql: string; params: string[] } {
  if (!parentCodeNorm) {
    return {
      sql: "code_norm ~ '^[A-Z]$'",
      params: [],
    }
  }

  const normalizedParent = normalizeClassificationCodeNorm(parentCodeNorm)
  const parentParts = splitClassificationCode(normalizedParent)

  if (normalizedParent.length === 1 && parentParts.section) {
    return {
      sql: "section = $1 AND code_norm ~ '^[A-Z][0-9]{2}$'",
      params: [parentParts.section],
    }
  }

  if (
    normalizedParent.length === 3 &&
    parentParts.class_code &&
    !parentParts.subclass
  ) {
    return {
      sql: "class_code = $1 AND code_norm ~ '^[A-Z][0-9]{2}[A-Z]$'",
      params: [parentParts.class_code],
    }
  }

  if (parentParts.subclass && !parentParts.main_group) {
    return {
      sql: "subclass = $1 AND main_group IS NOT NULL AND subgroup = '00'",
      params: [parentParts.subclass],
    }
  }

  if (
    parentParts.subclass &&
    parentParts.main_group &&
    parentParts.subgroup === '00'
  ) {
    return {
      sql: `subclass = $1
        AND main_group = $2
        AND subgroup IS NOT NULL
        AND subgroup <> '00'`,
      params: [parentParts.subclass, parentParts.main_group],
    }
  }

  return {
    sql: 'FALSE',
    params: [],
  }
}

export async function getClassificationTree(
  filter: ClassificationFilter,
  parentCodeNorm: string | null = null,
  limit = 100,
): Promise<ClassificationTreeResponse> {
  const normalizedLimit = Math.min(Math.max(1, limit), 200)
  const tableName = getClassificationTableName(filter.type)
  const query = filter.q?.trim()

  if (!query) {
    const childCondition = getClassificationChildCondition(parentCodeNorm)
    const countResult = await pool.query(
      `SELECT COUNT(*) FROM ${tableName} WHERE ${childCondition.sql}`,
      childCondition.params,
    )
    const result = await pool.query<ClassificationRow>(
      `SELECT code_norm, code, source_code, version, section, class_code,
              subclass, main_group, subgroup, level, title_en, title_zh,
              title_zh_source, source_file
         FROM ${tableName}
        WHERE ${childCondition.sql}
        ORDER BY section NULLS LAST,
                 class_code NULLS LAST,
                 subclass NULLS LAST,
                 main_group::INTEGER NULLS LAST,
                 subgroup NULLS LAST,
                 code_norm
        LIMIT $${childCondition.params.length + 1}`,
      [...childCondition.params, normalizedLimit],
    )

    return {
      items: result.rows.map((row) => mapClassificationTreeNode(row, new Set())),
      total: parseInt(countResult.rows[0]?.count || '0'),
      limit: normalizedLimit,
      parent_code_norm: parentCodeNorm,
      is_search: false,
    }
  }

  const matches = new Set<string>()
  const codePrefix = `${escapeLike(normalizeClassificationCodeNorm(query))}%`
  const matchResult = await pool.query<ClassificationRow>(
    `SELECT code_norm, code, source_code, version, section, class_code,
            subclass, main_group, subgroup, level, title_en, title_zh,
            title_zh_source, source_file
       FROM ${tableName}
      WHERE (
        code_norm ILIKE $1 ESCAPE '\\'
        OR code ILIKE $2 ESCAPE '\\'
        OR source_code ILIKE $2 ESCAPE '\\'
        OR title_en ILIKE $2 ESCAPE '\\'
        OR title_zh ILIKE $2 ESCAPE '\\'
      )
      ORDER BY (code_norm ILIKE $1 ESCAPE '\\') DESC,
               section NULLS LAST,
               class_code NULLS LAST,
               subclass NULLS LAST,
               main_group NULLS LAST,
               subgroup NULLS LAST,
               code_norm
      LIMIT $3`,
    [codePrefix, makeLikePattern(query), normalizedLimit],
  )

  const wantedCodeNorms = new Set<string>()
  for (const row of matchResult.rows) {
    matches.add(row.code_norm)
    wantedCodeNorms.add(row.code_norm)
    for (const ancestor of getClassificationAncestorCodeNorms(row.code_norm)) {
      wantedCodeNorms.add(ancestor)
    }
  }

  if (wantedCodeNorms.size === 0) {
    return {
      items: [],
      total: 0,
      limit: normalizedLimit,
      parent_code_norm: null,
      is_search: true,
    }
  }

  const result = await pool.query<ClassificationRow>(
    `SELECT code_norm, code, source_code, version, section, class_code,
            subclass, main_group, subgroup, level, title_en, title_zh,
            title_zh_source, source_file
       FROM ${tableName}
      WHERE code_norm = ANY($1::text[])
      ORDER BY section NULLS LAST,
               class_code NULLS LAST,
               subclass NULLS LAST,
               main_group NULLS LAST,
               subgroup NULLS LAST,
               code_norm`,
    [Array.from(wantedCodeNorms)],
  )

  return {
    items: result.rows.map((row) => mapClassificationTreeNode(row, matches)),
    total: matchResult.rows.length,
    limit: normalizedLimit,
    parent_code_norm: null,
    is_search: true,
  }
}

export async function getPatentList(
  filter: PatentFilter,
  page = 1,
  limit = 50,
): Promise<PaginatedResponse<PatentListItem>> {
  const offset = (page - 1) * limit
  const conditions: string[] = []
  const params: (string | number)[] = []
  let paramIdx = 1

  if (filter.kind) {
    params.push(filter.kind)
    conditions.push(`p.kind = $${paramIdx++}`)
  }
  if (filter.app_type) {
    params.push(filter.app_type)
    conditions.push(`p.app_type = $${paramIdx++}`)
  }
  if (filter.batch_id) {
    params.push(filter.batch_id)
    conditions.push(`p.batch_id = $${paramIdx++}`)
  }
  if (filter.pub_date_from) {
    params.push(filter.pub_date_from)
    conditions.push(`p.pub_date >= $${paramIdx++}`)
  }
  if (filter.pub_date_to) {
    params.push(filter.pub_date_to)
    conditions.push(`p.pub_date <= $${paramIdx++}`)
  }
  if (filter.search) {
    params.push(`%${filter.search}%`, `%${filter.search.replace(/\s+/g, '')}%`)
    conditions.push(
      `(p.title ILIKE $${paramIdx} OR p.doc_number ILIKE $${paramIdx} OR EXISTS (SELECT 1 FROM cnipa.patent_applicant pa WHERE pa.patent_id = p.id AND pa.name ILIKE $${paramIdx}) OR EXISTS (SELECT 1 FROM cnipa.patent_ipc pic WHERE pic.patent_id = p.id AND REPLACE(pic.ipc_code, ' ', '') ILIKE $${paramIdx + 1}))`,
    )
    paramIdx += 2
  }
  const expressionCondition = buildPatentSearchExpressionCondition(
    filter.expression,
    paramIdx,
  )
  if (expressionCondition) {
    conditions.push(expressionCondition.sql)
    params.push(...expressionCondition.params)
    paramIdx = expressionCondition.nextParamIndex
  }
  if (filter.province) {
    params.push(filter.province)
    conditions.push(
      `EXISTS (SELECT 1 FROM cnipa.patent_applicant pa WHERE pa.patent_id = p.id AND pa.province = $${paramIdx++})`,
    )
  }

  const whereClause =
    conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const countResult = await pool.query(
    `SELECT COUNT(*) FROM cnipa.patent p ${whereClause}`,
    params,
  )
  const total = parseInt(countResult.rows[0].count)

  params.push(limit, offset)
  const result = await pool.query(
    `SELECT p.id, p.doc_number, p.kind, p.title, p.pub_date, p.grant_date,
      COALESCE(
        json_agg(DISTINCT jsonb_build_object('name', pa.name, 'address', pa.address, 'province', pa.province, 'city', pa.city, 'county', pa.county, 'postcode', pa.postcode, 'country', pa.country))
        FILTER (WHERE pa.id IS NOT NULL), '[]'
      ) AS applicants
    FROM cnipa.patent p
    LEFT JOIN cnipa.patent_applicant pa ON pa.patent_id = p.id
    ${whereClause}
    GROUP BY p.id
    ORDER BY COALESCE(p.pub_date, p.grant_date) DESC NULLS LAST, p.created_at DESC
    LIMIT $${paramIdx++} OFFSET $${paramIdx}`,
    params,
  )

  return {
    items: result.rows.map(rowToPatentListItem),
    total,
    page,
    limit,
    total_pages: Math.ceil(total / limit),
  }
}

export async function getPatentById(id: string): Promise<Patent | null> {
  const result = await pool.query(
    `SELECT p.*,
      COALESCE(
        json_agg(DISTINCT jsonb_build_object('name', pa.name, 'address', pa.address, 'province', pa.province, 'city', pa.city, 'county', pa.county, 'postcode', pa.postcode, 'country', pa.country))
        FILTER (WHERE pa.id IS NOT NULL), '[]'
      ) AS applicants,
      COALESCE(
        json_agg(DISTINCT pi.name) FILTER (WHERE pi.id IS NOT NULL), '[]'
      ) AS inventors,
      COALESCE(
        json_agg(DISTINCT jsonb_build_object('agency', pg.agency, 'agent', pg.agent))
        FILTER (WHERE pg.id IS NOT NULL), '[]'
      ) AS agents,
      COALESCE(
        json_agg(DISTINCT pic.code_norm) FILTER (WHERE pic.id IS NOT NULL), '[]'
      ) AS ipc_codes,
      COALESCE(
        json_agg(DISTINCT jsonb_build_object('country', pc.country, 'doc_number', pc.doc_number, 'kind', pc.kind, 'pub_date', pc.pub_date))
        FILTER (WHERE pc.id IS NOT NULL), '[]'
      ) AS citations,
      COALESCE(
        json_agg(DISTINCT pe.name) FILTER (WHERE pe.id IS NOT NULL), '[]'
      ) AS examiners,
      COALESCE(
        json_agg(DISTINCT jsonb_build_object('name', pas.name, 'address', pas.address, 'province', pas.province, 'city', pas.city, 'postcode', pas.postcode, 'country', pas.country))
        FILTER (WHERE pas.id IS NOT NULL), '[]'
      ) AS assignees,
      COALESCE(
        json_agg(DISTINCT jsonb_build_object('claim_num', pcl.claim_num, 'claim_text', pcl.claim_text, 'is_independent', pcl.is_independent))
        FILTER (WHERE pcl.id IS NOT NULL), '[]'
      ) AS claims_structured,
      COALESCE(
        json_agg(DISTINCT jsonb_build_object('id', pimg.id, 'patent_id', pimg.patent_id, 'asset_id', pimg.asset_id, 'file_name', pimg.file_name, 'oss_key', COALESCE(asset.oss_key, pimg.oss_key), 'content_hash', asset.content_hash, 'perceptual_hash', asset.perceptual_hash, 'content_type', COALESCE(asset.content_type, pimg.content_type), 'size', COALESCE(asset.size, pimg.size), 'width', COALESCE(asset.width, pimg.width), 'height', COALESCE(asset.height, pimg.height), 'is_abstract', pimg.is_abstract, 'image_role', COALESCE(pimg.image_role, CASE WHEN pimg.is_abstract THEN 'abstract' ELSE 'drawing' END), 'figure_label', pimg.figure_label, 'source_section', pimg.source_section, 'display_rotation', pimg.display_rotation, 'match_method', pimg.match_method, 'match_score', pimg.match_score, 'matched_file_name', pimg.matched_file_name, 'created_at', pimg.created_at))
        FILTER (WHERE pimg.id IS NOT NULL), '[]'
      ) AS images
    FROM cnipa.patent p
    LEFT JOIN cnipa.patent_applicant pa ON pa.patent_id = p.id
    LEFT JOIN cnipa.patent_inventor pi ON pi.patent_id = p.id
    LEFT JOIN cnipa.patent_agent pg ON pg.patent_id = p.id
    LEFT JOIN cnipa.patent_ipc pic ON pic.patent_id = p.id
    LEFT JOIN cnipa.patent_citation pc ON pc.patent_id = p.id
    LEFT JOIN cnipa.patent_examiner pe ON pe.patent_id = p.id
    LEFT JOIN cnipa.patent_assignee pas ON pas.patent_id = p.id
    LEFT JOIN cnipa.patent_claim pcl ON pcl.patent_id = p.id
    LEFT JOIN cnipa.patent_image pimg ON pimg.patent_id = p.id
    LEFT JOIN cnipa.image_asset asset ON asset.id = pimg.asset_id
    WHERE p.id = $1
    GROUP BY p.id`,
    [id],
  )

  if (result.rows.length === 0) return null
  return rowToPatent(result.rows[0])
}

export async function getPatentImageById(
  id: string,
): Promise<PatentImage | null> {
  const result = await pool.query<PatentImage>(
    `SELECT pimg.id, pimg.patent_id, pimg.asset_id, pimg.file_name,
            COALESCE(asset.oss_key, pimg.oss_key) AS oss_key,
            asset.content_hash,
            asset.perceptual_hash,
            COALESCE(asset.content_type, pimg.content_type) AS content_type,
            COALESCE(asset.size, pimg.size) AS size,
            COALESCE(asset.width, pimg.width) AS width,
            COALESCE(asset.height, pimg.height) AS height,
            pimg.is_abstract,
            COALESCE(pimg.image_role, CASE WHEN pimg.is_abstract THEN 'abstract' ELSE 'drawing' END) AS image_role,
            pimg.figure_label,
            pimg.source_section,
            pimg.display_rotation,
            pimg.match_method,
            pimg.match_score,
            pimg.matched_file_name,
            pimg.created_at
       FROM cnipa.patent_image pimg
       LEFT JOIN cnipa.image_asset asset ON asset.id = pimg.asset_id
      WHERE pimg.id = $1`,
    [id],
  )

  return result.rows[0] || null
}

// ============ Log 閹垮秳缍旈敍鍧blic schema閿涘奔绗夐崣姗堢礆 ============

function normalizeSyncLogMessage(message: string): string {
  let match: RegExpMatchArray | null

  if (message === 'Start processing step') return '开始处理步骤'
  if ((match = message.match(/^Extract outer archive package: (\d+) file\(s\)$/))) {
    return `解压外层压缩包：${match[1]} 个文件`
  }
  if ((match = message.match(/^(.+\.ZIP): parsed (\d+) XML, raw patents (\d+), filtered patents (\d+), referenced image files (\d+)$/))) {
    return `${match[1]}：已解析 ${match[2]} 个 XML，原始专利 ${match[3]} 条，筛选后 ${match[4]} 条，引用附图文件 ${match[5]} 个`
  }
  if ((match = message.match(/^(.+\.ZIP): parsed (\d+) XML, processed (\d+) referenced image\(s\), uploaded (\d+), skipped (\d+), failed (\d+), total patents (\d+)$/))) {
    return `${match[1]}：已解析 ${match[2]} 个 XML，处理引用附图 ${match[3]} 张，上传 ${match[4]} 张，跳过 ${match[5]} 张，失败 ${match[6]} 张，累计专利 ${match[7]} 条`
  }
  if ((match = message.match(/^(.+\.ZIP): parsed (\d+) XML, filtered patents (\d+), skipped image upload, total patents (\d+)$/))) {
    return `${match[1]}：已解析 ${match[2]} 个 XML，筛选后专利 ${match[3]} 条，已跳过附图上传，累计专利 ${match[4]} 条`
  }
  if ((match = message.match(/^Processing completed: patents=(\d+), uploadedImages=(\d+), skippedImages=(\d+), filteredOut=(\d+)$/))) {
    return `处理完成：${match[1]} 条专利，上传附图 ${match[2]} 张，跳过附图 ${match[3]} 张，过滤掉 ${match[4]} 条不符合条件的专利`
  }

  const zipFile = message.match(/^(.+?\.ZIP)/)?.[1]
  if (zipFile) {
    const numbers = message.slice(message.indexOf('.ZIP') + 4).match(/\d+/g) || []
    if (message.includes('/') && numbers.length >= 5 && !message.includes('XML')) {
      return `${zipFile}: 附图上传进度 ${numbers[0]}/${numbers[1]}，上传 ${numbers[2]}，跳过 ${numbers[3]}，失败 ${numbers[4]}`
    }
    if (message.includes('XML') && message.includes('????') && numbers.length === 4) {
      return `${zipFile}：已解析 ${numbers[0]} 个 XML，原始专利 ${numbers[1]} 条，筛选后 ${numbers[2]} 条，引用附图文件 ${numbers[3]} 个`
    }
    if (message.includes('XML') && message.includes('????') && numbers.length >= 6) {
      return `${zipFile}：已解析 ${numbers[0]} 个 XML，处理引用附图 ${numbers[1]} 张，上传 ${numbers[2]} 张，跳过 ${numbers[3]} 张，失败 ${numbers[4]} 张，累计专利 ${numbers[5]} 条`
    }
  }

  if ((match = message.match(/^.*ZIP:\s*([^\s]+\.ZIP)$/)) && !message.startsWith('开始')) {
    return `开始处理内层 ZIP：${match[1]}`
  }

  const normalized = message
    .replace(/^澶勭悊澶辫触:/, '处理失败：')
    .replace(/^瀵煎叆澶辫触:/, '导入失败：')
    .replace(/^婢跺嫮鎮婃径杈Е:/, '处理失败：')
    .replace('涓撳埄闄勫浘涓婁紶澶辫触', '专利附图上传失败')
    .replace('You did not provide the number of bytes specified by the Content-Length HTTP header.', '对象存储上传失败：请求体长度与 Content-Length 不一致')

  return normalized
}
export async function addLog(
  batchCode: string,
  level: LogLevel,
  message: string,
  details?: Record<string, unknown>,
): Promise<void> {
  await pool.query(
    'INSERT INTO sync_logs (batch_code, level, message, details) VALUES ($1, $2, $3, $4)',
    [batchCode, level, normalizeSyncLogMessage(message), details ? JSON.stringify(details) : null],
  )
}

export async function getLogsByBatch(
  batchCode: string,
  limit = 100,
): Promise<SyncLog[]> {
  const result = await pool.query<SyncLog>(
    'SELECT * FROM sync_logs WHERE batch_code = $1 ORDER BY created_at DESC LIMIT $2',
    [batchCode, limit],
  )
  return result.rows.map((row) => ({
    ...row,
    message: normalizeSyncLogMessage(row.message),
  }))
}

// ============ 缂佺喕顓?============

export async function getDashboardStats(): Promise<DashboardStats> {
  const client = await pool.connect()
  try {
    // 同一连接逐条执行，避免向 pg 的客户端查询队列并发提交。
    const batchCount = await client.query('SELECT COUNT(*) FROM sync_batches')
    const patentCounts = await client.query(`
        SELECT
          COUNT(*) as total,
          COUNT(*) FILTER (WHERE kind = 'B') as invention,
          COUNT(*) FILTER (WHERE kind = 'U') as utility_model
        FROM cnipa.patent
      `)
    const weekPatents = await client.query(`
        SELECT COUNT(*) FROM cnipa.patent
        WHERE created_at >= CURRENT_DATE - INTERVAL '7 days'
      `)
    const lastSync = await client.query(`
        SELECT completed_at FROM sync_batches
        WHERE status = 'completed'
        ORDER BY completed_at DESC LIMIT 1
      `)
    const pendingCount = await client.query(
        "SELECT COUNT(*) FROM sync_batches WHERE status = 'pending'",
      )
    const failedCount = await client.query(
      "SELECT COUNT(*) FROM sync_batches WHERE status = 'failed'",
    )
    async function optionalCount(table: string): Promise<number | null> {
      try { return parseInt((await client.query(`SELECT COUNT(*) FROM cnipa.${table}`)).rows[0].count) }
      catch(error) { if((error as {code?:string}).code==='58P01') return null; throw error }
    }
    const applicantCount = await optionalCount('patent_applicant')
    const inventorCount = await optionalCount('patent_inventor')
    const citationCount = await optionalCount('patent_citation')

    return {
      total_batches: parseInt(batchCount.rows[0].count),
      total_patents: parseInt(patentCounts.rows[0].total),
      invention_patents: parseInt(patentCounts.rows[0].invention),
      utility_model_patents: parseInt(patentCounts.rows[0].utility_model),
      this_week_patents: parseInt(weekPatents.rows[0].count),
      last_sync_at: lastSync.rows[0]?.completed_at || null,
      pending_batches: parseInt(pendingCount.rows[0].count),
      failed_batches: parseInt(failedCount.rows[0].count),
      total_applicants: applicantCount,
      total_inventors: inventorCount,
      total_citations: citationCount,
    }
  } finally {
    client.release()
  }
}

export function getPool(): Pool {
  return pool
}

export async function getClient(): Promise<PoolClient> {
  return pool.connect()
}
