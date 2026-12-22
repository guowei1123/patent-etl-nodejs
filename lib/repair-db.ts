import { readFileSync } from 'node:fs'
import pg from 'pg'

let pool: pg.Pool | undefined

export function createRepairPool() {
  let password = process.env.PATENT_REPAIR_DB_PASSWORD
  if (!password) {
    try {
      password = JSON.parse(readFileSync('data/patent-image-repair-db-password.json', 'utf8')) as string
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  if (typeof password !== 'string' || !password)
    throw new Error('附图修复库密码未配置，请运行“双击配置附图修复库连接.cmd”')
  return new pg.Pool({
    host: '127.0.0.1',
    port: 5434,
    database: 'patent_repair_offline',
    user: 'offline_repair',
    password,
    connectionTimeoutMillis: 10000,
  })
}

export function getRepairPool() {
  return pool ??= createRepairPool()
}
