import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const exists = file => access(file).then(() => true, () => false)

export function versionMajor(text) {
  const match = /(?:PostgreSQL\)?\s+)?(\d+)\.\d+/.exec(text)
  return match ? Number(match[1]) : 0
}

export function selectTools(tools, serverMajor) {
  return tools.filter(tool => tool.major >= serverMajor)
    .sort((a, b) => (a.major === serverMajor ? -1 : b.major === serverMajor ? 1 : a.major - b.major))[0]
}

export function connectionEnvironment(config, inherited = process.env) {
  const env = { ...inherited }
  for (const name of Object.keys(env)) {
    if (name.startsWith('PG')) delete env[name]
  }
  if (config.DATABASE_URL) env.PGDATABASE = config.DATABASE_URL
  else {
    if (!config.CNIPA_PG_HOST || !config.CNIPA_PG_DB || !config.CNIPA_PG_USER) {
      throw Error('项目缺少数据库配置，请先完成安装配置。')
    }
    Object.assign(env, {
      PGHOST: config.CNIPA_PG_HOST, PGPORT: config.CNIPA_PG_PORT || '5432',
      PGDATABASE: config.CNIPA_PG_DB, PGUSER: config.CNIPA_PG_USER,
      PGPASSWORD: config.CNIPA_PG_PASSWORD || '',
    })
  }
  return { ...env, PGCONNECT_TIMEOUT: '10', PGAPPNAME: 'patent-database-export', PGCLIENTENCODING: 'UTF8' }
}

export function redact(text, config) {
  let result = String(text)
  const secrets = [config.DATABASE_URL, config.CNIPA_PG_PASSWORD]
  if (config.DATABASE_URL) {
    try {
      const password = new URL(config.DATABASE_URL).password
      secrets.push(password, decodeURIComponent(password))
    } catch { /* invalid URL */ }
  }
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    result = result.split(secret).join('[已隐藏]')
  }
  return result.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[数据库连接已隐藏]')
}

function run(file, args, env, onTick) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = '', errors = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-32000) })
    const timer = onTick ? setInterval(() => { void onTick().catch(() => {}) }, 10000) : undefined
    child.on('error', error => { clearInterval(timer); reject(error) })
    child.on('close', code => {
      clearInterval(timer)
      if (code === 0) resolve({ output, errors })
      else reject(Error(`${path.basename(file)} 失败（退出代码 ${code}）：${errors || '进程被中断或无法启动'}`))
    })
  })
}

async function findTools() {
  const directories = new Set()
  const discovered = new Set()
  try {
    for (const file of execFileSync('where.exe', ['pg_dump.exe'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/)) {
      directories.add(path.dirname(file))
    }
  } catch { /* PATH may not include PostgreSQL */ }
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
    const parent = path.join(base, 'PostgreSQL')
    for (const name of await readdir(parent).catch(() => [])) directories.add(path.join(parent, name, 'bin'))
  }
  // 注册表兼容自定义安装目录；仅查询安装位置，不读取账号密码。
  try {
    const query = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $ErrorActionPreference='SilentlyContinue'; foreach ($root in @('HKLM:\\SOFTWARE\\PostgreSQL\\Installations','HKLM:\\SOFTWARE\\WOW6432Node\\PostgreSQL\\Installations')) { Get-ChildItem -LiteralPath $root | ForEach-Object { (Get-ItemProperty -LiteralPath $_.PSPath).'Base Directory' } }"
    for (const base of execFileSync('powershell.exe', ['-NoProfile', '-Command', query], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/).filter(Boolean)) {
      directories.add(path.join(base, 'bin'))
    }
  } catch { /* prompt below if not found */ }
  return { directories, discovered }
}

async function readTools(directories, discovered, config) {
  const tools = []
  for (const directory of directories) {
    const file = path.join(directory, 'pg_dump.exe')
    if (discovered.has(file) || !await exists(file) || !await exists(path.join(directory, 'pg_restore.exe'))) continue
    discovered.add(file)
    try {
      const { output } = await run(file, ['--version'], process.env)
      const major = versionMajor(output)
      if (major) tools.push({ file, directory, major, version: output.trim() })
    } catch (error) { console.log(redact(error.message, config)) }
  }
  return tools
}

async function main() {
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  let client
  let config = {}
  try {
    const configuredRoot = process.argv[2]
    let project = configuredRoot && path.resolve(configuredRoot)
    if (!project) {
      for (const candidate of [here, path.dirname(here), path.join(here, 'patent-etl-nodejs')]) {
        if (await exists(path.join(candidate, 'package.json')) && await exists(path.join(candidate, '.env'))) { project = candidate; break }
      }
      if (!project && await exists(path.join(here, 'project-location.txt'))) {
        project = (await readFile(path.join(here, 'project-location.txt'), 'utf8')).trim()
      }
    }
    if (!project) project = (await prompt.question('请输入实际项目根目录完整路径（其中有 package.json 和 .env）：')).trim().replace(/^"|"$/g, '')
    project = path.resolve(project)
    if (!await exists(path.join(project, '.env'))) throw Error('此目录缺少 .env，请选择对方实际使用的项目目录。')
    const require = createRequire(path.join(project, 'package.json'))
    const nextRequire = createRequire(require.resolve('next/package.json'))
    // 与默认 pnpm dev 保持一致，支持 .env.local 等配置覆盖规则。
    const loaded = nextRequire('@next/env').loadEnvConfig(project, true, { info() {}, error() {} })
    config = loaded.combinedEnv
    console.log(`项目目录：${project}`)
    console.log('请先在工作台暂停同步、处理和导入任务；保持 PostgreSQL 服务运行。')
    const env = connectionEnvironment(config)
    const pg = require('pg')
    client = new pg.Client(config.DATABASE_URL
      ? { connectionString: config.DATABASE_URL, connectionTimeoutMillis: 10000, statement_timeout: 15000 }
      : { host: env.PGHOST, port: Number(env.PGPORT), database: env.PGDATABASE, user: env.PGUSER, password: env.PGPASSWORD, connectionTimeoutMillis: 10000, statement_timeout: 15000 })
    await client.connect()
    const { rows: [database] } = await client.query("SELECT current_database() AS name, current_setting('server_version') AS version, current_setting('server_version_num')::int AS version_number, to_regclass('cnipa.patent')::text AS patent_table")
    if (!database.patent_table) throw Error('此数据库没有 cnipa.patent 表，请核对所选项目的数据库配置。')
    console.log(`将导出数据库：${database.name}；PostgreSQL ${database.version}`)
    const serverMajor = Math.floor(database.version_number / 10000)
    const { directories, discovered } = await findTools()
    const candidates = await readTools(directories, discovered, config)
    let tool = selectTools(candidates, serverMajor)
    if (!tool) {
      const bin = (await prompt.question(`未找到适配 PostgreSQL ${serverMajor} 的客户端。请输入含 pg_dump.exe 和 pg_restore.exe 的 bin 目录：`)).trim().replace(/^"|"$/g, '')
      directories.add(bin)
      candidates.push(...await readTools(directories, discovered, config))
      tool = selectTools(candidates, serverMajor)
    }
    if (!tool) throw Error('找不到兼容的 pg_dump/pg_restore。请安装与数据库主版本一致的 PostgreSQL 命令行工具。')
    console.log(`导出工具：${tool.file}（${tool.version}）`)
    const destination = (await prompt.question('输出文件夹（直接回车使用项目下 outputs/postgresql-export）：')).trim().replace(/^"|"$/g, '')
    const parent = destination ? path.resolve(destination) : path.join(project, 'outputs', 'postgresql-export')
    if ((await prompt.question('确认导出上面这个数据库？输入 Y 开始：')).trim().toUpperCase() !== 'Y') {
      console.log('已取消导出。'); return
    }
    await client.end(); client = undefined
    const directory = path.join(parent, `数据库导出_${new Date().toISOString().replace(/[:.]/g, '-')}_${process.pid}`)
    await mkdir(directory, { recursive: true })
    const partial = path.join(directory, 'patent_etl.backup.partial')
    const archive = path.join(directory, 'patent_etl.backup')
    console.log(`正在导出，文件较大时请保持窗口打开：${directory}`)
    try {
      const result = await run(tool.file, ['--format=custom', '--no-owner', '--no-privileges', '--no-tablespaces', '--no-password', '--lock-wait-timeout=60000', '--file', partial], env, async () => {
        const size = await stat(partial).then(s => s.size, () => 0)
        console.log(`导出进行中，当前文件约 ${(size / 1024 / 1024).toFixed(1)} MB`)
      })
      const listing = await run(path.join(tool.directory, 'pg_restore.exe'), ['--list', partial], env)
      if (!/TABLE DATA cnipa patent /m.test(listing.output)) throw Error('备份目录未找到专利主表数据项，已保留未完成文件，请检查。')
      if (result.errors) await writeFile(path.join(directory, '导出工具提示.txt'), redact(result.errors, config), 'utf8')
      console.log('导出完成，正在计算文件校验值…')
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(partial)) hash.update(chunk)
      const checksum = hash.digest('hex')
      await rename(partial, archive)
      await writeFile(path.join(directory, 'SHA256.txt'), `${checksum}  patent_etl.backup\r\n`, 'utf8')
      await writeFile(path.join(directory, '导出说明.txt'), '\ufeff' + [
        `数据库：${database.name}`, `源数据库版本：${database.version}`, `导出工具：${tool.version}`,
        `完成时间：${new Date().toISOString()}`, `备份字节数：${(await stat(archive)).size}`,
        '范围：完整数据库结构和数据，包括专利标题、摘要、说明书、权利要求、原始XML及关联表。',
        '已通过 pg_dump 退出码及 pg_restore --list 目录检查；未做完整恢复验证。',
        '不包含 MinIO/OSS 实际图片，也不包含 PostgreSQL 全局用户账号。',
        '请将整个导出文件夹发给接收方，不需要发送 .env 或数据库密码。',
        '接收方先备份自己的数据库，将本备份恢复到独立临时库，再按业务键去重合并；不可直接覆盖现有库。',
        '使用与导出工具同主版本或更新的 pg_restore；向更旧 PostgreSQL 服务器迁移可能需要兼容处理。',
      ].join('\r\n'), 'utf8')
      console.log(`导出成功！请发送整个文件夹：${directory}`)
    } catch (error) {
      await writeFile(path.join(directory, '导出失败.txt'), '\ufeff' + redact(error.message, config) + '\r\n.partial 是未完成文件，不可用于恢复；再次运行会创建新目录。', 'utf8')
      throw error
    }
  } catch (error) {
    console.error(`导出失败：${redact(error.message, config)}`)
    process.exitCode = 1
  } finally {
    if (client) await client.end().catch(() => {})
    prompt.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main()
