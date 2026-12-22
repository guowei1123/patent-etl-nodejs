import {createHash} from 'node:crypto'
import {mkdir,open,readFile,unlink} from 'node:fs/promises'
import path from 'node:path'
import type {DrawingState} from '../../lib/repair-oss-client.ts'

type Replacement={key:string;asset:string;pdfHash:string;imageHash:string}
const directory=path.resolve('data/patent-image-repair/pending-corrupt-drawings')
const marker=(key:string)=>path.join(directory,createHash('sha256').update(key).digest('hex')+'.json')

// A missing object is recoverable only when this repair previously confirmed
// corruption and persisted a replacement intent for this exact key.
export async function pendingDrawing(key:string):Promise<Replacement|undefined> {
  try {
    const saved=JSON.parse(await readFile(marker(key),'utf8'))
    if(saved.key!==key || !saved.asset || !saved.pdfHash || !saved.imageHash) throw new Error('损坏附图恢复记录无效')
    return saved
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=='ENOENT') throw error
  }
}

/** Called under the asset lock, after all JPEGs and the entire mapping have been verified. */
export async function replaceCorruptDrawing(plan:Replacement,ops:{
  inspect:(key:string)=>Promise<DrawingState>
  remove:(key:string)=>Promise<void>
  uploadAndVerify:()=>Promise<void>
}) {
  const {key}=plan
  const saved=await pendingDrawing(key)
  if(saved && (saved.asset!==plan.asset || saved.pdfHash!==plan.pdfHash || saved.imageHash!==plan.imageHash))
    throw new Error('待恢复附图与原资产或新图哈希不一致，未执行替换')
  const state=await ops.inspect(key)
  if(state==='missing' && !saved) throw Object.assign(new Error('旧附图已移走，跳过替换'),{code:'STORAGE_MISSING'})
  if(state==='corrupt') {
    if(!saved) {
      await mkdir(directory,{recursive:true})
      const file=await open(marker(key),'wx')
      try {await file.writeFile(JSON.stringify(plan));await file.sync()} finally {await file.close()}
    }
    await ops.remove(key)
  }
  await ops.uploadAndVerify()
  if(saved || state==='corrupt') await unlink(marker(key))
}
