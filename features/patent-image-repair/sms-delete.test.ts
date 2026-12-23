import { beforeEach, describe, expect, it, vi } from 'vitest'
const s=vi.hoisted(()=>({files:new Map<string,string>(),calls:[] as string[],deleted:false,failCommit:false,failObject:false,abstract:false,foreign:false,batch:'batch'}))
vi.mock('node:fs/promises',()=>({
  mkdir:vi.fn(async()=>{}),
  appendFile:vi.fn(async(p:string,data:string)=>{s.files.set(p,(s.files.get(p)??'')+data)}),
  readFile:vi.fn(async(p:string)=>{if(!s.files.has(p)) throw Object.assign(new Error('missing'),{code:'ENOENT'});return s.files.get(p)!}),
  writeFile:vi.fn(async(p:string,data:string)=>{s.files.set(p,data)}),
}))
vi.mock('@/lib/pg-db',()=>({
  getSmsCleanupPatent:vi.fn(async(_number:string,batch:string)=>{if(s.batch!==batch) throw new Error('批次不匹配');return 'patent'}),
  acquireSmsUpdateClient:vi.fn(async()=>({release:vi.fn(),query:vi.fn(async(sql:string,args:unknown[])=>{
    s.calls.push(sql)
    if(sql.startsWith('SELECT description')) return {rowCount:1,rows:[{description:{body:'前[[PATENT_IMAGE:SMS_1.JPG]]中[[PATENT_IMAGE:SMS_2.JPG]]后[[PATENT_IMAGE:FT_1.JPG]]'}}]}
    if(sql.startsWith('SELECT id,file_name')) {
      const names=args[1] as string[]
      return {rows:s.deleted?[]:names.map((name,i)=>({id:'id'+i,file_name:name,oss_key:`patents/${s.foreign?'other':'batch'}/1234567/${name}`,is_abstract:s.abstract}))}
    }
    if(sql.startsWith('UPDATE')) expect(JSON.parse(args[1] as string)).toEqual({body:'前中[[PATENT_IMAGE:SMS_2.JPG]]后[[PATENT_IMAGE:FT_1.JPG]]'})
    if(sql==='COMMIT') {if(s.failCommit) throw new Error('commit failed');s.deleted=true}
    return {rowCount:1,rows:[]}
  })})),
}))
vi.mock('@/lib/repair-oss-client',()=>({inspectDrawingObject:vi.fn(async()=>'present'),removePatentImage:vi.fn(async(key:string)=>{s.calls.push('remove:'+key);if(s.failObject) throw new Error('503 object delete failed')})}))
import { deleteDuplicateSms, removeSmsMarkers } from './sms-delete'
import { inspectDrawingObject, removePatentImage } from '@/lib/repair-oss-client'
import { getSmsCleanupPatent } from '@/lib/pg-db'

describe('重名正文图直接删除',()=>{
  beforeEach(()=>{s.files.clear();s.calls=[];s.deleted=false;s.failCommit=false;s.failObject=false;s.abstract=false;s.foreign=false;s.batch='batch';vi.clearAllMocks()})
  const run=()=>deleteDuplicateSms('CN1234567B','batch',['sms_1.jpg','FT_1.JPG'])
  it('只删除名单内 SMS 关联和占位，在提交后删除对象，重复运行无操作',async()=>{
    await expect(run()).resolves.toEqual({removed:1,objects:1})
    expect(s.calls.indexOf('COMMIT')).toBeLessThan(s.calls.indexOf('remove:patents/batch/1234567/SMS_1.JPG'))
    expect(removePatentImage).toHaveBeenCalledTimes(1)
    await run()
    expect(removePatentImage).toHaveBeenCalledTimes(1)
    expect(getSmsCleanupPatent).toHaveBeenCalledTimes(1)
  })
  it('对象删除失败时保留待删除路径，数据库关联消失后仍能重试',async()=>{
    s.failObject=true
    await expect(run()).rejects.toThrow('503')
    expect(s.deleted).toBe(true)
    expect([...s.files.keys()].some(key=>key.endsWith('completed'))).toBe(false)
    s.failObject=false
    await expect(run()).resolves.toEqual({removed:0,objects:1})
    expect(removePatentImage).toHaveBeenCalledTimes(2)
  })
  it('删除返回 500 后只记录明确损坏的对象，恢复时不再检查或删除',async()=>{
    const key='patents/batch/1234567/SMS_1.JPG'
    vi.mocked(removePatentImage).mockRejectedValueOnce(new Error('Retryable HTTP status: 500'))
    vi.mocked(inspectDrawingObject).mockResolvedValueOnce('corrupt')
    await expect(run()).resolves.toEqual({removed:1,objects:0,corruptKeys:[key]})
    const record=[...s.files.entries()].find(([name])=>name.endsWith('corrupt.jsonl'))!
    expect(JSON.parse(record[1])).toMatchObject({number:'CN1234567B',batch:'batch',key})
    await expect(run()).resolves.toMatchObject({alreadyCleaned:true,corruptKeys:[key]})
    // Simulate interruption between journaling the damaged object and completion.
    s.files.delete([...s.files.keys()].find(name=>name.endsWith('completed'))!)
    await expect(run()).resolves.toMatchObject({removed:0,objects:0,corruptKeys:[key]})
    expect(removePatentImage).toHaveBeenCalledTimes(1)
    expect(inspectDrawingObject).toHaveBeenCalledTimes(1)
  })
  it('普通 500 保留待清理状态，历史待处理对象确认损坏后不再重复删除',async()=>{
    vi.mocked(removePatentImage).mockRejectedValueOnce(new Error('HTTP 500'))
    await expect(run()).rejects.toThrow('HTTP 500')
    expect([...s.files.keys()].some(k=>k.endsWith('corrupt.jsonl')||k.endsWith('completed'))).toBe(false)
    vi.mocked(inspectDrawingObject).mockResolvedValueOnce('corrupt')
    await expect(run()).resolves.toMatchObject({objects:0,corruptKeys:['patents/batch/1234567/SMS_1.JPG']})
    expect(removePatentImage).toHaveBeenCalledTimes(1)
  })
  it('同件首张损坏后仍删除其余正常的重名对象，损坏图不计入删除数量',async()=>{
    const first='patents/batch/1234567/SMS_1.JPG'
    const next='patents/batch/1234567/SMS_3.JPG'
    vi.mocked(removePatentImage).mockRejectedValueOnce(new Error('Retryable HTTP status: 500'))
    vi.mocked(inspectDrawingObject).mockResolvedValueOnce('corrupt')
    const result=await deleteDuplicateSms('CN1234567B','batch',['SMS_1.JPG','SMS_3.JPG','FT_1.JPG'])
    expect(result).toEqual({removed:2,objects:1,corruptKeys:[first]})
    expect(vi.mocked(removePatentImage).mock.calls).toEqual([[first],[next]])
    expect(vi.mocked(inspectDrawingObject).mock.calls).toEqual([[first]])
  })
  it('提交失败时不删除对象，也不写完成记录',async()=>{
    s.failCommit=true
    await expect(run()).rejects.toThrow('commit failed')
    expect(s.calls.at(-1)).toBe('ROLLBACK')
    expect(removePatentImage).not.toHaveBeenCalled()
    expect([...s.files.keys()].some(key=>key.endsWith('completed'))).toBe(false)
  })
  it.each(['abstract','foreign','batch'] as const)('拒绝摘要图、跨专利路径或跨批次：%s',async kind=>{
    if(kind==='batch') s.batch='other';else s[kind]=true
    await expect(run()).rejects.toThrow(kind==='batch'?'批次不匹配':'未删除')
    expect(removePatentImage).not.toHaveBeenCalled()
    expect(s.calls.some(sql=>sql.startsWith('DELETE'))).toBe(false)
  })
  it('只有附图候选时不访问正文数据库或存储',async()=>{
    await expect(deleteDuplicateSms('CN1234567B','batch',['FT_1.JPG'])).resolves.toEqual({removed:0,objects:0})
    expect(getSmsCleanupPatent).not.toHaveBeenCalled()
    expect(removePatentImage).not.toHaveBeenCalled()
  })
  it('递归保留其他正文内容、重复引用、非目标图片和数据类型',()=>{
    expect(removeSmsMarkers({body:['[[PATENT_IMAGE:sms_1.jpg]]甲[[PATENT_IMAGE:SMS_1.JPG]]','[[PATENT_IMAGE:SMS_2.JPG]]'],n:1,empty:null},new Set(['SMS_1.JPG']))).toEqual({body:['甲','[[PATENT_IMAGE:SMS_2.JPG]]'],n:1,empty:null})
  })
})
