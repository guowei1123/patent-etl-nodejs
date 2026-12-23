import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import drivers from './drivers.cjs'
import { transferMeter } from './progress.mjs'

const { from, to } = drivers
const quote = (name) => '"' + name.replaceAll('"', '""') + '"'
const row = async (db, sql, args) => (await db.query(sql, args)).rows[0]
const lo = '000000a4-aec7-40f2-96e8-93f3de99f3f9'
const hi = '34dfca39-fd1e-425d-bf1d-bbe478fdcdb2'
const batch = 100000
const tables = [
  'patent',
  'sync_batches',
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
  'image_asset',
]

async function columns(db, schema, table) {
  const { rows } = await db.query(
    "SELECT column_name,udt_name,udt_schema FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND is_generated='NEVER' ORDER BY ordinal_position",
    [schema, table],
  )
  if (!rows.length) throw Error('缺少表或权限不足 ' + schema + '.' + table)
  return rows
}

async function transaction(db, action) {
  await db.query('BEGIN')
  try {
    await action()
    const result = await db.query('COMMIT')
    if (result.command !== 'COMMIT') throw Error('暂存未成功提交')
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {})
    throw error
  }
}

const ids = (table) =>
  "SELECT encode(sha256(string_agg(uuid_send(id),''::bytea ORDER BY id)),'hex') AS digest FROM " +
  table

export async function stage({
  src,
  dst,
  source,
  staging,
  progress,
  confirm,
  check,
  resume,
}) {
  const checkpoint = staging + '.copy_checkpoint'
  const snapshot = process.env.SNAPSHOT
  progress.step('核对源库版本、编码与专利总数')
  await src.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
  await src.query(
    "SET LOCAL work_mem='128MB'; SET LOCAL maintenance_work_mem='128MB'; SET LOCAL max_parallel_workers_per_gather=0",
  )
  const version =
    "SELECT current_setting('server_version_num')::int / 10000 major, current_setting('server_encoding') enc"
  const a = await row(src, version),
    b = await row(dst, version)
  if (a.major !== 15 || a.major !== b.major || a.enc !== b.enc)
    throw Error('二进制传输需要两端均为 PostgreSQL 15 且数据库编码一致')
  const origin = source + '.patent'
  if ((await row(src, 'SELECT count(*)::int n FROM ' + origin)).n !== 4841400)
    throw Error('原暂存表总数有变化')
  // 已知首百万的末尾 UUID。校验数量、唯一性、两端边界后才允许复制。
  progress.step('顺序筛选首百万 ID 和物理位置')
  await src.query(
    'SET LOCAL enable_indexscan=off; SET LOCAL enable_indexonlyscan=off; SET LOCAL enable_bitmapscan=off; SET LOCAL enable_nestloop=off; SET LOCAL enable_mergejoin=off',
  )
  await src.query(`CREATE TEMP TABLE chosen ON COMMIT DROP AS
    SELECT id,batch_id,ctid AS loc FROM ${origin} WHERE id <= '${hi}'::uuid`)
  await src.query('ALTER TABLE chosen ADD PRIMARY KEY(id); ANALYZE chosen')
  await check(src, 'chosen')
  progress.step('按物理位置划分每 10 万件的读取范围')
  const ends = (
    await src.query(`SELECT loc::text AS boundary FROM
    (SELECT loc,row_number() OVER(ORDER BY loc) AS n FROM chosen) q
    WHERE n % ${batch}=0 ORDER BY n`)
  ).rows.map((r) => r.boundary)
  if (ends.length !== 10 || ends.some((t) => !/^\(\d+,\d+\)$/.test(t)))
    throw Error('源表分段边界异常')
  const digest = (await row(src, ids('chosen'))).digest
  const plans = []
  for (const t of tables) {
    const schema = t === 'sync_batches' ? 'public' : 'cnipa'
    const fields = await columns(src, source, t)
    const target = await columns(dst, schema, t)
    if (
      fields.some(
        (f) =>
          f.udt_schema !== 'pg_catalog' ||
          !target.some(
            (g) =>
              f.column_name === g.column_name &&
              f.udt_name === g.udt_name &&
              g.udt_schema === 'pg_catalog',
          ),
      )
    )
      throw Error('暂存字段不兼容，已停止二进制传输 ' + t)
    plans.push({
      t,
      schema,
      names: fields.map((f) => quote(f.column_name)).join(','),
      select: fields.map((f) => 's.' + quote(f.column_name)).join(','),
      types: fields.map((f) => f.udt_name),
    })
  }
  const signature = createHash('sha256')
    .update(JSON.stringify([snapshot, source, digest, ends, plans]))
    .digest('hex')
  let done = new Map()
  if (resume) {
    const saved = (await dst.query('SELECT * FROM ' + checkpoint)).rows
    if (
      !saved.some((r) => r.part === 'init') ||
      saved.some((r) => r.signature !== signature)
    )
      throw Error('快照、表结构或物理分段已变化，未覆盖旧断点')
    done = new Map(saved.map((r) => [r.part, r.n]))
  }
  const mark = (part, n) =>
    dst.query(
      'INSERT INTO ' + checkpoint + '(part,n,signature) VALUES($1,$2,$3)',
      [part, n, signature],
    )
  progress.checkPause?.()
  await confirm(
    'COPY',
    resume
      ? '快照一致，将从已提交的暂存断点继续。'
      : '将分批提交暂存数据，主表每 10 万件提交。',
  )
  if (!resume)
    await transaction(dst, async () => {
      await dst.query('CREATE SCHEMA ' + staging)
      await dst.query(
        'CREATE TABLE ' +
          checkpoint +
          '(part text PRIMARY KEY,n bigint NOT NULL,signature text NOT NULL)',
      )
      for (const { t, names, schema } of plans)
        await dst.query(
          `CREATE TABLE ${staging}.${t} AS SELECT ${names} FROM ${schema}.${t} WITH NO DATA`,
        )
      await mark('init', 0)
    })
  let stop = false
  const pause = () => {
    stop = true
    progress.log('已收到暂停请求，将在当前暂存分段提交后退出，请勿关闭窗口')
  }
  process.on('SIGINT', pause)
  try {
    for (const [index, { t, names, select }] of plans.entries()) {
      const dest = staging + '.' + t
      const main = t === 'patent'
      const label = '暂存 ' + (index + 1) + '/' + plans.length + ' ' + t
      let committed = 0
      const parts = main ? ends.map((_, i) => 'patent:' + i) : [t]
      if (resume) {
        progress.step(label + ' 核对已提交断点')
        const expected = parts.reduce(
          (sum, key) => sum + Number(done.get(key) || 0),
          0,
        )
        if (
          Number((await row(dst, 'SELECT count(*) n FROM ' + dest)).n) !==
          expected
        )
          throw Error('暂存表与断点行数不一致 ' + t)
        if (expected)
          progress.log(label + ' 已提交 ' + expected.toLocaleString() + ' 行')
      }
      for (const [i, key] of parts.entries()) {
        progress.checkPause?.()
        if (stop) throw Error('已安全暂停，重跑 02 可续传')
        if (done.has(key)) {
          committed += Number(done.get(key))
          continue
        }
        let tail = 'JOIN chosen c ON c.id=s.patent_id'
        if (main)
          tail = `WHERE s.ctid > '${ends[i - 1] || '(0,0)'}'::tid AND s.ctid <= '${ends[i]}'::tid AND s.id BETWEEN '${lo}'::uuid AND '${hi}'::uuid`
        if (t === 'sync_batches')
          tail = 'WHERE s.batch_code IN (SELECT batch_id FROM chosen)'
        if (t === 'image_asset')
          tail = `WHERE s.id IN (SELECT i.asset_id FROM ${source}.patent_image i JOIN chosen c ON c.id=i.patent_id)`
        const sql = `SELECT ${select} FROM ${source}.${t} s ${tail}`
        const title =
          label +
          (main
            ? ' 第 ' +
              (i + 1) +
              '/10 段，已提交 ' +
              committed.toLocaleString() +
              '/1,000,000 件'
            : '')
        if (main && !i) {
          const plan = await src.query('EXPLAIN (COSTS OFF) ' + sql)
          progress.log('主表读取计划：' + plan.rows[0]['QUERY PLAN'])
        }
        const meter = transferMeter()
        progress.step(title, meter.detail)
        let count
        await transaction(dst, async () => {
          const output = src.query(
            to('COPY (' + sql + ') TO STDOUT WITH (FORMAT binary)'),
          )
          const input = dst.query(
            from(
              'COPY ' +
                dest +
                ' (' +
                names +
                ') FROM STDIN WITH (FORMAT binary)',
            ),
          )
          await pipeline(output, meter.stream, input)
          await src.query('SELECT 1')
          count = input.rowCount
          if (
            !Number.isSafeInteger(count) ||
            count !== output.rowCount ||
            (main && count !== batch)
          )
            throw Error('传输数量不符 ' + key)
          progress.step(
            title +
              ' | ' +
              meter.detail() +
              '，正在提交 ' +
              count.toLocaleString() +
              ' 行',
          )
          await mark(key, count)
        })
        committed += count
        progress.log(
          label +
            ' 已提交 ' +
            committed.toLocaleString() +
            (main ? '/1,000,000 件' : ' 行'),
        )
      }
    }
    if (stop) throw Error('已安全暂停，重跑 02 可继续校验')
    await check(dst, staging + '.patent')
    progress.step('逐一核对首百万 UUID 集合摘要')
    if ((await row(dst, ids(staging + '.patent'))).digest !== digest)
      throw Error('暂存专利集合与来源不一致')
    await src.query('COMMIT')
    await dst.query(
      'CREATE TABLE ' +
        staging +
        '.package_info AS SELECT $1::text AS snapshot',
      [snapshot],
    )
    progress.log('13 张暂存表均已提交，后续重跑可复用')
  } finally {
    process.off('SIGINT', pause)
  }
}
