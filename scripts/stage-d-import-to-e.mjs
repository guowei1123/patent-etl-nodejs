import fs from 'node:fs'
import { parseEnv } from 'node:util'
import { pipeline } from 'node:stream/promises'
import pg from 'pg'
import { from, to } from 'pg-copy-streams'

const tables = [
  ['public', 'sync_batches'],
  ...[
    'patent', 'patent_applicant', 'patent_inventor', 'patent_agent',
    'patent_ipc', 'patent_citation', 'patent_examiner', 'patent_assignee',
    'patent_claim', 'image_asset', 'patent_image',
    'history_import_part', 'ftp_import_skipped',
  ].map(name => ['cnipa', name]),
]
const staging = 'd_import_transfer_20261211_durable'
const quote = name => '"' + name.replaceAll('"', '""') + '"'

function connect(file) {
  const env = parseEnv(fs.readFileSync(file, 'utf8'))
  return new pg.Client({
    host: env.CNIPA_PG_HOST,
    port: Number(env.CNIPA_PG_PORT),
    database: env.CNIPA_PG_DB,
    user: env.CNIPA_PG_USER,
    password: env.CNIPA_PG_PASSWORD,
    connectionTimeoutMillis: 10000,
    application_name: 'stage-d-import-to-e',
  })
}

async function columns(connection, schema, table) {
  const result = await connection.query(
    `SELECT column_name, udt_schema, udt_name FROM information_schema.columns
     WHERE table_schema=$1 AND table_name=$2 AND is_generated='NEVER'
     ORDER BY ordinal_position`, [schema, table],
  )
  return result.rows
}

const source = connect('.env')
const target = connect('.env.e-source')
try {
  await Promise.all([source.connect(), target.connect()])
  for (const [connection, name, disk] of [[source, 'patent_import_d', 'D:'], [target, 'patent_etl', 'E:']]) {
    const { rows: [row] } = await connection.query(
      "SELECT current_database() AS db, left(current_setting('data_directory'),2) AS disk",
    )
    if (row.db !== name || row.disk.toUpperCase() !== disk) throw Error('数据库实例与预期不符')
  }
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await target.query('BEGIN')
  await target.query(`CREATE SCHEMA ${staging}`)
  for (const [schema, table] of tables) {
    const [sourceColumns, targetColumns] = await Promise.all([
      columns(source, schema, table), columns(target, schema, table),
    ])
    const targetTypes = new Map(targetColumns.map(column => [column.column_name, column.udt_schema + '.' + column.udt_name]))
    if (!sourceColumns.length || sourceColumns.some(column => !targetTypes.has(column.column_name)))
      throw Error(`需要核对表结构 ${schema}.${table}`)
    const binary = sourceColumns.every(column => targetTypes.get(column.column_name) === column.udt_schema + '.' + column.udt_name && column.udt_schema === 'pg_catalog')
    const names = sourceColumns.map(column => quote(column.column_name)).join(', ')
    const origin = quote(schema) + '.' + quote(table)
    const destination = staging + '.' + quote(table)
    const format = binary ? 'binary' : 'text'
    await target.query(`CREATE TABLE ${destination} AS SELECT ${names} FROM ${origin} WITH NO DATA`)
    console.log('复制', origin)
    await pipeline(
      source.query(to(`COPY (SELECT ${names} FROM ${origin}) TO STDOUT WITH (FORMAT ${format})`)),
      target.query(from(`COPY ${destination} (${names}) FROM STDIN WITH (FORMAT ${format})`)),
    )
    await target.query(`ANALYZE ${destination}`)
  }
  await target.query('COMMIT')
  await source.query('COMMIT')
  console.log('E 盘暂存已完成', staging)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  await Promise.allSettled([source.end(), target.end()])
}
