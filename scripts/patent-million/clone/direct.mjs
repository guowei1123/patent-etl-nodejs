import path from 'node:path'
import { statSync } from 'node:fs'
import { stage } from './stage.mjs'
import { createInterface } from 'node:readline/promises'
import drivers from './drivers.cjs'
import { merge } from './merge.mjs'
import { progressReporter } from './progress.mjs'
const { Client } = drivers
const source = 'd_import_transfer_20261211_durable'
const staging = 'company_20261211_first_million'
const common = {
  host: '127.0.0.1',
  connectionTimeoutMillis: 15000,
  application_name: 'first-million-local',
  options:
    '-c idle_in_transaction_session_timeout=0 -c client_encoding=UTF8 -c DateStyle=ISO,YMD -c statement_timeout=0',
}
const sourceConfig = {
  ...common,
  port: 5436,
  database: 'patent_etl',
  user: 'postgres',
  password: process.env.SRC_PASS,
}
const src = new Client(sourceConfig)
const targetConfig = {
  ...common,
  port: Number(process.env.DST_PORT),
  database: process.env.DST_DB,
  user: process.env.DST_USER,
  password: process.env.DST_PASS,
}
const dst = new Client(targetConfig)
const row = async (db, q, args) => (await db.query(q, args)).rows[0]
function observer(config, db, name) {
  const monitor = new Client({
    ...config,
    application_name: 'first-million-progress',
    connectionTimeoutMillis: 3000,
    query_timeout: 5000,
  })
  let ready = false
  const label = name + '(' + config.port + ')'
  monitor.on('error', () => {
    ready = false
  })
  return {
    async connect() {
      try {
        await monitor.connect()
        ready = true
      } catch {
        ready = false
      }
    },
    async read() {
      if (!ready) return label + ' 监测不可用'
      try {
        return label + ' ' + (await activity(monitor, db.processID))
      } catch {
        return label + ' 暂时无法读取状态'
      }
    },
    close: () => monitor.end(),
  }
}
const observers = [
  observer(sourceConfig, src, '源库'),
  observer(targetConfig, dst, '目标库'),
]
const progress = progressReporter(
  path.dirname(process.env.LOCAL_DATA),
  async () => (await Promise.all(observers.map((o) => o.read()))).join(' | '),
)
const pauseFile = new URL('./merge-pause.request', import.meta.url)
const pauseVersion = () =>
  statSync(pauseFile, { throwIfNoEntry: false })?.mtimeMs
const initialPause = pauseVersion()
progress.checkPause = () => {
  if (pauseVersion() !== initialPause) {
    const error = new Error(
      '已按请求暂停，已提交的进度保留。等待本地副本正常关闭。',
    )
    error.code = 'PAUSE'
    throw error
  }
}
async function activity(monitor, pid) {
  const stat = await row(
    monitor,
    `SELECT a.state,a.wait_event_type,a.wait_event,
    c.tuples_processed,i.phase,i.blocks_done,i.blocks_total FROM pg_stat_activity a
    LEFT JOIN pg_stat_progress_create_index i ON i.pid=a.pid LEFT JOIN pg_stat_progress_copy c ON c.pid=a.pid WHERE a.pid=$1`,
    [pid],
  )
  if (!stat) return '未检测到会话'
  if (stat.state === 'idle') return '空闲，等待下一条指令'
  if (stat.state === 'idle in transaction') return '事务中，等待下一条指令'
  const wait =
    stat.wait_event_type === 'Lock'
      ? '等待数据库锁'
      : stat.wait_event_type === 'IO'
        ? '等待磁盘读写'
        : stat.wait_event_type === 'Client'
          ? '等待客户端传输'
          : stat.wait_event_type
  return [
    stat.state === 'active' ? '执行中' : stat.state,
    wait,
    stat.wait_event,
    stat.tuples_processed != null
      ? '本段 COPY ' + Number(stat.tuples_processed).toLocaleString() + ' 行'
      : '',
    stat.phase,
    Number(stat.blocks_total)
      ? '索引当前阶段块数 ' + stat.blocks_done + '/' + stat.blocks_total
      : '',
  ]
    .filter(Boolean)
    .join(' · ')
}
async function confirm(word, msg) {
  progress.step('等待确认 ' + word)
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
  progress.step('核对首百万条数和 ID 范围 ' + table)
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
async function main() {
  progress.step('连接本地副本和目标库，核对数据库身份')
  await src.connect()
  await dst.connect()
  await Promise.all(observers.map((o) => o.connect()))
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
  const exists = !!(
    await row(dst, 'SELECT to_regnamespace($1) found', [staging])
  ).found
  if (
    exists &&
    (
      await row(dst, 'SELECT to_regclass($1) found', [
        staging + '.package_info',
      ])
    ).found
  ) {
    progress.step('发现既有暂存区，核对快照')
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
      ).found
    ) {
      const checkpoint = await row(
        dst,
        'SELECT completed,last_id FROM ' + staging + '.merge_checkpoint',
      )
      if (checkpoint?.completed) {
        progress.log('此包已完成，无需重复合并')
        return
      }
      if (checkpoint?.last_id)
        progress.log('检测到已提交断点 ' + checkpoint.last_id)
    }
    progress.log('暂存区已核对，将复用已有数据，不再传输。')
  } else {
    if (
      exists &&
      !(
        await row(dst, 'SELECT to_regclass($1) found', [
          staging + '.copy_checkpoint',
        ])
      ).found
    )
      throw Error('发现无法识别的暂存区，请核查，未覆盖')
    await stage({
      src,
      dst,
      source,
      staging,
      progress,
      confirm,
      check,
      resume: exists,
    })
  }
  progress.checkPause()
  await merge(dst, staging, false, progress)
  progress.checkPause()
  await confirm(
    'MERGE',
    '请先备份目标库并暂停其他写入。合并会补充已有专利并删除同申请号已授权的申请记录，每10万件提交。',
  )
  progress.checkPause()
  await merge(dst, staging, true, progress)
  progress.log('首百万合并完成，等待关闭本地副本')
}
try {
  await main()
} catch (e) {
  if (e.code === 'PAUSE') progress.log(e.message)
  else {
    progress.log('任务未全部完成，请查看窗口错误和最后一次提交记录')
    console.error(e.message)
    process.exitCode = 1
  }
} finally {
  progress.stop()
  await Promise.allSettled([
    src.end(),
    dst.end(),
    ...observers.map((o) => o.close()),
  ])
}
