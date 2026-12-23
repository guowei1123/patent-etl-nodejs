import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import path from 'node:path'
import type { PipelineItem } from './stage-status'

type Request = PipelineItem & {verified_pdf_hash?:string;require_local?:boolean}
type Result = {publication_number:string;batch:string;status:string}

/** The caller limits simultaneous leases. A process handles one request at a time. */
export function pdfWorkers<T extends Result>(python:string,pdfOnly:boolean,env:NodeJS.ProcessEnv) {
  let sequence=0
  function start() {
    const child=spawn(python,[path.resolve('features/historical-import/pdf/repair-download.py'),
      '--worker','--ocr','--fast-drawing',pdfOnly?'--pdf-only':'--local-only'],{
      cwd:process.cwd(),windowsHide:true,env:{...env,PYTHONUTF8:'1'},stdio:['pipe','pipe','pipe'],
    })
    let dead=false
    let current:{id:number;item:Request;resolve:(value:T)=>void;reject:(error:Error)=>void}|undefined
    const closed=new Promise<void>(resolve=>child.once('close',()=>resolve()))
    const fail=(message:string,terminate=true)=>{
      if(dead) return
      dead=true
      current?.reject(new Error(message))
      current=undefined
      if(terminate) child.kill()
    }
    child.once('error',()=>fail('无法启动 PDF 工作进程，请检查 Python 环境'))
    child.stdin.on('error',()=>fail('PDF 工作进程通信中断'))
    child.once('close',code=>fail(`PDF 工作进程退出（${code??'已终止'}）`,false))
    // Python redirects library progress messages to stderr, which must be drained.
    child.stderr.resume()
    createInterface({input:child.stdout,crlfDelay:Infinity}).on('line',line=>{
      if(!line.startsWith('{')) return
      try {
        const {request_id:id,result}=JSON.parse(line) as {request_id:number;result:T}
        if(!current || id!==current.id || result.publication_number!==current.item.publication_number ||
            result.batch!==current.item.batch || ![pdfOnly?'pdf_ready':'ready','failed','rate_limited'].includes(result.status)) {
          fail('PDF 工作进程返回的请求编号、专利或状态不匹配')
          return
        }
        current.resolve(result)
        current=undefined
      } catch {fail('无法解析 PDF 工作进程结果')}
    })
    return {
      alive:()=>!dead,
      request(item:Request) {
        return new Promise<T>((resolve,reject)=>{
          const id=++sequence
          current={id,item,resolve,reject}
          child.stdin.write(JSON.stringify({...item,request_id:id})+'\n')
        })
      },
      async close() {
        if(dead) return
        child.stdin.end()
        const timer=setTimeout(()=>child.kill(),5000)
        try {await closed} finally {clearTimeout(timer)}
      },
    }
  }

  const idle:Array<ReturnType<typeof start>>=[]
  return {
    async run(item:Request) {
      while(idle.length && !idle[idle.length-1].alive()) idle.pop()
      const worker=idle.pop()??start()
      const result=await worker.request(item)
      if(worker.alive()) idle.push(worker)
      return result
    },
    // Called only after the pipeline has drained all active leases.
    async close() {await Promise.all(idle.splice(0).map(worker=>worker.close()))},
  }
}
