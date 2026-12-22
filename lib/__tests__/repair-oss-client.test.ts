import { beforeEach, expect, it, vi } from 'vitest'
const storage=vi.hoisted(()=>({repairMinioRequest:vi.fn(),isOssConfigured:vi.fn(),patentImageExists:vi.fn(),getPatentImage:vi.fn(),putPatentImage:vi.fn(),removePatentImage:vi.fn()}))
vi.mock('../oss-client.ts',()=>storage)
import * as repair from '../repair-oss-client'
beforeEach(()=>vi.clearAllMocks())
it('只有 MinIO 明确报告文件损坏才标记损坏，普通 500 和 503 不删除',async()=>{
  vi.stubEnv('OBJECT_STORAGE_TYPE','minio')
  const key='patents/batch/1234567/FT_1.JPG'
  try {
    storage.repairMinioRequest
      .mockResolvedValueOnce(new Response(null,{status:500,headers:{'x-minio-error-code':'InternalError','x-minio-error-desc':'We encountered an internal error: cause(file is corrupted)'}}))
      .mockResolvedValueOnce(new Response(null,{status:500}))
      .mockResolvedValueOnce(new Response(null,{status:503}))
      .mockResolvedValueOnce(new Response(null,{status:404,headers:{'x-minio-error-code':'NoSuchKey'}}))
      .mockResolvedValueOnce(new Response(null,{status:200}))
    await expect(repair.inspectDrawingObject(key)).resolves.toBe('corrupt')
    await expect(repair.inspectDrawingObject(key)).rejects.toThrow('HTTP 500')
    await expect(repair.inspectDrawingObject(key)).rejects.toThrow('HTTP 503')
    await expect(repair.inspectDrawingObject(key)).resolves.toBe('missing')
    await expect(repair.inspectDrawingObject(key)).resolves.toBe('present')
    expect(storage.repairMinioRequest.mock.calls.every(([requestKey,method])=>requestKey===key && method==='HEAD')).toBe(true)
  } finally {vi.unstubAllEnvs()}
})
it('回读新图只用一次 GET，回读及删除的服务异常保留状态码',async()=>{
  vi.stubEnv('OBJECT_STORAGE_TYPE','minio')
  const key='patents/batch/1234567/FT_1.JPG'
  try {
    storage.repairMinioRequest.mockResolvedValueOnce(new Response('new'))
      .mockResolvedValueOnce(new Response(null,{status:503}))
      .mockResolvedValueOnce(new Response(null,{status:500}))
    await expect(repair.readUploadedDrawing(key)).resolves.toEqual(Buffer.from('new'))
    await expect(repair.readUploadedDrawing(key)).rejects.toThrow('HTTP 503')
    await expect(repair.deleteCorruptDrawing(key)).rejects.toThrow('HTTP 500')
    expect(storage.repairMinioRequest.mock.calls).toEqual([[key,'GET'],[key,'GET'],[key,'DELETE']])
  } finally {vi.unstubAllEnvs()}
})
it('修复的检查、读取、写入和删除均使用数据库原路径',async()=>{
  const key='patents/batch/1234567/FT_1.JPG',content=Buffer.from('new image')
  await repair.patentImageExists(key)
  await repair.getPatentImage(key)
  await repair.putPatentImage(key,content,'image/jpeg')
  await repair.removePatentImage(key)
  expect(storage.patentImageExists).toHaveBeenCalledWith(key,{originalPath:true})
  expect(storage.getPatentImage).toHaveBeenCalledWith(key,{originalPath:true})
  expect(storage.putPatentImage).toHaveBeenCalledWith(key,content,'image/jpeg',{originalPath:true})
  expect(storage.removePatentImage).toHaveBeenCalledWith(key,{originalPath:true})
})
