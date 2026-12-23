import path from 'node:path'
import {lstat,readFile,readdir,realpath,rmdir,unlink} from 'node:fs/promises'
import type {localRepairDrive} from '../../lib/oss-client.ts'

type Drive=Awaited<ReturnType<typeof localRepairDrive>>
const drawingKey=/^patents\/CN-PA-TXTS-[A-Za-z0-9_-]+\/\d{7,12}\/FT_[1-9]\d*\.JPG$/i
const partDirectory=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

async function checkedEntry(file:string,directory:boolean) {
  const stat=await lstat(file,{bigint:true})
  if(stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink!==BigInt(1))
    || path.relative(file,await realpath(file))!=='')
    throw new Error('损坏附图路径含链接或文件类型异常，未清理')
  return stat
}

// Only the observed single-drive layout is supported. Never recursively remove
// an object directory: it could contain unrelated objects or older versions.
export async function inspectLocalDrawing(drive:Drive,key:string) {
  const {root,bucket,deploymentId}=drive
  if(!drawingKey.test(key) || !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(bucket)
    || !path.isAbsolute(root) || root.startsWith('\\\\') || !deploymentId)
    throw new Error('附图对象路径或数据盘无效，未清理')
  await checkedEntry(root,true)
  await checkedEntry(path.join(root,'.minio.sys'),true)
  const formatPath=path.join(root,'.minio.sys','format.json')
  await checkedEntry(formatPath,false)
  const format=JSON.parse(await readFile(formatPath,'utf8'))
  if(format.format!=='xl-single' || format.id!==deploymentId ||
    format.xl?.sets?.length!==1 || format.xl.sets[0].length!==1)
    throw new Error('MinIO 部署编号或单盘格式不匹配，未清理')
  let dir=path.resolve(root)
  for(const segment of [bucket,...key.split('/')]) {
    dir=path.join(dir,segment)
    await checkedEntry(dir,true)
  }
  const entries=await readdir(dir)
  const parts=entries.filter(name=>name!=='xl.meta')
  if(!entries.includes('xl.meta') || parts.length>1 || parts.some(name=>!partDirectory.test(name)))
    throw new Error('附图目录含未知文件或多版本数据，未清理')
  const meta=path.join(dir,'xl.meta')
  const stat=await checkedEntry(meta,false)
  if(Number(stat.size)>16*1024*1024 || !(await readFile(meta)).every(byte=>byte===0))
    throw new Error('附图元数据并非已确认的全零损坏类型，未清理')
  const partDir=parts.length?path.join(dir,parts[0]):undefined
  if(partDir) {
    await checkedEntry(partDir,true)
    const files=await readdir(partDir)
    if(files.length>1 || files.some(name=>name!=='part.1')) throw new Error('附图分片结构异常，未清理')
    if(files.length) await checkedEntry(path.join(partDir,'part.1'),false)
    return {dir,meta,stat,partDir,part:files.length?path.join(partDir,'part.1'):undefined}
  }
  return {dir,meta,stat}
}

// The caller holds the asset lock, has rechecked corruption and has persisted
// the recovery marker. Remove metadata last so an interrupted cleanup can resume.
export async function deleteLocalCorruptDrawing(drive:Drive,key:string,beforeDelete:()=>void) {
  const {dir,meta,stat,partDir,part}=await inspectLocalDrawing(drive,key)
  const current=await checkedEntry(meta,false)
  if(current.ino!==stat.ino || current.dev!==stat.dev || current.ctimeNs!==stat.ctimeNs || current.size!==stat.size)
    throw new Error('附图元数据已变化，未清理')
  beforeDelete()
  if(part) await unlink(part)
  if(partDir) await rmdir(partDir)
  await unlink(meta)
  await rmdir(dir)
}
