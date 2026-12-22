import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const state=vi.hoisted(()=>({children:[] as Array<{stdout:PassThrough;stderr:PassThrough;emit:(name:string,...args:unknown[])=>boolean}>}))
vi.mock('node:child_process',()=>({spawn:vi.fn(()=>{
  const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),kill:vi.fn()})
  state.children.push(child)
  return child
})}))
vi.mock('@/lib/pg-db',()=>({getSmsReviewSource:vi.fn(async()=>({originalNames:['SMS_1.JPG']}))}))
vi.mock('@/lib/repair-oss-client',()=>({}))
vi.mock('@/features/historical-import/pdf/historical-pdf',()=>({readVerifiedImage:vi.fn(),validateManifest:vi.fn()}))
import { getTask, startTask } from './service'

describe('单件附图提取任务',()=>{
  it('说明书附图完成后直接结束，不启动正文提取',async()=>{
    const task=await startTask({mode:'preview',number:'CN1234567B',limit:1,delay:3,proxy:'',retry:false})
    const drawing=state.children[0]
    drawing.stdout.write(JSON.stringify({status:'ready',publication_number:'CN1234567B'})+'\n')
    drawing.stdout.end();drawing.stderr.end();drawing.emit('close',0)
    await vi.waitFor(()=>expect(task.status).toBe('completed'))
    expect(state.children).toHaveLength(1)
    expect(getTask()?.status).toBe('completed')
    expect(task.completed).toBe(1)
    expect(task.logs.join('\n')).not.toContain('正文图片候选')
  })
})
