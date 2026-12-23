import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const service=vi.hoisted(()=>({getTask:vi.fn(),preview:vi.fn(),smsPreview:vi.fn(),saveSmsReview:vi.fn(),saveSmsReviews:vi.fn(),smsUpdatePlan:vi.fn(),startSmsUpdate:vi.fn(),smsBatchUpdatePlan:vi.fn(),startSmsBatchUpdate:vi.fn(),startTask:vi.fn(),stopTask:vi.fn()}))
vi.mock('@/features/patent-image-repair/service',()=>service)
const settings=vi.hoisted(()=>({getRepairPaths:vi.fn(),saveRepairPaths:vi.fn()}))
vi.mock('@/features/patent-image-repair/settings',()=>settings)
import { GET, POST } from './route'

describe('附图修复接口',()=>{
  beforeEach(()=>{vi.clearAllMocks();service.getTask.mockReset()})
  it('保存并返回文件路径配置',async()=>{
    const paths={candidateFile:'D:/名单/候选.xlsx',pdfDirectory:'E:/PDF'}
    settings.saveRepairPaths.mockReturnValue(paths)
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'save-paths',...paths})}))
    expect(r.status).toBe(200)
    expect(settings.saveRepairPaths).toHaveBeenCalledWith(paths)
    expect((await r.json()).data).toEqual(paths)
  })
  it('任务运行时禁止切换路径',async()=>{
    service.getTask.mockReturnValue({status:'running'})
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'save-paths',candidateFile:'list.xlsx',pdfDirectory:'PDF'})}))
    expect(r.status).toBe(400)
    expect(settings.saveRepairPaths).not.toHaveBeenCalled()
  })
  it('只允许当前站点发起任务',async()=>{
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{origin:'http://other.example','content-type':'application/json'},body:'{}'}))
    expect(r.status).toBe(403)
    expect(service.startTask).not.toHaveBeenCalled()
  })
  it.each(['pdf-only','local-only','combined'])('传递批量任务处理方式 %s',async pipelineScope=>{
    service.startTask.mockReturnValue({status:'running'})
    const body={mode:'download',pipelineScope,limit:0,delay:3,proxy:'',retry:false,concurrency:2}
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}))
    expect(r.status).toBe(200)
    expect(service.startTask).toHaveBeenCalledWith(body)
  })
  it('允许附图修复并发数量超过四',async()=>{
    service.startTask.mockReturnValue({status:'running'})
    const body={mode:'download',limit:0,delay:3,proxy:'',retry:false,concurrency:5}
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}))
    expect(r.status).toBe(200)
    expect(service.startTask).toHaveBeenCalledWith(body)
  })
  it.each([0,0.5,3601])('允许请求间隔为 %s 秒',async delay=>{
    service.startTask.mockReturnValue({status:'running'})
    const body={mode:'download',limit:0,delay,proxy:'',retry:false,concurrency:2}
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}))
    expect(r.status).toBe(200)
    expect(service.startTask).toHaveBeenCalledWith(body)
  })
  it('拒绝负的请求间隔',async()=>{
    const body={mode:'download',limit:0,delay:-1,proxy:'',retry:false,concurrency:2}
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}))
    expect(r.status).toBe(400)
    expect(service.startTask).not.toHaveBeenCalled()
  })
  it('拒绝超出范围的批次数量',async()=>{
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({mode:'download',limit:10001,delay:3,proxy:'',retry:false})}))
    expect(r.status).toBe(400)
    expect(service.startTask).not.toHaveBeenCalled()
  })
  it('图片索引不能是非数字',async()=>{
    const r=await GET(new NextRequest('http://localhost:3000/api/patent-image-repair?number=CN222254999U&image=../1'))
    expect(r.status).toBe(400)
    expect(service.preview).not.toHaveBeenCalled()
  })
  it('将图片结果以 PNG 返回',async()=>{
    service.preview.mockResolvedValue({content:Buffer.from('image')})
    const r=await GET(new NextRequest('http://localhost:3000/api/patent-image-repair?number=CN222254999U&image=3'))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('image/png')
    expect(service.preview).toHaveBeenCalledWith('CN222254999U',3)
  })
  it.each(['sms','sms-plan','sms-position-plan','sms-batch-plan'])('关闭旧正文读取和预检入口 %s',async type=>{
    const r=await GET(new NextRequest(`http://localhost:3000/api/patent-image-repair?type=${type}&number=CN1234567B`))
    expect(r.status).toBe(400)
    expect((await r.json()).error).toContain('已停用')
    expect(service.smsPreview).not.toHaveBeenCalled()
  })
  it.each(['sms_review','sms_review_batch','sms_position_apply','sms_apply','sms_batch_apply'])('关闭旧正文操作 %s',async action=>{
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action})}))
    expect(r.status).toBe(400)
    expect(service.startSmsUpdate).not.toHaveBeenCalled()
    expect(service.startSmsBatchUpdate).not.toHaveBeenCalled()
  })
  it('拒绝正文图片提取任务',async()=>{
    const body={mode:'sms',number:'CN1234567B',limit:1,delay:0,proxy:'',retry:false}
    const r=await POST(new NextRequest('http://localhost:3000/api/patent-image-repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}))
    expect(r.status).toBe(400)
    expect(service.startTask).not.toHaveBeenCalled()
  })
})
