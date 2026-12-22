import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { acquireSmsUpdateClient, getSmsCleanupPatent } from '@/lib/pg-db'
import { removePatentImage } from '@/lib/repair-oss-client'

export const smsNamePattern=/^SMS_[1-9]\d*\.JPG$/i

export function removeSmsMarkers(value:unknown,names:ReadonlySet<string>):unknown {
  if(typeof value==='string') return value.replace(/\[\[PATENT_IMAGE:(SMS_[1-9]\d*\.JPG)\]\]/gi,(marker,name:string)=>names.has(name.toUpperCase())?'':marker)
  if(Array.isArray(value)) return value.map(item=>removeSmsMarkers(item,names))
  if(value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,removeSmsMarkers(item,names)]))
  return value
}

/** Delete only SMS names explicitly listed in this patent's duplicate candidates. */
export async function deleteDuplicateSms(number:string,batch:string,imageNames:string[]) {
  const match=/^CN(\d{7,12})[ABCUSY]\d?$/.exec(number)
  if(!match || !/^[A-Za-z0-9_-]+$/.test(batch)) throw new Error('正文图删除范围无效')
  const names=[...new Set(imageNames.map(name=>name.trim().toUpperCase()).filter(name=>smsNamePattern.test(name)))].sort()
  if(!names.length) return {removed:0,objects:0}
  const fingerprint=createHash('sha256').update(JSON.stringify([batch,names])).digest('hex')
  const directory=path.resolve('data/patent-image-repair/sms-deletions',number,fingerprint)
  const completed=path.join(directory,'completed')
  try {await readFile(completed);return {removed:0,objects:0,alreadyCleaned:true}} catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT') throw error}
  const patentId=await getSmsCleanupPatent(number,batch)
  const prefix=`patents/${batch}/${match[1]}/`
  const wanted=new Set(names)
  const journalPath=path.join(directory,'pending.json')
  let keys:string[]=[]
  try {
    const saved=JSON.parse(await readFile(journalPath,'utf8'))
    if(saved.fingerprint!==fingerprint || !Array.isArray(saved.keys) || saved.keys.some((key:unknown)=>typeof key!=='string'||!key.startsWith(prefix)||!wanted.has(key.slice(prefix.length).toUpperCase()))) throw new Error('正文图片删除日志无效，未删除')
    keys=saved.keys
  } catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT') throw error}
  const client=await acquireSmsUpdateClient()
  let removed=0
  try {
    await client.query('BEGIN')
    const patent=await client.query<{description:unknown}>('SELECT description FROM cnipa.patent WHERE id=$1 AND batch_id=$2 FOR UPDATE',[patentId,batch])
    if(patent.rowCount!==1) throw new Error('专利记录已变化，未删除正文图片')
    const rows=await client.query<{id:string;file_name:string;oss_key:string;is_abstract:boolean}>(`SELECT id,file_name,oss_key,is_abstract FROM cnipa.patent_image WHERE patent_id=$1 AND upper(file_name)=ANY($2::text[]) FOR UPDATE`,[patentId,names])
    if(rows.rows.some(row=>row.is_abstract || !row.oss_key.startsWith(prefix) || !wanted.has(row.oss_key.slice(prefix.length).toUpperCase()))) throw new Error('重名正文图片与摘要图或其他路径关联，未删除')
    keys=[...new Set([...keys,...rows.rows.map(row=>row.oss_key)])]
    await mkdir(directory,{recursive:true})
    // Persist keys before removing associations; a failed object delete can be retried.
    await writeFile(journalPath,JSON.stringify({fingerprint,keys}),'utf8')
    const description=removeSmsMarkers(patent.rows[0].description,wanted)
    if(JSON.stringify(description)!==JSON.stringify(patent.rows[0].description)) await client.query('UPDATE cnipa.patent SET description=$2::jsonb WHERE id=$1',[patentId,JSON.stringify(description)])
    await client.query('DELETE FROM cnipa.patent_image WHERE id=ANY($1::uuid[])',[rows.rows.map(row=>row.id)])
    removed=rows.rows.length
    await client.query('COMMIT')
  } catch(error) {await client.query('ROLLBACK').catch(()=>{});throw error}
  finally {client.release()}
  // Never delete storage objects until removal of database associations is confirmed.
  for(const key of keys) await removePatentImage(key)
  await writeFile(completed,JSON.stringify({removed,objects:keys.length,completedAt:new Date().toISOString()}),'utf8')
  return {removed,objects:keys.length}
}
