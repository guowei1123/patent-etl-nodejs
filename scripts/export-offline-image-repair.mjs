import { spawn } from 'node:child_process'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseEnv } from 'node:util'
import pg from 'pg'
import { from, to } from 'pg-copy-streams'

const root = path.resolve('data/patent-image-repair')
const settings = JSON.parse(await readFile(path.join(root, 'settings.json'), 'utf8')
  .catch(error => { if (error.code === 'ENOENT') return '{}'; throw error }))
const workbook = settings.candidateFile || path.resolve('outputs/repeated-image-audit/重名图片专利公开号.xlsx')
const bin = process.env.OFFLINE_REPAIR_PG_BIN || 'D:/PostgreSQL/bin'
const output = path.resolve(process.argv[2] || 'outputs/offline-image-repair-export')
const python = process.env.PDF_PYTHON || path.resolve('.venv-pdf/Scripts/python.exe')
const pattern = /^CN(\d{7,12})([ABCUSY]\d?)$/
const repairKeys = new Set()
const missingKeys = new Set()
const sourceReport = path.join(root, 'pipeline-report.jsonl')

const sourceEnv = await exists('.env.e-source')
  ? parseEnv(await readFile('.env.e-source', 'utf8'))
  : process.env
const connection = sourceEnv.DATABASE_URL
  ? { connectionString: sourceEnv.DATABASE_URL }
  : {host:sourceEnv.CNIPA_PG_HOST,port:Number(sourceEnv.CNIPA_PG_PORT || 5432),
     database:sourceEnv.CNIPA_PG_DB,user:sourceEnv.CNIPA_PG_USER,password:sourceEnv.CNIPA_PG_PASSWORD}
const options = { ...connection, connectionTimeoutMillis: 5000, application_name: 'offline-image-repair-export' }

async function verifySource(client) {
  await client.connect()
  const location = (await client.query("SELECT current_setting('data_directory') AS root,current_database() AS name")).rows[0]
  if (location.name !== 'patent_etl' || !/^E:[/\\]PostgreSQL[/\\]pg15-data$/i.test(location.root))
    throw Error('当前连接不是 E 盘的 patent_etl 主库')
}

// Check the source before scanning the candidate workbook.
const source = new pg.Client(options)
try {
  await verifySource(source)
} catch (error) {
  console.error(`无法连接到 E 盘的 patent_etl 主库（${error.code || error.message}）。请确认 E 盘 PostgreSQL 已启动，且导出配置指向该实例。`)
  process.exitCode = 1
} finally {
  await source.end()
}
if (process.exitCode) process.exit(process.exitCode)

function id(item) {
  return JSON.stringify([item.publication_number, item.batch])
}

async function exists(file) {
  try { await access(file, constants.R_OK); return true }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

function childDone(child, operation) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(Error(operation + '失败，退出码 ' + code)))
  })
}

if (await exists(sourceReport)) {
  for await (const line of createInterface({ input: createReadStream(sourceReport), crlfDelay: Infinity })) {
    if (!line.trim()) continue
    const item = JSON.parse(line)
    if (item.status === 'completed') repairKeys.add(id(item))
    if (item.status === 'storage_missing') missingKeys.add(id(item))
  }
}

const workbookBefore = await stat(workbook)
const candidates = new Map()
const ambiguous = new Set()
const excluded = { completed: 0, missingObjects: 0, invalid: 0, ambiguous: 0 }
const reader = spawn(python, ['features/historical-import/pdf/repair-finalize.py', '--list-candidates'], {
  env: { ...process.env, REPAIR_WORKBOOK: workbook, PYTHONUTF8: '1' },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
})
const readFinished = childDone(reader, '读取修复清单')
// Observe failure even if it occurs before line iteration ends.
readFinished.catch(() => {})
const repairedSms = new Set()
const smsRoot = path.join(root, 'sms-updates')
if (await exists(smsRoot)) {
  for (const entry of await readdir(smsRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && pattern.test(entry.name) && await exists(path.join(smsRoot, entry.name, 'completed')))
      repairedSms.add(entry.name)
  }
}
for await (const line of createInterface({ input: reader.stdout, crlfDelay: Infinity })) {
  const item = JSON.parse(line)
  const number = item.publication_number
  if (!pattern.test(number) || !item.batch || !item.image_names?.length) { excluded.invalid++; continue }
  const previous = candidates.get(number)
  if (previous && previous.batch !== item.batch) ambiguous.add(number)
  else if (!previous) candidates.set(number, item)
  else previous.image_names = [...new Set([...previous.image_names, ...item.image_names])]
  if (item.repair_status === '说明书附图已更新') repairKeys.add(id(item))
  if (item.storage_note === '对象存储中附图不存在') missingKeys.add(id(item))
}
await readFinished
const workbookAfter = await stat(workbook)
if (workbookAfter.size !== workbookBefore.size || workbookAfter.mtimeMs !== workbookBefore.mtimeMs)
  throw Error('修复名单在导出时被更新，请等当前修复任务结束后重试')
for (const [number, item] of candidates) {
  if (ambiguous.has(number)) excluded.ambiguous++
  else if (repairKeys.has(id(item)) || repairedSms.has(number)) excluded.completed++
  else if (missingKeys.has(id(item))) excluded.missingObjects++
  else continue
  candidates.delete(number)
}
console.log('待匹配候选', candidates.size, '预先排除', excluded)

const db = new pg.Client(options)
const tables = [
  ['sync_batches', 'SELECT b.* FROM public.sync_batches b WHERE b.batch_code IN (SELECT batch FROM selected)'],
  ['patent', 'SELECT p.* FROM cnipa.patent p JOIN selected s ON s.id=p.id'],
  ['image_asset', 'SELECT a.* FROM cnipa.image_asset a JOIN selected_assets s ON s.id=a.id'],
  ['patent_image', 'SELECT * FROM selected_images'],
]

try {
  await verifySource(db)
  // A fresh output directory prevents stale files from being mistaken for a complete export.
  await mkdir(output, { recursive: true })
  if ((await readdir(output)).length) throw Error('请选择空的导出目录')
  const params = db.connectionParameters
  const old = spawn(path.join(bin, 'pg_dump.exe'), [
    '-h',params.host,'-p',String(params.port),'-U',params.user,'-d',params.database,
    '--schema-only','--no-owner','--no-privileges','--no-tablespaces',
    '-f',path.join(output,'schema.sql'),
  ], {env:{...process.env,PGPASSWORD:params.password||'',PGOPTIONS:'-c default_transaction_read_only=on'},stdio:'inherit',windowsHide:true})
  await childDone(old, '导出数据库结构')
  await db.query(`CREATE TEMP TABLE requested (batch text, publication text, stem text, kind text, item jsonb);
    CREATE TEMP TABLE selected (id uuid PRIMARY KEY, batch text, publication text, item jsonb);
    CREATE TEMP TABLE selected_assets (id uuid PRIMARY KEY);
    CREATE TEMP TABLE selected_images (LIKE cnipa.patent_image)`)
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await pipeline(Readable.from((function* () {
    for (const item of candidates.values()) {
      const [, stem, kind] = pattern.exec(item.publication_number)
      yield [item.batch, item.publication_number, stem, kind, JSON.stringify(item)]
        .map(v => '"' + v.replaceAll('"', '""') + '"').join(',') + '\n'
    }
  })()), db.query(from('COPY requested FROM STDIN WITH (FORMAT csv)')))
  candidates.clear()
  await db.query('ANALYZE requested')
  await db.query("SET LOCAL work_mem='96MB'; SET LOCAL enable_nestloop=off")
  console.log('批量匹配主库专利')
  await db.query(`INSERT INTO selected
    WITH matches AS (
      SELECT p.id, r.publication, count(*) OVER (PARTITION BY r.publication) AS valid_versions
      FROM requested r JOIN cnipa.patent p ON p.kind=r.kind AND p.batch_id=r.batch
          AND r.stem=CASE
            WHEN left(p.doc_number,2) IN ('CN','Cn','cN','cn')
              THEN regexp_replace(p.doc_number, '^([Cc][Nn])([0-9]+)([ABCUSY][0-9]?)?$', '\\2')
            ELSE p.doc_number END
          AND p.doc_number IN (r.stem,'CN'||r.stem,'Cn'||r.stem,'cN'||r.stem,'cn'||r.stem,r.publication)
          AND COALESCE(p.pub_country,'CN')='CN'
    )
    SELECT m.id,r.batch,r.publication,r.item FROM matches m JOIN requested r USING(publication)
    WHERE valid_versions=1
      AND NOT EXISTS (SELECT FROM cnipa.pdf_image_repair_backup b
                      WHERE b.patent_id=m.id AND cardinality(b.new_image_ids)>0)`)
  await db.query('ANALYZE selected')
  console.log('批量收集附图关联')
  await db.query('INSERT INTO selected_images SELECT i.* FROM cnipa.patent_image i JOIN selected s ON s.id=i.patent_id')
  await db.query('ANALYZE selected_images')
  await db.query('DELETE FROM selected s WHERE NOT EXISTS (SELECT FROM selected_images i WHERE i.patent_id=s.id)')
  await db.query('ANALYZE selected')
  await db.query('INSERT INTO selected_assets SELECT DISTINCT asset_id FROM selected_images')
  await db.query('ANALYZE selected_assets')
  const counts = (await db.query(`SELECT
       (SELECT count(*)::int FROM requested) AS requested,
       (SELECT count(*)::int FROM selected) AS patents,
       (SELECT count(*)::int FROM selected_assets) AS assets,
       (SELECT count(*)::int FROM selected_images) AS images,
       (SELECT COALESCE(sum(a.size),0)::text FROM cnipa.image_asset a JOIN selected_assets s ON s.id=a.id) AS object_bytes`)).rows[0]
  console.log('匹配范围', counts)
  if (!counts.patents) throw Error('没有匹配到可导出的待修复专利')
  for (const [name, query] of tables) {
    console.log('导出', name)
    await pipeline(db.query(to(`COPY (${query}) TO STDOUT WITH (FORMAT binary)`)), createWriteStream(path.join(output,name+'.bin')))
  }
  // COPY text escapes JSON backslashes. CSV with no special delimiter in jsonb::text keeps one JSON object per line.
  await pipeline(db.query(to(`COPY (SELECT item::text FROM selected ORDER BY publication)
    TO STDOUT WITH (FORMAT csv, DELIMITER E'\\x01', QUOTE E'\\x02', ESCAPE E'\\x02')`)), createWriteStream(path.join(output,'pending.jsonl')))
  await db.query('COMMIT')
  await writeFile(path.join(output,'manifest.json'),JSON.stringify({version:1,exportedAt:new Date().toISOString(),counts,excluded},null,2))
  console.log('导出完成',output)
} catch (error) {
  console.error(error.code || error.message)
  process.exitCode=1
} finally {
  await db.end()
}
