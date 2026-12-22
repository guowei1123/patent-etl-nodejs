import {beforeEach,expect,it,vi} from 'vitest'
import {pendingDrawing,replaceCorruptDrawing} from './corrupt-drawing'

const journal=vi.hoisted(()=>new Map<string,string>())
vi.mock('node:fs/promises',()=>({
  mkdir:vi.fn(),
  open:async(file:string)=>({
    writeFile:async(data:string)=>journal.set(file,data),sync:vi.fn(),close:vi.fn(),
  }),
  readFile:async(file:string)=>{
    if(!journal.has(file)) throw Object.assign(new Error('missing'),{code:'ENOENT'})
    return journal.get(file)
  },
  unlink:async(file:string)=>journal.delete(file),
}))
const plan={key:'patents/batch/1234567/FT_1.JPG',asset:'id',pdfHash:'pdf',imageHash:'image'}
beforeEach(()=>journal.clear())

it('仅二次确认损坏后删除，先写入恢复记录，再原路径上传校验',async()=>{
  const events:string[]=[]
  await replaceCorruptDrawing(plan,{
    inspect:async()=>{events.push('inspect');return 'corrupt'},
    remove:async key=>{expect(await pendingDrawing(key)).toEqual(plan);events.push('delete')},
    uploadAndVerify:async()=>{events.push('put+verify')},
  })
  expect(events).toEqual(['inspect','delete','put+verify'])
  expect(journal.size).toBe(0)
})

it('删除成功而上传失败时保留恢复记录，拒绝不同内容，原任务可直接补传',async()=>{
  const remove=vi.fn()
  const uploadAndVerify=vi.fn().mockRejectedValueOnce(new Error('MinIO 图片上传超时')).mockResolvedValue(undefined)
  await expect(replaceCorruptDrawing(plan,{inspect:async()=>'corrupt',remove,uploadAndVerify})).rejects.toThrow('超时')
  expect(await pendingDrawing(plan.key)).toEqual(plan)
  const resume={inspect:async()=>'missing' as const,remove,uploadAndVerify}
  await expect(replaceCorruptDrawing({...plan,imageHash:'different'},resume)).rejects.toThrow('哈希不一致')
  await replaceCorruptDrawing(plan,resume)
  expect(remove).toHaveBeenCalledTimes(1)
  expect(uploadAndVerify).toHaveBeenCalledTimes(2)
  expect(journal.size).toBe(0)
})

it('普通缺失、检查异常和删除失败都不上传，正常文件不执行删除',async()=>{
  const remove=vi.fn().mockRejectedValue(new Error('删除失败'))
  const uploadAndVerify=vi.fn()
  await expect(replaceCorruptDrawing(plan,{inspect:async()=>'missing',remove,uploadAndVerify})).rejects.toMatchObject({code:'STORAGE_MISSING'})
  await expect(replaceCorruptDrawing(plan,{inspect:async()=>{throw new Error('HTTP 500')},remove,uploadAndVerify})).rejects.toThrow('HTTP 500')
  await expect(replaceCorruptDrawing(plan,{inspect:async()=>'corrupt',remove,uploadAndVerify})).rejects.toThrow('删除失败')
  expect(uploadAndVerify).not.toHaveBeenCalled()
  await replaceCorruptDrawing(plan,{inspect:async()=>'present',remove,uploadAndVerify})
  expect(remove).toHaveBeenCalledTimes(1)
  expect(uploadAndVerify).toHaveBeenCalledTimes(1)
})
