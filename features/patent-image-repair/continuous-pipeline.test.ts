import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable, Writable } from 'node:stream'
import path from 'node:path'

const state=vi.hoisted(()=>({events:[] as string[],workerStarts:[] as string[],workerEnds:0,badReply:false,cached:[] as string[],limits:0,files:new Map<string,string>(),snapshot:'',skipApplied:false,failFinalize:false,unavailable:false,missing:false,updateDelay:0,smsPresent:false,items:['CN1234567B','CN1234568B'].map(publication_number=>({publication_number,batch:'batch',image_names:['FT_1.JPG'],repair_status:''}))}))
const controls=vi.hoisted(()=>({onDownload:undefined as undefined|(()=>void)}))
vi.mock('node:fs',()=>({
  readFileSync:()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'})},
  createReadStream:(file:string)=>Readable.from([file.endsWith('workbook-candidates.jsonl')?state.snapshot:state.files.get(file)??'']),
  createWriteStream:()=>{state.snapshot='';return new Writable({write(chunk,_encoding,callback){state.snapshot+=String(chunk);callback()}})},
}))
vi.mock('node:fs/promises',()=>({
  mkdir:vi.fn(async()=>{}),
  readFile:vi.fn(async(p:string)=>{const value=state.files.get(p);if(value===undefined) throw Object.assign(new Error('missing'),{code:'ENOENT'});return value}),
  appendFile:vi.fn(async(p:string,value:string)=>{state.files.set(p,(state.files.get(p)||'')+value)}),
  stat:vi.fn(async(p:string)=>{if(String(p).includes('sms-updates') && !state.files.has(p)) throw Object.assign(new Error('missing'),{code:'ENOENT'});return {mtimeMs:1,isFile:()=>state.cached.includes(path.basename(p))}}),realpath:vi.fn(),readdir:vi.fn(async(dir:string)=>dir.endsWith('sms-updates')?['CN1234567B']:state.cached),open:vi.fn(),unlink:vi.fn(),rename:vi.fn(),
}))
vi.mock('node:child_process',()=>({spawn:vi.fn((_command:string,args:string[])=>{
  const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill:vi.fn()})
  let data=''
  if(args.includes('--list-candidates')) {
    setTimeout(()=>{child.stdout.end(state.items.map(item=>JSON.stringify(item)).join('\n')+'\n');child.stderr.end();child.emit('close',0)},0)
    return child
  }
  if(args.includes('--worker')) {
    const network=args.includes('--pdf-only')
    state.workerStarts.push(network?'download':'extract')
    expect(args).toContain('--fast-drawing')
    expect(args.includes('--local-only')).toBe(!network)
    child.stdin.on('data',chunk=>{
      const item=JSON.parse(String(chunk))
      const n=item.publication_number
      const reply=(result:Record<string,unknown>)=>{
        child.stdout.write(JSON.stringify({request_id:state.badReply?-1:item.request_id,result:{...item,...result}})+'\n')
      }
      state.events.push((network?'download:':'extract:')+n)
      if(network) controls.onDownload?.()
      if(network && state.limits>0) {
        state.limits--
        reply({status:'rate_limited',error_code:'rate_limited',retry_after_seconds:350})
        return
      }
      setTimeout(()=>reply({status:network?'pdf_ready':'ready',repair_revision:4,pdf:n+'.pdf',manifest:network?undefined:n+'.json'}),n==='CN1234567B'?40:5)
    })
    child.stdin.on('finish',()=>{
      state.workerEnds++
      child.stdout.end();child.stderr.end();child.emit('close',0)
    })
    return child
  }
  child.stdin.on('data',chunk=>{data+=String(chunk)})
  child.stdin.on('finish',()=>{
    if(args.some(arg=>arg.endsWith('sms-preview.py'))) {
      const n=args[args.indexOf('--publication')+1]
      state.events.push(`sms:${n}`)
      state.files.set(path.resolve(`data/patent-image-repair/sms-updates/${n}/completed`),'done')
      child.stdout.end(JSON.stringify({status:'sms_ready',publication_number:n})+'\n');child.stderr.end();child.emit('close',0)
    } else if(args.some(arg=>arg.endsWith('repair-batch-finalize.ts'))) {
      state.events.push('excel')
      const output=state.failFinalize?{status:'failed',error:'Excel 已打开'}:{status:'finalized',marked:2,deleted:2,retained:[]}
      child.stdout.end(JSON.stringify(output)+'\n');child.stderr.end();child.emit('close',state.failFinalize?1:0)
    } else {
      const n=args[args.indexOf('--publication')+1]
      if(args.some(arg=>arg.endsWith('repair-apply.ts'))) {
        expect(args).toContain('--checked-old-keys-stdin')
        expect(JSON.parse(data)).toMatchObject({
          keys:['original'],ready:{publication_number:n,status:'ready',repair_revision:4,candidate_image_names:expect.any(Array)},
        })
      }
      state.events.push(`update:${n}`)
      const finish=()=>{state.events.push(`update-end:${n}`);child.stdout.end(JSON.stringify(state.skipApplied?{status:'skipped_applied',count:1}:{status:'applied',number:n,pages:3})+'\n');child.stderr.end();child.emit('close',0)}
      if(state.updateDelay) setTimeout(finish,state.updateDelay);else finish()
    }
  })
  return child
})}))
vi.mock('@/lib/pg-db',()=>({
  getSmsReviewSource:vi.fn(async()=>({originalNames:state.smsPresent?['SMS_1.JPG']:[]})),
  getSmsOriginals:vi.fn(async()=>({batch:'batch',images:state.smsPresent?[{oss_key:'sms-original',asset_key:'sms-original',is_abstract:false}]:[]})),
  getCompletedDrawingRepairs:vi.fn(async()=>new Set<string>()),
  getPatentDrawingKeys:vi.fn(async()=>['original']),
}))
vi.mock('@/lib/repair-oss-client',()=>{
  const patentImageExists=vi.fn(async(key:string)=>{if(!key) throw new Error('缺少对象路径');if(state.unavailable) throw new Error('Retryable HTTP status: 503');return !state.missing})
  const inspectDrawingObject=vi.fn(async(key:string)=>await patentImageExists(key)?'present':'missing')
  return {patentImageExists,inspectDrawingObject}
})
vi.mock('@/features/historical-import/pdf/historical-pdf',()=>({readVerifiedImage:vi.fn(),validateManifest:vi.fn()}))
vi.mock('./sms-delete',()=>({smsNamePattern:/^SMS_[1-9]\d*\.JPG$/i,deleteDuplicateSms:vi.fn(async(number:string,_batch:string,names:string[])=>{if(names.some(name=>/^SMS_/i.test(name))) state.events.push(`deleteSMS:${number}`);return {removed:1,objects:1}})}))
vi.mock('./cleanup',()=>({cleanupCompletedArtifacts:vi.fn(async()=>[])}))
import { getCompletedDrawingRepairs, getPatentDrawingKeys } from '@/lib/pg-db'
import { deleteDuplicateSms } from './sms-delete'
import { inspectDrawingObject, patentImageExists } from '@/lib/repair-oss-client'
import { drawingFailureDetail, startContinuousPipeline, stopTask } from './service'

describe('持续下载流水线',()=>{
  it('仅下载通过校验的 PDF，保留正文图和附图，结束后同步下载标记',async()=>{
    const original=state.items
    state.files.clear();state.events=[]
    state.items=[{...original[0],image_names:['SMS_1.JPG','FT_1.JPG']},{...original[1],image_names:['SMS_1.JPG']}]
    try {
      const task=startContinuousPipeline({pipelineScope:'pdf-only',concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(state.events).toEqual(['download:CN1234567B','excel'])
      const outbox=state.files.get(path.resolve('data/patent-image-repair/excel-sync.jsonl'))!
      expect(JSON.parse(outbox.split('\n')[0]).action).toMatchObject({kind:'pdf-note',number:'CN1234567B',batch:'batch',note:'PDF已下载'})
      expect(outbox).not.toContain('"kind":"mark"')
      expect(task.stats?.drawing.replaced).toBe(0)
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('下载期间停止时仍同步已校验的 PDF，不再提取和替换',async()=>{
    const original=state.items
    state.files.clear();state.events=[];state.items=[original[0]]
    controls.onDownload=stopTask
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('stopped'))
      expect(state.events.slice()).toEqual(['download:CN1234567B','excel'])
      expect(state.files.get(path.resolve('data/patent-image-repair/excel-sync.jsonl'))).toContain('PDF已下载')
      expect(task.excelPending).toBe(0)
    } finally {controls.onDownload=undefined;state.items=original;state.files.clear();state.events=[]}
  })
  it('本地修复按 Excel 下载标记优先，补记旧缓存，忽略已移走的文件',async()=>{
    const original=state.items
    state.files.clear();state.events=[]
    const marked={...original[1],pdf_downloaded:true}
    state.items=[original[0],marked,{...marked,publication_number:'CN1234569B'}]
    state.cached=['CN1234567B.pdf','CN1234568B.pdf']
    try {
      const task=startContinuousPipeline({pipelineScope:'local-only',concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(state.events.filter(e=>e.startsWith('extract:'))).toEqual(['extract:CN1234568B','extract:CN1234567B'])
      expect(state.events.some(e=>e.startsWith('download:'))).toBe(false)
      const outbox=state.files.get(path.resolve('data/patent-image-repair/excel-sync.jsonl'))!
      expect(outbox.match(/PDF已下载/g)).toHaveLength(1)
      expect(task.completed).toBe(2)
    } finally {state.items=original;state.cached=[];state.files.clear();state.events=[]}
  })
  it('自动模式可并行下载已移走的 PDF，先处理本地库存',async()=>{
    const original=state.items
    state.files.clear();state.events=[]
    const moved={...original[1],pdf_downloaded:true}
    state.items=[moved,original[0]]
    state.cached=['CN1234567B.pdf']
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(state.events).toContain('download:CN1234568B')
      expect(state.events.indexOf('extract:CN1234568B')).toBeGreaterThan(state.events.indexOf('update-end:CN1234567B'))
      expect(task.completed).toBe(2)
    } finally {state.items=original;state.cached=[];state.files.clear();state.events=[]}
  })
  it('重新检查旧前缀导致的缺图记录，不受旧 Excel 备注阻止',async()=>{
    state.files.clear();state.events=[];const original=state.items
    state.items=[Object.assign({},original[0],{storage_note:'对象存储中附图不存在'})]
    state.files.set(path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl'),JSON.stringify({...original[0],status:'storage_missing',missing_keys:['original']})+'\n')
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.completed).toBe(1)
      expect(state.events).toContain('update:CN1234567B')
      expect(task.logs.join('\n')).toContain('按原路径重新检查')
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('Excel已有存储缺失备注时即使勾选重试也不重复检查或下载',async()=>{
    state.files.clear();state.events=[];const original=state.items
    state.items=[Object.assign({},original[0],{storage_note:'对象存储中附图不存在'})]
    vi.mocked(patentImageExists).mockClear()
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:true})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.completed).toBe(0)
      expect(vi.mocked(patentImageExists)).not.toHaveBeenCalled()
      expect(state.events).toEqual([])
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('旧附图缺失时同步备注，默认不重复处理，仅显式重试未带备注的记录',async()=>{
    state.files.clear();state.events=[];state.missing=true
    const original=state.items
    state.items=[original[0]]
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.failed).toBe(0)
      expect(task.stats?.drawing.missing).toBe(1)
      expect(state.events.some(event=>event.startsWith('download:')||event.startsWith('sms:'))).toBe(false)
      expect(state.events.some(event=>event.startsWith('update:'))).toBe(false)
      expect(state.events).toContain('excel')
      const outbox=state.files.get(path.resolve('data/patent-image-repair/excel-sync.jsonl'))!
      expect(outbox).toContain('storage-note')
      const history=state.files.get(path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl'))!
      expect(history).toContain('storage_missing')
      state.missing=false;state.events=[]
      const resumed=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(resumed.status).toBe('completed'))
      expect(resumed.completed).toBe(0)
      expect(state.events).not.toContain('download:CN1234567B')
      const retried=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:true})
      await vi.waitFor(()=>expect(retried.status).toBe('completed'))
      expect(retried.completed).toBe(1)
      expect(state.events).toContain('download:CN1234567B')
    } finally {state.items=original;state.missing=false;state.files.clear();state.events=[]}
  })
  it('混合候选删除名单中的正文图，不检查正文对象，只修复附图',async()=>{
    state.files.clear();state.events=[];state.smsPresent=true
    const original=state.items
    state.items=[{...original[0],image_names:['SMS_1.JPG','FT_1.JPG']}]
    vi.mocked(patentImageExists).mockClear()
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.completed).toBe(1)
      expect(task.stats?.sms).toMatchObject({cleaned:1,objects:1,failed:0})
      expect(task.stats?.drawing).toMatchObject({replaced:1,images:3,failed:0})
      expect(state.events[0]).toBe('deleteSMS:CN1234567B')
      expect(state.events).toContain('download:CN1234567B')
      expect(state.events).toContain('update:CN1234567B')
      expect(state.events.some(event=>event.startsWith('sms:'))).toBe(false)
      expect(vi.mocked(patentImageExists).mock.calls.every(([key])=>key==='original')).toBe(true)
    } finally {state.items=original;state.smsPresent=false;state.files.clear();state.events=[]}
  })
  it('仅正文候选即使存储缺图也只删除，不下载 PDF、不更新附图',async()=>{
    state.files.clear();state.events=[];state.missing=true
    const original=state.items
    state.items=[{...original[0],image_names:['SMS_1.JPG']}]
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(state.events).toEqual(['deleteSMS:CN1234567B','excel'])
      expect(task.stats?.drawing.replaced).toBe(0)
      expect(task.stats?.sms.cleaned).toBe(1)
      expect(state.files.get(path.resolve('data/patent-image-repair/excel-sync.jsonl'))).not.toContain('"kind":"mark"')
      expect(task.completed).toBe(1)
    } finally {state.items=original;state.missing=false;state.files.clear();state.events=[]}
  })
  it('附图存在时只执行一轮存在性检查并把结果传给更新程序',async()=>{
    state.files.clear();state.events=[];vi.mocked(patentImageExists).mockClear()
    const original=state.items
    state.items=[original[0]]
    vi.mocked(patentImageExists).mockImplementation(async()=>{
      expect(state.events.some(event=>event.startsWith('download:'))).toBe(false)
      return true
    })
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(patentImageExists).toHaveBeenCalledTimes(1)
      expect(state.events).toContain('update:CN1234567B')
    } finally {
      state.items=original;state.files.clear();state.events=[]
      vi.mocked(patentImageExists).mockImplementation(async()=>{if(state.unavailable) throw new Error('Retryable HTTP status: 503');return !state.missing})
    }
  })
  it.each(['Excel','旧正文完成文件','旧日志','当前日志','修复库'])('%s 标记完成的混合候选即使重试也整件跳过',async source=>{
    state.files.clear();state.events=[];vi.clearAllMocks()
    const original=state.items
    const item={...original[0],image_names:['SMS_1.JPG','FT_1.JPG'],repair_status:source==='Excel'?'说明书附图已更新':''}
    state.items=[item]
    if(source==='旧正文完成文件') state.files.set(path.resolve('data/patent-image-repair/sms-updates/CN1234567B/completed'),'done')
    if(source==='旧日志' || source==='当前日志') {
      const suffix=source==='旧日志'?'':'-sms-delete-v1'
      state.files.set(path.resolve(`data/patent-image-repair/pipeline-report${suffix}.jsonl`),JSON.stringify({...item,status:'completed'})+'\n')
    }
    if(source==='修复库') vi.mocked(getCompletedDrawingRepairs).mockResolvedValueOnce(new Set(['batch\0CN1234567B']))
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:true,recheckMissing:true})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.stats?.skippedCompleted).toBe(1)
      expect(task.completed+task.failed).toBe(0)
      expect(deleteDuplicateSms).not.toHaveBeenCalled()
      expect(getPatentDrawingKeys).not.toHaveBeenCalled()
      expect(patentImageExists).not.toHaveBeenCalled()
      if(source!=='修复库') expect(getCompletedDrawingRepairs).not.toHaveBeenCalled()
      expect(state.events).toEqual([])
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('正文删除失败时记录可重试状态，不开始下载或附图更新',async()=>{
    state.files.clear();state.events=[]
    const original=state.items
    state.items=[{...original[0],image_names:['SMS_1.JPG','FT_1.JPG']}]
    vi.mocked(deleteDuplicateSms).mockRejectedValueOnce(new Error('模拟删除失败'))
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('failed'))
      expect(state.events).toEqual([])
      expect(task.stats?.sms.failed).toBe(1)
      expect(task.stats?.drawing.failed).toBe(0)
      expect(state.files.get(path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl'))).toContain('transient_failure')
      const retried=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(retried.status).toBe('completed'))
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('混合候选清理成功但缺图时保留独立状态，补图后只替换附图',async()=>{
    state.files.clear();state.events=[];state.missing=true
    const original=state.items
    const item={...original[0],image_names:['SMS_1.JPG','FT_1.JPG']}
    const input={concurrency:1,delay:0,proxy:'',retry:false}
    const report=path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl')
    state.items=[item]
    try {
      const first=startContinuousPipeline(input)
      await vi.waitFor(()=>expect(first.status).toBe('completed'))
      expect(first.stats?.sms.cleaned).toBe(1)
      expect(first.stats?.drawing).toMatchObject({replaced:0,missing:1,failed:0})
      expect(state.files.get(report)!.trim().split('\n').map(line=>JSON.parse(line))).toMatchObject([
        {sms_status:'completed',drawing_status:'pending'},
        {sms_status:'completed',drawing_status:'storage_missing',status:'storage_missing'},
      ])
      state.items=[Object.assign({},item,{storage_note:'对象存储中附图不存在'})]
      state.missing=false;state.events=[]
      const resumed=startContinuousPipeline(input)
      await vi.waitFor(()=>expect(resumed.status).toBe('completed'))
      expect(state.events).toEqual([])
      const repaired=startContinuousPipeline({...input,recheckMissing:true})
      await vi.waitFor(()=>expect(repaired.status).toBe('completed'))
      expect(repaired.stats?.sms.cleaned).toBe(0)
      expect(repaired.stats?.drawing.replaced).toBe(1)
      expect(state.events).not.toContain('deleteSMS:CN1234567B')
      state.events=[]
      const last=startContinuousPipeline({...input,recheckMissing:true})
      await vi.waitFor(()=>expect(last.status).toBe('completed'))
      expect(state.events).toEqual([])
    } finally {state.items=original;state.missing=false;state.files.clear();state.events=[]}
  })
  it('更新时发现数据库已处理，不算作本次替换',async()=>{
    state.files.clear();state.events=[];state.skipApplied=true
    const original=state.items
    state.items=[original[0]]
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.completed).toBe(0)
      expect(task.stats?.skippedCompleted).toBe(1)
      expect(task.stats?.drawing).toMatchObject({replaced:0,alreadyUpdated:1,images:0})
      expect(state.events).not.toContain('deleteSMS:CN1234567B')
    } finally {state.items=original;state.skipApplied=false;state.files.clear();state.events=[]}
  })
  it('离线库没有该专利时单独跳过，补录后可恢复',async()=>{
    state.files.clear();state.events=[]
    const original=state.items
    state.items=[{...original[0],image_names:['SMS_1.JPG','FT_1.JPG']}]
    const input={concurrency:1,delay:0,proxy:'',retry:false}
    vi.mocked(deleteDuplicateSms).mockRejectedValueOnce(Object.assign(new Error('修复库未找到该专利'),{code:'REPAIR_PATENT_MISSING'}))
    try {
      const task=startContinuousPipeline(input)
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.stats).toMatchObject({databaseMissing:1,sms:{cleaned:0,failed:0},drawing:{replaced:0,failed:0}})
      const resumed=startContinuousPipeline(input)
      await vi.waitFor(()=>expect(resumed.status).toBe('completed'))
      expect(state.events).toEqual([])
      const retried=startContinuousPipeline({...input,recheckMissing:true})
      await vi.waitFor(()=>expect(retried.status).toBe('completed'))
      expect(retried.stats?.drawing.replaced).toBe(1)
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('区分完整成功、仅清理正文但附图曾失败、缺图跳过与修复库未匹配',async()=>{
    state.files.clear();state.events=[]
    const original=state.items
    const names=['SMS_1.JPG','FT_1.JPG']
    state.items=Array.from({length:5},(_,i)=>({...original[0],publication_number:`CN${1234567+i}B`,image_names:i===1?['SMS_1.JPG']:names}))
    const report=path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl')
    state.files.set(report,JSON.stringify({...state.items[2],status:'failed',drawing_status:'failed',sms_status:'pending'})+'\n')
    vi.mocked(patentImageExists).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    for(let i=0;i<4;i++) vi.mocked(deleteDuplicateSms).mockResolvedValueOnce({removed:1,objects:1})
    vi.mocked(deleteDuplicateSms).mockRejectedValueOnce(Object.assign(new Error('修复库未找到该专利'),{code:'REPAIR_PATENT_MISSING'}))
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.completed).toBe(2)
      expect(task.failed).toBe(0)
      expect(task.stats).toMatchObject({partial:1,databaseMissing:1,sms:{cleaned:4},drawing:{replaced:1,missing:1}})
      expect(task.message).toContain('成功 2 件，部分完成 1 件')
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('正文成功后附图检查临时失败，同次任务重试附图且不重复清理',async()=>{
    state.files.clear();state.events=[]
    const original=state.items
    state.items=[{...original[0],image_names:['SMS_1.JPG','FT_1.JPG']}]
    const input={concurrency:1,delay:0,proxy:'',retry:false}
    vi.mocked(patentImageExists).mockRejectedValueOnce(new Error('HTTP 503'))
    try {
      const task=startContinuousPipeline(input)
      await vi.waitFor(()=>expect(task.status).toBe('completed'),{timeout:3500})
      expect(task.stats).toMatchObject({sms:{cleaned:1,failed:0},drawing:{replaced:1,failed:0}})
      expect(task.storage?.retries).toBe(1)
      expect(state.events.filter(e=>e.startsWith('deleteSMS:'))).toHaveLength(1)
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('Excel 正文已清理标记不阻止未完成的附图替换',async()=>{
    state.files.clear();state.events=[]
    const original=state.items
    state.items=[Object.assign({},original[0],{image_names:['SMS_1.JPG','FT_1.JPG'],sms_cleanup_status:'重名正文图已清理'})]
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.stats).toMatchObject({sms:{cleaned:0,alreadyCleaned:1},drawing:{replaced:1}})
      expect(state.events).not.toContain('deleteSMS:CN1234567B')
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('允许超过四件专利同时进入图片更新',async()=>{
    state.files.clear();state.events=[];state.updateDelay=150
    const original=state.items
    state.items=Array.from({length:5},(_,index)=>({publication_number:`CN${1234600+index}B`,batch:'batch',image_names:['FT_1.JPG'],repair_status:''}))
    try {
      const task=startContinuousPipeline({concurrency:5,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      const starts=state.events.map((event,index)=>event.startsWith('update:')?index:-1).filter(index=>index>=0)
      const ends=state.events.map((event,index)=>event.startsWith('update-end:')?index:-1).filter(index=>index>=0)
      expect(starts).toHaveLength(5)
      expect(starts[4]).toBeLessThan(ends[0])
      expect(task.completed).toBe(5)
    } finally {state.items=original;state.updateDelay=0;state.files.clear();state.events=[]}
  })
  it('停止时等待两项已开始的更新结束，并不再启动新专利',async()=>{
    state.files.clear();state.events=[];state.updateDelay=200
    const original=state.items
    state.items=[...original,{publication_number:'CN1234569B',batch:'batch',image_names:['FT_1.JPG'],repair_status:''}]
    try {
      const task=startContinuousPipeline({concurrency:2,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(state.events.filter(event=>event.startsWith('update:'))).toHaveLength(2))
      const beforeStop=state.events.length
      stopTask()
      await vi.waitFor(()=>expect(task.status).toBe('stopped'))
      expect(task.completed).toBe(2)
      // A download may have been prefetched while the two updates were active.
      expect(state.events.slice(beforeStop).some(event=>/^(download|extract|update):/.test(event))).toBe(false)
      const started=state.events.slice(0,beforeStop).filter(e=>e.startsWith('update:'))
      expect(state.events.filter(e=>e.startsWith('update-end:')).sort()).toEqual(started.map(e=>e.replace('update:', 'update-end:')).sort())
      expect(task.excelPending).toBe(0)
    } finally {state.items=original;state.updateDelay=0;state.files.clear();state.events=[]}
  })
  it('两个不同专利可以同时更新并正确持久化完成记录',async()=>{
    state.files.clear();state.events=[];state.updateDelay=100
    try {
      const task=startContinuousPipeline({concurrency:2,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      const starts=state.events.map((event,index)=>event.startsWith('update:')?index:-1).filter(index=>index>=0)
      const ends=state.events.map((event,index)=>event.startsWith('update-end:')?index:-1).filter(index=>index>=0)
      expect(starts).toHaveLength(2)
      expect(starts[1]).toBeLessThan(ends[0])
      expect(task.completed).toBe(2)
      expect(task.excelPending).toBe(0)
      const history=state.files.get(path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl'))!
      expect(history.trim().split('\n').map(line=>JSON.parse(line).status)).toEqual(['completed','completed'])
    } finally {state.updateDelay=0;state.files.clear();state.events=[]}
  })
  it('历史正文 500 确认损坏后单独记入 Excel 并立即处理同件附图',async()=>{
    state.files.clear();state.events=[]
    const original=state.items
    state.items=[{...original[0],image_names:['SMS_1.JPG','FT_1.JPG']},original[1]]
    const report=path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl')
    state.files.set(report,JSON.stringify({...state.items[0],sms_status:'failed',drawing_status:'pending',status:'transient_failure',error:'Retryable HTTP status: 500'})+'\n')
    const corruptKeys=['patents/batch/1234567/SMS_1.JPG']
    vi.mocked(deleteDuplicateSms).mockResolvedValueOnce({removed:0,objects:0,corruptKeys})
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.completed).toBe(2)
      expect(task.failed).toBe(0)
      expect(task.stats?.sms).toMatchObject({cleaned:0,corrupt:1,corruptObjects:1,failed:0})
      expect(task.stats?.drawing.replaced).toBe(2)
      expect(state.events[0]).toBe('download:CN1234567B')
      expect(state.events).toContain('update:CN1234567B')
      expect(state.files.get(report)).toContain('"sms_status":"corrupt_skipped"')
      expect(state.files.get(report)).toContain(corruptKeys[0])
      expect(state.files.get(path.resolve('data/patent-image-repair/excel-sync.jsonl'))).toContain('重名正文图损坏已跳过')
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('仅损坏正文图单独统计，重启不重复清理，混合候选仅重试附图',async()=>{
    state.files.clear();state.events=[]
    const original=state.items
    state.items=[{...original[0],image_names:['SMS_1.JPG']}]
    vi.mocked(deleteDuplicateSms).mockClear().mockResolvedValueOnce({removed:0,objects:0,corruptKeys:['patents/batch/1234567/SMS_1.JPG']})
    const start=()=>startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:true})
    try {
      const first=start()
      await vi.waitFor(()=>expect(first.status).toBe('completed'))
      expect(first.stats?.sms).toMatchObject({skippedOnly:1,corrupt:1,failed:0})
      expect(first.completed+first.failed).toBe(0)
      expect(state.events).toEqual(['excel'])
      const again=start()
      await vi.waitFor(()=>expect(again.status).toBe('completed'))
      state.items=[{...original[0],image_names:['SMS_1.JPG','FT_1.JPG']}]
      const mixed=start()
      await vi.waitFor(()=>expect(mixed.status).toBe('completed'))
      expect(mixed.stats?.drawing.replaced).toBe(1)
      expect(deleteDuplicateSms).toHaveBeenCalledTimes(1)
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('连续三次遇到 503 后暂停，检测恢复后在原任务继续',async()=>{
    state.files.clear();state.events=[];state.unavailable=true
    const original=state.items
    state.items=[...original,{...original[0],publication_number:'CN1234569B'}]
    const clock=vi.spyOn(Date,'now')
    try {
      const task=startContinuousPipeline({concurrency:3,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.storage?.pauses).toBe(1))
      expect(task.status).toBe('running')
      expect(task.failed).toBe(0)
      expect(task.storage?.limit).toBe(1)
      expect(state.events).toEqual([])
      state.unavailable=false
      clock.mockReturnValue(task.storage!.resumeAt+3000)
      await vi.waitFor(()=>expect(task.status).toBe('completed'),{timeout:3500})
      expect(task.completed).toBe(3)
      expect(task.storage?.resumeAt).toBe(0)
    } finally {clock.mockRestore();state.unavailable=false;state.items=original;state.files.clear();state.events=[]}
  })
  it('历史 500 再次核实，明确损坏的原对象进入替换，不写缺图备注',async()=>{
    state.files.clear();state.events=[]
    const original=state.items
    state.items=[original[0]]
    const report=path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl')
    state.files.set(report,JSON.stringify({...state.items[0],status:'failed',drawing_status:'failed',error:'Request failed after 1 retries: Error: Retryable HTTP status: 500'})+'\n')
    vi.mocked(inspectDrawingObject).mockResolvedValueOnce('corrupt')
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.completed).toBe(1)
      expect(task.stats?.drawing.missing).toBe(0)
      expect(task.logs.some(line=>line.includes('损坏或待恢复'))).toBe(true)
      expect(state.events).toContain('update:CN1234567B')
    } finally {state.items=original;state.files.clear();state.events=[]}
  })
  it('保留结构化异常、普通 stderr 和异常退出信号',()=>{
    const detail=drawingFailureDetail({code:1,signal:null,stderr:'',records:[{status:'finalize_failed',error:'旧图可能已被覆盖'},{status:'failed',error:'MinIO 图片上传超时'}]})
    expect(detail).toContain('MinIO 图片上传超时。旧图可能已被覆盖')
    expect(drawingFailureDetail({code:1,signal:null,records:[{error:'磁盘读取超时'}],stderr:'warning'})).toContain('磁盘读取超时')
    expect(drawingFailureDetail({code:1,signal:null,records:[],stderr:'Error: ENOSPC'})).toContain('Error: ENOSPC')
    expect(drawingFailureDetail({code:null,signal:'SIGTERM',records:[],stderr:''})).toContain('SIGTERM')
  })
  it('不限数量并使先提取完成的专利立即进入更新',async()=>{
    const task=startContinuousPipeline({concurrency:2,delay:0,proxy:'',retry:false})
    await vi.waitFor(()=>expect(task.status).toBe('completed'))
    expect(task.completed).toBe(2)
    expect(task.limit).toBe(0)
    expect(state.events.indexOf('update:CN1234568B')).toBeLessThan(state.events.indexOf('update:CN1234567B'))
    expect(state.events.filter(event=>event==='excel')).toHaveLength(1)
    expect(task.excelPending).toBe(0)
    expect(task.timings).toBeDefined()
  })
  it('Excel 写入失败保留待同步记录，重启后只同步状态并跳过已完成专利',async()=>{
    state.files.clear();state.events=[];state.failFinalize=true
    const first=startContinuousPipeline({concurrency:2,delay:0,proxy:'',retry:false})
    await vi.waitFor(()=>expect(first.status).toBe('failed'))
    expect(first.excelPending).toBe(4)
    state.events=[];state.failFinalize=false
    const resumed=startContinuousPipeline({concurrency:2,delay:0,proxy:'',retry:false})
    await vi.waitFor(()=>expect(resumed.status).toBe('completed'))
    expect(resumed.excelPending).toBe(0)
    expect(resumed.completed).toBe(0)
    expect(state.events).toEqual(['excel'])
  })
  it('跳过 Excel 已完成项及之前失败项',async()=>{
    state.files.clear();state.events=[]
    state.items[0].repair_status='说明书附图已更新'
    state.files.set(path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl'),JSON.stringify({publication_number:'CN1234568B',batch:'batch',status:'failed'})+'\n')
    const task=startContinuousPipeline({concurrency:2,delay:0,proxy:'',retry:false})
    await vi.waitFor(()=>expect(task.status).toBe('completed'))
    expect(state.events).toEqual([])
    state.items[0].repair_status=''
  })
  it('限流仅暂停联网，队尾已有 PDF 可提取，停止后重启仍遵守等待时间',async()=>{
    const original=state.items
    state.files.clear();state.events=[];state.limits=1
    state.items=Array.from({length:8},(_,i)=>({...original[0],publication_number:'CN'+(1234567+i)+'B'}))
    state.cached=['CN1234574B.pdf']
    const input={concurrency:1,delay:5,proxy:'',retry:false}
    const now=Date.now()
    try {
      const task=startContinuousPipeline(input)
      await vi.waitFor(()=>expect(task.completed).toBe(1))
      expect(task.failed).toBe(0)
      expect(task.downloads?.cooldownUntil).toBeGreaterThanOrEqual(now+350000)
      expect(state.events.filter(e=>e.startsWith('download:'))).toEqual(['download:CN1234567B'])
      expect(state.events).toContain('update:CN1234574B')
      expect(state.events).not.toContain('extract:CN1234567B')
      stopTask()
      await vi.waitFor(()=>expect(task.status).toBe('stopped'))
      const again=startContinuousPipeline(input)
      await vi.waitFor(()=>expect(again.downloads?.waiting).toBeGreaterThan(0))
      expect(again.downloads?.cooldownUntil).toBe(task.downloads?.cooldownUntil)
      stopTask()
      await vi.waitFor(()=>expect(again.status).toBe('stopped'))
      expect(state.events.filter(e=>e.startsWith('download:'))).toHaveLength(1)
    } finally {state.items=original;state.cached=[];state.limits=0;state.files.clear();state.events=[]}
  })
  it('历史限流自动重试，恢复后只做一次替换，不重复删除正文或检查旧图',async()=>{
    const original=state.items
    state.files.clear();state.events=[];state.limits=1
    const item={...original[0],image_names:['SMS_1.JPG','FT_1.JPG']}
    state.items=[item]
    const old={...item,error:'Google Patents 返回请求过于频繁，请稍后重试',status:'failed',drawing_status:'failed',sms_status:'completed'}
    state.files.set(path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl'),JSON.stringify(old)+'\n')
    state.files.set(path.resolve('data/patent-image-repair/report.jsonl'),JSON.stringify(old)+'\n')
    vi.mocked(patentImageExists).mockClear()
    const clock=vi.spyOn(Date,'now')
    try {
      const task=startContinuousPipeline({concurrency:1,delay:5,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.downloads?.limited).toBe(1))
      const resume=task.downloads!.cooldownUntil
      clock.mockReturnValue(resume+1)
      await vi.waitFor(()=>expect(task.status).toBe('completed'),{timeout:2500})
      expect(task.failed).toBe(0)
      expect(task.completed).toBe(1)
      expect(task.downloads).toMatchObject({waiting:0,downloaded:1,cooldownUntil:0})
      expect(patentImageExists).toHaveBeenCalledTimes(1)
      expect(state.events).toEqual(['download:CN1234567B','download:CN1234567B','extract:CN1234567B','update:CN1234567B','update-end:CN1234567B','excel'])
    } finally {clock.mockRestore();state.items=original;state.files.clear();state.events=[];state.limits=0}
  })
  it('复用常驻进程，停止派发后关闭全部进程',async()=>{
    state.files.clear();state.events=[];state.workerStarts=[];state.workerEnds=0
    const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
    await vi.waitFor(()=>expect(task.status).toBe('completed'))
    expect(task.completed).toBe(2)
    expect(state.workerStarts).toEqual(['download','extract'])
    expect(state.workerEnds).toBe(2)
  })
  it('不接受工作进程串件，允许下次恢复',async()=>{
    state.files.clear();state.events=[];state.badReply=true
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('failed'))
      expect(task.completed).toBe(0)
      expect(state.events.some(event=>event.startsWith('update:'))).toBe(false)
      state.badReply=false
      const resumed=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(resumed.status).toBe('completed'))
      expect(resumed.completed).toBe(2)
    } finally {state.badReply=false;state.files.clear();state.events=[]}
  })
  it('恢复修复库未配置的旧失败，已有清单直接替换，其他失败仍跳过',async()=>{
    state.files.clear();state.events=[]
    const [item,other]=state.items
    const report=path.resolve('data/patent-image-repair/pipeline-report-sms-delete-v1.jsonl')
    const pdf=path.resolve('data/patent-image-repair/pdf/'+item.publication_number+'.pdf')
    state.cached=[path.basename(pdf)]
    state.files.set(report,[{...item,status:'failed',error:'附图修复库密码未配置，请运行配置脚本'},{...other,status:'failed',error:'说明书附图数量不一致'}].map(r=>JSON.stringify(r)).join('\n')+'\n')
    state.files.set(path.resolve('data/patent-image-repair/report.jsonl'),JSON.stringify({...item,status:'ready',repair_revision:4,pdf,manifest:'manifest.json',pdf_hash:'verified'})+'\n')
    try {
      const task=startContinuousPipeline({concurrency:1,delay:0,proxy:'',retry:false})
      await vi.waitFor(()=>expect(task.status).toBe('completed'))
      expect(task.completed).toBe(1)
      expect(state.events).toEqual(['update:CN1234567B','update-end:CN1234567B','excel'])
      expect(task.downloads?.cached).toBe(1)
    } finally {state.cached=[];state.files.clear();state.events=[]}
  })
  it('不足 1000 项时在任务结束时批量同步',async()=>{
    state.files.clear();state.events=[]
    const original=state.items
    state.items=Array.from({length:12},(_,index)=>({publication_number:`CN${String(1234600+index)}B`,batch:'batch',image_names:['FT_1.JPG'],repair_status:''}))
    const task=startContinuousPipeline({concurrency:2,delay:0,proxy:'',retry:false})
    await vi.waitFor(()=>expect(task.status).toBe('completed'))
    expect(task.completed).toBe(12)
    expect(state.events.filter(event=>event==='excel')).toHaveLength(1)
    expect(state.events.indexOf('excel')).toBeGreaterThan(state.events.lastIndexOf('update:CN1234611B'))
    state.items=original
  })
})
