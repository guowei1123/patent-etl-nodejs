import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createInterface } from 'node:readline/promises'
import drivers from './drivers.cjs'
import { merge } from './merge.mjs'
const { Client, from, to } = drivers
const source = 'd_import_transfer_20261211_durable'
const staging = 'company_20261211_first_million'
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
]
const quote = (name) => '"' + name.replaceAll('"', '""') + '"'

async function columns(db, schema, table) {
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
  return base + 'JOIN chosen c ON c.id=s.patent_id'
}

const common = {
  host: '127.0.0.1',
  connectionTimeoutMillis: 15000,
  application_name: 'first-million-local',
  options:
    '-c idle_in_transaction_session_timeout=0 -c client_encoding=UTF8 -c DateStyle=ISO,YMD -c statement_timeout=0',
}
const src = new Client({
  ...common,
  port: 5436,
  database: 'patent_etl',
  user: 'postgres',
  password: process.env.SRC_PASS,
})
const dst = new Client({
  ...common,
  port: Number(process.env.DST_PORT),
  database: process.env.DST_DB,
  user: process.env.DST_USER,
  password: process.env.DST_PASS,
})
const row = async (db, q, args) => (await db.query(q, args)).rows[0]
async function confirm(word, msg) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    if (
      (
        await rl.question(msg + ' 输入 ' + word + ' 确认，其他输入退出：')
      ).trim() !== word
    )
      throw Error('已取消后续步骤')
  } finally {
    rl.close()
  }
}
async function check(db, table) {
  const r = await row(
    db,
    'select count(*)::int n,min(id::text) lo,max(id::text) hi from ' + table,
  )
  if (
    r.n !== 1000000 ||
    r.lo !== '000000a4-aec7-40f2-96e8-93f3de99f3f9' ||
    r.hi !== '34dfca39-fd1e-425d-bf1d-bbe478fdcdb2'
  )
    throw Error('首百万范围异常 ' + JSON.stringify(r))
  console.log('已核对首百万', r)
}
async function stage() {
  await src.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
  if (
    (await row(src, 'SELECT count(*)::int n FROM ' + source + '.patent')).n !==
    4841400
  )
    throw Error('原暂存表总数有变化')
  await src.query(
    'CREATE TEMP TABLE chosen ON COMMIT DROP AS SELECT id,batch_id FROM ' +
      source +
      '.patent ORDER BY id LIMIT 1000000; ALTER TABLE chosen ADD PRIMARY KEY(id); ANALYZE chosen',
  )
  await check(src, 'chosen')
  const plans = []
  for (const t of tables) {
    const fields = await columns(src, source, t)
    const target = await columns(
      dst,
      t === 'sync_batches' ? 'public' : 'cnipa',
      t,
    )
    if (
      fields.some(
        (f) =>
          !target.some(
            (g) => g.column_name === f.column_name && g.udt_name === f.udt_name,
          ),
      )
    )
      throw Error('字段不匹配 ' + t)
    plans.push([t, fields.map((f) => quote(f.column_name)).join(',')])
  }
  await confirm('COPY', '将在上述目标库创建独立暂存区并传输数据。')
  await dst.query('BEGIN; CREATE SCHEMA ' + staging)
  for (const [t, names] of plans) {
    console.log('正在传输', t)
    const dest = staging + '.' + t
    await dst.query(
      'CREATE TABLE ' +
        dest +
        ' AS SELECT ' +
        names +
        ' FROM ' +
        (t === 'sync_batches' ? 'public' : 'cnipa') +
        '.' +
        t +
        ' WITH NO DATA',
    )
    const select = selectRows(t).replace(
      's.*',
      names
        .split(',')
        .map((n) => 's.' + n)
        .join(','),
    )
    const output = src.query(to('COPY (' + select + ') TO STDOUT'))
    const input = dst.query(
      from('COPY ' + dest + ' (' + names + ') FROM STDIN'),
    )
    await pipeline(output, input)
    await src.query('SELECT 1')
    const count = await row(dst, 'SELECT count(*)::int n FROM ' + dest)
    if (count.n !== input.rowCount || count.n !== output.rowCount)
      throw Error('传输条数不一致 ' + t)
    console.log(t, count.n)
  }
  await check(dst, staging + '.patent')
  await src.query('COMMIT')
  await dst.query(
    'CREATE TABLE ' + staging + '.package_info AS SELECT $1::text AS snapshot',
    [process.env.SNAPSHOT],
  )
  await dst.query('COMMIT')
  console.log('暂存已提交，后续重跑可复用。')
}
async function main() {
  await src.connect()
  await dst.connect()
  const identity =
    "SELECT current_database() db,inet_server_port() port,current_setting('data_directory') dir,(pg_control_system()).system_identifier::text sysid"
  const a = await row(src, identity),
    b = await row(dst, identity)
  console.log('本地副本', a, '目标库', b)
  if (
    a.port !== 5436 ||
    path.resolve(a.dir).toLowerCase() !==
      path.resolve(process.env.LOCAL_DATA).toLowerCase() ||
    a.sysid === b.sysid ||
    b.port !== Number(process.env.DST_PORT) ||
    !process.env.SNAPSHOT
  )
    throw Error('源库或目标库身份不符，同集群禁止合并')
  if (
    !(
      await row(
        dst,
        "SELECT pg_try_advisory_lock(hashtext('company-first-million')) ok",
      )
    ).ok
  )
    throw Error('另有任务运行')
  if ((await row(dst, 'SELECT to_regnamespace($1) found', [staging])).found) {
    if (
      (await row(dst, 'SELECT snapshot FROM ' + staging + '.package_info'))
        ?.snapshot !== process.env.SNAPSHOT
    )
      throw Error('已有其他快照的暂存数据，停止以避免覆盖')
    await check(dst, staging + '.patent')
    if (
      (
        await row(dst, 'SELECT to_regclass($1) found', [
          staging + '.merge_checkpoint',
        ])
      ).found &&
      (await row(dst, 'SELECT completed FROM ' + staging + '.merge_checkpoint'))
        ?.completed
    ) {
      console.log('此包已完成，无需重复合并')
      return
    }
  } else await stage()
  await merge(dst, staging, false)
  await confirm(
    'MERGE',
    '请先备份目标库并暂停其他写入。合并会补充已有专利并删除同申请号已授权的申请记录，每10万件提交。',
  )
  await merge(dst, staging, true)
  console.log('首百万合并完成')
}
try {
  await main()
} catch (e) {
  console.error(e.message)
  process.exitCode = 1
} finally {
  await Promise.allSettled([src.end(), dst.end()])
}
