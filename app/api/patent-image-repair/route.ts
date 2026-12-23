import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getRepairPaths, saveRepairPaths } from '@/features/patent-image-repair/settings'
import { getTask, preview, startTask, stopTask } from '@/features/patent-image-repair/service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
const schema = z.object({ mode:z.enum(['preview','download','apply','apply-batch']), pipelineScope:z.enum(['combined','pdf-only','local-only']).optional(),number:z.string().max(24).optional(), limit:z.number().int().min(0).max(10000), delay:z.number().finite().min(0), proxy:z.string().max(80), retry:z.boolean(),recheckMissing:z.boolean().optional(),concurrency:z.number().int().min(1).optional() }).refine(value=>value.mode==='download'||value.limit>=1)
export async function GET(request: NextRequest) {
  try {
    if(request.nextUrl.searchParams.get('type')==='settings') return NextResponse.json({data:getRepairPaths()})
    if(request.nextUrl.searchParams.get('type')?.startsWith('sms')) throw new Error('正文图片提取与替换已停用，请使用持续任务删除重名正文图片')
    const number = request.nextUrl.searchParams.get('number')
    if (number) {
      const index = request.nextUrl.searchParams.get('image')
      if (index !== null && !/^\d+$/.test(index)) throw new Error('图片编号无效')
      const result = await preview(number, index === null ? undefined : Number(index))
      if (result && 'content' in result && result.content) return new NextResponse(new Uint8Array(result.content), { headers:{'Content-Type':'image/png','Cache-Control':'private, no-store'} })
      return NextResponse.json({data:result})
    }
    return NextResponse.json({data:getTask()})
  } catch (error) { return NextResponse.json({error:error instanceof Error ? error.message : '读取结果失败'}, {status:400}) }
}

export async function POST(request: NextRequest) {
  const origin=request.headers.get('origin')
  if (origin && origin !== request.nextUrl.origin) return NextResponse.json({error:'请从当前工作台发起操作'}, {status:403})
  try {
    const body=await request.json()
    if(body?.mode==='sms' || (typeof body?.action==='string' && body.action.startsWith('sms_'))) throw new Error('正文图片提取与替换已停用，请使用持续任务删除重名正文图片')
    if(body?.action==='save-paths') {
      if(getTask()?.status==='running') throw new Error('请先停止当前任务，再修改文件路径')
      const input=z.object({candidateFile:z.string().trim().min(1).max(4096),pdfDirectory:z.string().trim().min(1).max(4096)}).parse(body)
      return NextResponse.json({data:saveRepairPaths(input)})
    }
    if (body?.action === 'stop') { stopTask(); return NextResponse.json({data:getTask()}) }
    const input=schema.parse(body)
    return NextResponse.json({data:await startTask(input)})
  } catch (error) { return NextResponse.json({error:error instanceof z.ZodError ? '任务参数无效，请检查后重试' : error instanceof Error ? error.message : '启动任务失败'}, {status:400}) }
}
