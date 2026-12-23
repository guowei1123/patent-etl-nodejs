import drivers from '../patent-million/drivers.cjs'
import { mapImages, exportQuery } from './links.mjs'
import { createReadStream } from 'node:fs'
import { mkdir,open,readFile,writeFile,rename,stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import path from 'node:path'

const [mode,folder,scope='pending'] = process.argv.slice(2)
if (!['export','check','merge'].includes(mode) || !folder || !['all','history','pending'].includes(scope))
  throw Error('参数错误，请使用双击脚本')
const e=process.env
const db=new drivers.Client({host:'127.0.0.1',port:Number(e.PGPORT),database:e.PGDATABASE,user:e.PGUSER,
  password:e.PGPASSWORD,connectionTimeoutMillis:8000,application_name:'patent-image-transfer'})
const file=path.resolve(folder,'images.jsonl')
const manifest=path.resolve(folder,'manifest.json')
async function hashFile() {
  const hash=createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
async function dump() {
  await mkdir(folder,{recursive:true})
  const out=await open(file,'wx')
  let count=0,images=0
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const pending=(await db.query("SELECT to_regclass('cnipa.history_pending_image') AS pending")).rows[0].pending
    await db.query('DECLARE links NO SCROLL CURSOR FOR '+exportQuery(pending,scope))
    while(true){
      const {rows}=await db.query('FETCH 250 FROM links')
      if (!rows.length) break
      for(const row of rows){
        if(!/^CN\d{7,12}[ABCUY]\d?$/.test(row.publication)) throw Error('来源文献号异常，请核对')
        images+=row.images.length
      }
      count+=rows.length
      await out.writeFile(rows.map(row=>JSON.stringify(row)+'\n').join(''))
      if(count%10000===0) console.log('已导出文献',count)
    }
    await db.query('COMMIT')
  } finally {await out.close()}
  const meta={version:1,scope,count,images,sha256:await hashFile()}
  await writeFile(manifest,JSON.stringify(meta,null,2),{flag:'wx'})
  console.log('已导出文献',count,'图片关联',images,'目录',folder)
}
async function transfer(target){
  const apply=mode==='merge'
  const meta=JSON.parse(await readFile(manifest,'utf8'))
  if(meta.version!==1 || await hashFile()!==meta.sha256) throw Error('迁移包不完整或校验失败')
  const token=createHash('sha256').update(meta.sha256+JSON.stringify(target)).digest('hex')
  const checkpoint=path.resolve('checkpoint-'+token+'.json')
  let skip=0
  if(apply){
    const lock=await db.query("SELECT pg_try_advisory_lock(hashtext('merge-d-import-on-e')) AS ok")
    if(!lock.rows[0].ok) throw Error('已有合并任务运行')
    try{skip=JSON.parse(await readFile(checkpoint,'utf8')).done}
    catch(err){if(err.code!=='ENOENT')throw err}
  }
  const report=await open(path.resolve(mode+'-'+Date.now()+'.jsonl'),'wx')
  let batch=[],done=0
  const totals={}
  async function flush(){
    if(!batch.length)return
    await db.query('BEGIN')
    await db.query("SET LOCAL lock_timeout='10s'")
    const {stats,issues}=await mapImages(db,batch,apply)
    if(issues.length) await report.writeFile(issues.map(i=>JSON.stringify(i)+'\n').join(''))
    await db.query(apply?'COMMIT':'ROLLBACK')
    for(const {outcome,n} of stats) totals[outcome]=(totals[outcome]||0)+n
    if(apply){
      await writeFile(checkpoint+'.tmp',JSON.stringify({done}))
      await rename(checkpoint+'.tmp',checkpoint)
    }
    console.log('已处理文献',done,'/',meta.count,'本次图片关联',totals)
    batch=[]
  }
  try{
    for await(const line of createInterface({input:createReadStream(file),crlfDelay:Infinity})){
      if(++done<=skip)continue
      const row=JSON.parse(line)
      if(!/^CN\d{7,12}[ABCUY]\d?$/.test(row.publication)||!Array.isArray(row.images)||
        row.images.some(i=>!i.file_name||!i.image_role||!i.content_hash||!i.oss_key?.startsWith('patents/')))
        throw Error('迁移包记录异常，行号 '+done)
      batch.push(row)
      if(batch.length===10000)await flush()
    }
    if(done!==meta.count)throw Error('文献数量与清单不一致')
    await flush()
    if(apply && done){
      // 已跑完的包允许以后重新匹配之前缺失的主表。
      await writeFile(checkpoint,JSON.stringify({done:0}))
    }
    console.log(apply?'合并结束':'检查结束，业务表未修改',totals)
  } finally {await report.close()}
}
try{
  await db.connect()
  const target=(await db.query("SELECT current_database() db,inet_server_port() port,current_setting('data_directory') dir")).rows[0]
  console.log('当前数据库',target)
  if(mode==='export')await dump()
  else {
    await stat(manifest)
    if(mode==='merge'){
      const prompt=createInterface({input:process.stdin,output:process.stdout})
      const answer=await new Promise(resolve=>prompt.question('请核对目标库，确认已备份且图片对象可访问。输入 MERGE 执行合并 ',resolve))
      prompt.close()
      if(answer!=='MERGE')throw Error('已取消')
    }
    await transfer(target)
  }
}catch(error){
  await db.query('ROLLBACK').catch(()=>{})
  console.error(error.message)
  process.exitCode=1
}finally{await db.end()}
