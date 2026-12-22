import * as storage from './oss-client.ts'

// Repair uses keys from existing database records, independent of import mode.
const options={originalPath:true} as const
export const isOssConfigured=storage.isOssConfigured
export const patentImageExists=(key:string)=>storage.patentImageExists(key,options)
export const getPatentImage=(key:string)=>storage.getPatentImage(key,options)
export const removePatentImage=(key:string)=>storage.removePatentImage(key,options)

export type DrawingState='present'|'missing'|'corrupt'
export async function inspectDrawingObject(key:string):Promise<DrawingState> {
  if(process.env.OBJECT_STORAGE_TYPE!=='minio') return await patentImageExists(key)?'present':'missing'
  const res=await storage.repairMinioRequest(key,'HEAD')
  if(res.ok) return 'present'
  const code=res.headers.get('x-minio-error-code')
  if(res.status===404 && (!code || code==='NoSuchKey' || code==='NotFound')) return 'missing'
  if(res.status===500 && code==='InternalError' &&
    /\bcause\(file is corrupted\)/i.test(res.headers.get('x-minio-error-desc')??'')) return 'corrupt'
  throw new Error(`对象存储检查失败 HTTP ${res.status} ${code??''}`.trim())
}

// Only read back a new upload. Verification needs the bytes, not another statObject.
export async function readUploadedDrawing(key:string):Promise<Buffer> {
  if(process.env.OBJECT_STORAGE_TYPE!=='minio') return (await getPatentImage(key)).content
  const res=await storage.repairMinioRequest(key,'GET')
  if(!res.ok) {
    await res.body?.cancel()
    throw new Error(`对象存储回读失败 HTTP ${res.status}`)
  }
  try {return Buffer.from(await res.arrayBuffer())}
  catch(error) {
    if(error instanceof Error && ['AbortError','TimeoutError'].includes(error.name)) throw new Error('对象存储回读超时')
    throw new Error('对象存储回读连接失败')
  }
}

export async function deleteCorruptDrawing(key:string) {
  // Send DELETE once only. A later attempt must inspect the key again.
  const res=await storage.repairMinioRequest(key,'DELETE')
  await res.body?.cancel()
  if(!res.ok) throw new Error(`损坏附图删除失败 HTTP ${res.status}，请核对 MinIO 对象`)
}
export const putPatentImage=(key:string,content:Buffer,contentType:string)=>storage.putPatentImage(key,content,contentType,options)
