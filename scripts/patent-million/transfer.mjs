import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGzip, createGunzip } from 'node:zlib'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import drivers from './drivers.cjs'
import { merge } from './merge.mjs'

const { Client, from, to } = drivers
const source = 'd_import_transfer_20261211_durable'
const limit = 1000000
const part = Number(process.argv[3])
const action = process.argv[2]
if (
  !Number.isSafeInteger(part) ||
  part < 1 ||
  part > 999 ||
  !['export', 'import'].includes(action)
) {
  throw Error('请选择导出或导入，分包编号为 1–999')
}
const staging = source + '_part_' + part
const folder = './' + staging
const children = [
  'patent_applicant',
  'patent_inventor',
  'patent_agent',
  'patent_ipc',
  'patent_citation',
  'patent_examiner',
  'patent_assignee',
  'patent_claim',
  'patent_image',
  'history_import_part',
]
const tables = [
  'patent',
  'sync_batches',
  ...children,
  'image_asset',
  'ftp_import_skipped',
]
const db = new Client({
  application_name: 'company-patent-part',
  connectionTimeoutMillis: 10000,
  options:
    '-c idle_in_transaction_session_timeout=0 -c client_encoding=UTF8 -c DateStyle=ISO,YMD',
})
const quote = (name) => '"' + name.replaceAll('"', '""') + '"'

async function columns(schema, table) {
  const { rows } = await db.query(
    "SELECT column_name,udt_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND is_generated='NEVER' ORDER BY ordinal_position",
    [schema, table],
  )
  if (!rows.length) throw Error('缺少表或权限不足 ' + schema + '.' + table)
  return rows
}

function selectRows(table) {
  const base = 'SELECT s.* FROM ' + source + '.' + table + ' s '
  if (table === 'patent') return base + 'JOIN chosen c ON c.id=s.id'
  if (table === 'sync_batches')
    return base + 'WHERE s.batch_code IN (SELECT batch_id FROM chosen)'
  if (table === 'image_asset')
    return (
      base +
      'WHERE s.id IN (SELECT i.asset_id FROM ' +
      source +
      '.patent_image i JOIN chosen c ON c.id=i.patent_id)'
    )
  if (table === 'ftp_import_skipped') return base + 'WHERE false'
  return base + 'JOIN chosen c ON c.id=s.patent_id'
}

async function exportPart() {
  const {
    rows: [server],
  } = await db.query(
    "SELECT current_database() AS name,inet_server_port() AS port,current_setting('data_directory') AS dir",
  )
  if (
    server.name !== 'patent_etl' ||
    server.port !== 5433 ||
    !process.env.PATENT_SOURCE_DIR ||
    path.resolve(server.dir).toLowerCase() !== path.resolve(process.env.PATENT_SOURCE_DIR).toLowerCase()
  )
    throw Error('5433 上的实例与移动硬盘源库不匹配，请核对端口与数据目录。')
  if (fs.existsSync(folder)) throw Error('本包已存在，请核对分包编号')
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
  const {
    rows: [{ total }],
  } = await db.query('SELECT count(*)::int total FROM ' + source + '.patent')
  const offset = (part - 1) * limit
  if (total !== 4841400)
    throw Error('原暂存表条数有变化，请核对后再分包。当前 ' + total)
  if (offset >= total) throw Error('分包编号超出数据范围')
  await db.query(
    'CREATE TEMP TABLE chosen ON COMMIT DROP AS SELECT id,batch_id FROM ' +
      source +
      '.patent ORDER BY id LIMIT $1 OFFSET $2',
    [limit, offset],
  )
  await db.query('ALTER TABLE chosen ADD PRIMARY KEY(id); ANALYZE chosen')
  const {
    rows: [range],
  } = await db.query(
    'SELECT count(*)::int n,min(id::text) first,max(id::text) last FROM chosen',
  )
  if (range.n !== Math.min(limit, total - offset)) throw Error('分包数量异常')
  console.log('已选中专利', range)
  const tmp = folder + '.partial-' + Date.now()
  fs.mkdirSync(tmp)
  const manifest = { staging, range, tables: {} }
  for (const table of tables) {
    const fields = await columns(source, table)
    console.log('正在导出', table)
    const hash = createHash('sha256')
    const stream = db.query(
      to(
        'COPY (' +
          selectRows(table) +
          ") TO STDOUT WITH (FORMAT text, ENCODING 'UTF8')",
      ),
    )
    const gzip = createGzip({ level: 1 })
    gzip.on('data', (buf) => hash.update(buf))
    await pipeline(
      stream,
      gzip,
      fs.createWriteStream(tmp + '/' + table + '.gz', { flags: 'wx' }),
    )
    await db.query('SELECT 1')
    if (table === 'patent' && stream.rowCount !== range.n)
      throw Error('导出主表行数与选中专利数量不一致')
    manifest.tables[table] = { fields, rows: stream.rowCount, sha256: hash.digest('hex') }
    console.log('已导出', table, stream.rowCount)
  }
  await db.query('COMMIT')
  fs.writeFileSync(tmp + '/manifest.json', JSON.stringify(manifest, null, 2))
  fs.renameSync(tmp, folder)
  console.log('导出完成，请将工具和整个数据包一起带到公司电脑', staging)
}

async function restore(manifest, fingerprint) {
  await db.query('BEGIN')
  await db.query('CREATE SCHEMA ' + staging)
  for (const table of tables) {
    const schema = table === 'sync_batches' ? 'public' : 'cnipa'
    const available = await columns(schema, table)
    const { fields, sha256 } = manifest.tables[table]
    if (
      !fields.length ||
      fields.some(
        (f) =>
          !available.some(
            (a) => a.column_name === f.column_name && a.udt_name === f.udt_name,
          ),
      )
    )
      throw Error('公司库字段不兼容 ' + table)
    const names = fields.map((f) => quote(f.column_name)).join(',')
    const dest = staging + '.' + table
    await db.query(
      'CREATE TABLE ' +
        dest +
        ' AS SELECT ' +
        names +
        ' FROM ' +
        schema +
        '.' +
        table +
        ' WITH NO DATA',
    )
    console.log('正在恢复', table)
    const file = fs.createReadStream(folder + '/' + table + '.gz')
    const hash = createHash('sha256')
    const copy = db.query(
      from(
        'COPY ' +
          dest +
          ' (' +
          names +
          ") FROM STDIN WITH (FORMAT text, ENCODING 'UTF8')",
      ),
    )
    file.on('data', (buf) => hash.update(buf))
    await pipeline(file, createGunzip(), copy)
    if (hash.digest('hex') !== sha256) throw Error('文件校验失败 ' + table)
    if (manifest.tables[table].rows != null && copy.rowCount !== manifest.tables[table].rows)
      throw Error('恢复行数不一致 ' + table)
    await db.query('ANALYZE ' + dest)
  }
  const {
    rows: [check],
  } = await db.query(
    'SELECT count(*)::int n,count(distinct id)::int unique_n,min(id::text) first,max(id::text) last FROM ' +
      staging +
      '.patent',
  )
  if (
    check.n !== manifest.range.n ||
    check.n !== check.unique_n ||
    check.first !== manifest.range.first ||
    check.last !== manifest.range.last
  )
    throw Error('恢复后的专利数量或 ID 范围异常')
  await db.query(
    'CREATE TABLE ' + staging + '.package_info (fingerprint text PRIMARY KEY)',
  )
  await db.query('INSERT INTO ' + staging + '.package_info VALUES ($1)', [
    fingerprint,
  ])
  await db.query('COMMIT')
}

async function importPart() {
  const raw = fs.readFileSync(folder + '/manifest.json')
  const manifest = JSON.parse(raw)
  const fingerprint = createHash('sha256').update(raw).digest('hex')
  if (
    manifest.staging !== staging ||
    manifest.range.n !== Math.min(limit, 4841400 - (part - 1) * limit) ||
    manifest.range.n <= 0
  )
    throw Error('分包编号或记录数不符')
  const {
    rows: [target],
  } = await db.query(
    "SELECT current_database() db,inet_server_addr() host,inet_server_port() port,to_regnamespace($1) existing,to_regnamespace($2) original,pg_try_advisory_lock(hashtext('company-patent-part')) acquired",
    [staging, source],
  )
  if (!target.acquired || target.original)
    throw Error('目标存在原暂存库或已有导入在运行，请核对目标')
  console.log(
    '公司目标库',
    target.host,
    target.port,
    target.db,
    '第',
    part,
    '包，专利',
    manifest.range.n,
  )
  const ui = createInterface({ input: process.stdin, output: process.stdout })
  try {
    if (!target.existing) {
      if (
        (
          await ui.question(
            '确认目标后输入 RESTORE 恢复到独立暂存区，其他输入退出：',
          )
        ).trim() !== 'RESTORE'
      )
        return
      await restore(manifest, fingerprint)
    } else {
      const match = await db.query(
        'SELECT 1 FROM ' + staging + '.package_info WHERE fingerprint=$1',
        [fingerprint],
      )
      if (!match.rowCount) throw Error('已存在其他数据包，停止恢复')
      const {
        rows: [state],
      } = await db.query('SELECT to_regclass($1) checkpoint', [
        staging + '.merge_checkpoint',
      ])
      if (state.checkpoint) {
        const {
          rows: [progress],
        } = await db.query('SELECT * FROM ' + staging + '.merge_checkpoint')
        console.log('已保存进度', progress)
        if (progress?.completed) return
      }
    }
    await merge(db, staging, false)
    if (
      (
        await ui.question(
          '合并会删除同申请已有授权的申请版及其关联记录。确认已备份后输入 MERGE 合并，其他输入退出：',
        )
      ).trim() === 'MERGE'
    )
      await merge(db, staging, true)
  } finally {
    ui.close()
  }
}
try {
  await db.connect()
  if (action === 'export') await exportPart()
  else await importPart()
} catch (error) {
  await db.query('ROLLBACK').catch(() => {})
  console.error(error.message)
  process.exitCode = 1
} finally {
  await db.end()
}
