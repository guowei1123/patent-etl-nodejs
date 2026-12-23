import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {mkdtemp,mkdir,readFile,rm,symlink,writeFile} from 'node:fs/promises'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {deleteLocalCorruptDrawing} from './local-drawing'

const key='patents/CN-PA-TXTS-10-B-20240830/118423454/FT_1.JPG'
const uuid='74d5ead4-449c-4719-a05a-543196eee329'
const drive={root:'',deploymentId:'fixture',bucket:'patent-images'}
let dir:string
let meta:string
const remove=()=>deleteLocalCorruptDrawing(drive,key,()=>{})

beforeEach(async()=>{
  drive.root=await mkdtemp(path.join(tmpdir(),'repair-drawing-'))
  await mkdir(path.join(drive.root,'.minio.sys'))
  await writeFile(path.join(drive.root,'.minio.sys','format.json'),JSON.stringify({
    format:'xl-single',id:drive.deploymentId,xl:{sets:[['one']]},
  }))
  dir=path.join(drive.root,drive.bucket,key)
  await mkdir(dir,{recursive:true})
  meta=path.join(dir,'xl.meta')
  await writeFile(meta,Buffer.alloc(512))
  await writeFile(path.join(dir,'..','FT_2.JPG'),'sibling')
})
afterEach(async()=>{
  if(path.dirname(drive.root)===path.resolve(tmpdir()) && path.basename(drive.root).startsWith('repair-drawing-'))
    await rm(drive.root,{recursive:true,force:true})
})

it.each([false,true])('只清理目标目录及已核对的文件，存在外部分片 %s',async split=>{
  if(split) {
    await mkdir(path.join(dir,uuid))
    await writeFile(path.join(dir,uuid,'part.1'),'old image')
  }
  await remove()
  await expect(readFile(meta)).rejects.toMatchObject({code:'ENOENT'})
  await expect(readFile(path.join(dir,'..','FT_2.JPG'),'utf8')).resolves.toBe('sibling')
})

it('部署编号不符、非附图路径和失去事务锁时不删除',async()=>{
  const start=vi.fn()
  await expect(deleteLocalCorruptDrawing({...drive,deploymentId:'other'},key,start)).rejects.toThrow('部署编号')
  for(const invalid of ['SMS_1.JPG','../FT_1.JPG','123.JPG','FT_1.JPG/other'])
    await expect(deleteLocalCorruptDrawing(drive,key.replace('FT_1.JPG',invalid),start)).rejects.toThrow('路径')
  expect(start).not.toHaveBeenCalled()
  await expect(deleteLocalCorruptDrawing(drive,key,()=>{throw new Error('连接中断')})).rejects.toThrow('连接中断')
  expect(await readFile(meta)).toEqual(Buffer.alloc(512))
})

it('保留含有效字节的元数据和未知文件',async()=>{
  await writeFile(meta,'XL2 data')
  await expect(remove()).rejects.toThrow('全零')
  await writeFile(path.join(dir,'other'),'unrelated')
  await expect(remove()).rejects.toThrow('未知文件')
  expect(await readFile(meta,'utf8')).toBe('XL2 data')
})

it('不跟随分片目录链接',async()=>{
  const other=path.join(drive.root,'other')
  await mkdir(other)
  await writeFile(path.join(other,'part.1'),'keep')
  await symlink(other,path.join(dir,uuid),'junction')
  await expect(remove()).rejects.toThrow('链接')
  expect(await readFile(path.join(other,'part.1'),'utf8')).toBe('keep')
})
