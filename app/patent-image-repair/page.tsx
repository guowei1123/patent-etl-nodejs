'use client'

import { useState } from 'react'
import Image from 'next/image'
import useSWR from 'swr'
import { toast } from 'sonner'
import { Download, Images, Play, Square } from 'lucide-react'
import { AppShell } from '@/components/layout/app-shell'
import { Header } from '@/components/layout/header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import type { StorageProgress } from '@/features/patent-image-repair/storage-gate'
import type { DownloadStats } from '@/features/patent-image-repair/download-pacer'
import type { StageStats } from '@/features/patent-image-repair/stage-status'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Skeleton } from '@/components/ui/skeleton'

type Mode = 'preview' | 'download' | 'apply' | 'apply-batch' | 'sms' | 'sms-apply' | 'sms-apply-batch'
type PipelineScope = 'combined' | 'pdf-only' | 'local-only'
type Task = { pipelineScope?:PipelineScope; storage?:StorageProgress; downloads?:DownloadStats; stopping?:boolean; stats?:StageStats; mode:Mode; status:'running'|'completed'|'failed'|'stopped'; number?:string; limit:number; completed:number; failed:number; message:string; logs:string[];excelPending?:number;timings?:{downloadMs:number;smsMs:number;drawingMs:number;excelMs:number} }
type Preview = { number:string; images:Array<{index:number;label:string;page:number;width:number;height:number}> }
const fetcher = async (url:string) => { const r=await fetch(url); const b=await r.json(); if(!r.ok) throw new Error(b.error || '读取失败，请重试'); return b.data }

const formatCount = new Intl.NumberFormat('zh-CN').format

function StorageProgressView({stats,running}:{stats:StorageProgress;running:boolean}) {
  return <div className="flex flex-col gap-1 text-sm tabular-nums">
    {running && stats.resumeAt>0 && <Alert>
      <AlertTitle>存储请求已暂停，任务会自动恢复</AlertTitle>
      <AlertDescription>预计 {new Date(stats.resumeAt).toLocaleString('zh-CN')} 检测存储服务。恢复后先逐件处理，再逐步提高并发。</AlertDescription>
    </Alert>}
    <p className="text-muted-foreground">存储重试 {formatCount(stats.retries)} 次 · 暂停 {formatCount(stats.pauses)} 次{running && ' · 存储并发上限 '+stats.limit}</p>
  </div>
}

function DownloadProgress({stats,running}:{stats:DownloadStats;running:boolean}) {
  return <div className="flex flex-col gap-1 text-sm tabular-nums">
    {running && stats.cooldownUntil>0 && <Alert>
      <AlertTitle>Google 下载已暂停，本地 PDF 继续处理</AlertTitle>
      <AlertDescription>预计 {new Date(stats.cooldownUntil).toLocaleString('zh-CN')} 自动重试{stats.retryNumber && <span translate="no">{stats.retryNumber}</span>}。限流不计入失败。</AlertDescription>
    </Alert>}
    <p className="flex flex-wrap gap-x-4 gap-y-1">
      <span>下载成功 {formatCount(stats.downloaded)} 件</span>
      <span>复用本地 PDF {formatCount(stats.cached)} 件</span>
      <span>限流 {formatCount(stats.limited)} 次</span>
      {running && <span>当前间隔 {stats.intervalSeconds.toLocaleString('zh-CN')} 秒</span>}
    </p>
    {running && <p className="text-muted-foreground">下载队列 {stats.waiting} 件 · 提取中 {stats.extracting} 件 · 替换中 {stats.updating} 件</p>}
  </div>
}

function RepairCounts({task,stats}:{task:Task;stats:StageStats}) {
  const {sms,drawing,databaseMissing,partial}=stats
  if(task.pipelineScope==='pdf-only') return <p className="text-sm tabular-nums">
    仅下载 PDF · 本次校验成功 {formatCount(task.completed)} 件 · 已完成跳过 {formatCount(stats.skippedCompleted)} 件 · 缺图跳过 {formatCount(drawing.missing)} 件 · 修复库未匹配 {formatCount(databaseMissing)} 件 · 失败 {formatCount(task.failed)} 件
  </p>
  // A task started before the update included partial results in its completed counter.
  const total=task.completed+task.failed+(partial??0)+drawing.missing+databaseMissing+(sms.skippedOnly??0)
  return <div className="flex flex-col gap-2 text-sm tabular-nums">
    <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <span>本次已处理 {formatCount(total)} 件</span>
      <strong className="text-success">{partial===undefined?'完成（含部分完成）':'成功'} {formatCount(task.completed)} 件</strong>
      {partial!==undefined && <span>部分完成 {formatCount(partial)} 件</span>}
      <span>失败 {formatCount(task.failed)} 件</span>
    </p>
    <p className="text-muted-foreground">本次跳过 · 修复库未匹配 {formatCount(databaseMissing)} 件 · 附图缺失 {formatCount(drawing.missing)} 件{!!sms.skippedOnly && <> · 仅正文图损坏 {formatCount(sms.skippedOnly)} 件</>}</p>
    <p className="text-muted-foreground">已完成跳过 {formatCount(stats.skippedCompleted??0)} 件，不计入本次处理量。</p>
    {databaseMissing>0 && <p className="text-muted-foreground text-xs">候选来自 Excel。按批次和公开号在修复库查不到专利时跳过，不计为失败。补录后可勾选重新检查。</p>}
    {!!partial && <p className="text-muted-foreground text-xs">部分完成表示正文处理已结束，附图仍保留之前的失败记录。</p>}
    <dl className="grid gap-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <dt className="font-medium">正文图片清理</dt>
        <dd>全部清理 {formatCount(sms.cleaned)} 件</dd>
        <dd>本次删除 {formatCount(sms.objects)} 个对象</dd>
        {!!sms.corrupt && <dd className="text-warning">损坏跳过 {formatCount(sms.corrupt)} 件（{formatCount(sms.corruptObjects)} 张）</dd>}
        <dd className="text-muted-foreground">此前已清理 {formatCount(sms.alreadyCleaned)} 件</dd>
        <dd>失败 {formatCount(sms.failed)} 件</dd>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <dt className="font-medium">说明书附图替换</dt>
        <dd>本次替换 {formatCount(drawing.replaced)} 件（{formatCount(drawing.images)} 张）</dd>
        <dd className="text-muted-foreground">此前已更新 {formatCount(drawing.alreadyUpdated)} 件</dd>
        <dd>缺图跳过 {formatCount(drawing.missing)} 件</dd>
        <dd>失败 {formatCount(drawing.failed)} 件</dd>
      </div>
    </dl>
    <p className="text-muted-foreground text-xs">成功按专利计数。同一件专利完成正文清理和附图替换，只计一次成功。</p>
  </div>
}

export default function PatentImageRepairPage() {
  const [mode,setMode]=useState<'preview'|'download'>('preview')
  const [pipelineScope,setPipelineScope]=useState<PipelineScope>('combined')
  const offline=mode==='download' && pipelineScope==='local-only'
  const [number,setNumber]=useState('CN222254999U')
  const [proxy,setProxy]=useState('http://127.0.0.1:7897')
  const [limit,setLimit]=useState('10')
  const [concurrency,setConcurrency]=useState('4')
  const [recheckMissing,setRecheckMissing]=useState(false)
  const [delay,setDelay]=useState('5')
  const [candidateFile,setCandidateFile]=useState<string|null>(null)
  const [pdfDirectory,setPdfDirectory]=useState<string|null>(null)
  const {data:paths,mutate:refreshPaths}=useSWR<{candidateFile:string;pdfDirectory:string}>('/api/patent-image-repair?type=settings',fetcher)
  const [busy,setBusy]=useState(false)
  const [dialog,setDialog]=useState<'apply'|'apply-batch'|null>(null)
  const [selected,setSelected]=useState<string|null>(null)
  const {data:task,error,isLoading,mutate}=useSWR<Task|null>('/api/patent-image-repair',fetcher,{refreshInterval:2000})
  const displayNumber=selected || (task?.mode==='preview' && task.status==='completed' ? task.number : undefined)
  const previewUrl=displayNumber && !(task?.mode==='preview' && task.status==='running') ? `/api/patent-image-repair?number=${encodeURIComponent(displayNumber)}` : null
  const {data:preview,error:previewError,mutate:refreshPreview}=useSWR<Preview|null>(previewUrl,fetcher)
  const running=task?.status==='running'
  async function savePaths() {
    setBusy(true)
    try {
      const response=await fetch('/api/patent-image-repair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'save-paths',candidateFile:candidateFile??paths?.candidateFile,pdfDirectory:pdfDirectory??paths?.pdfDirectory})})
      const result=await response.json()
      if(!response.ok) throw new Error(result.error||'路径保存失败，请检查文件和目录权限')
      await refreshPaths(result.data,false)
      setCandidateFile(null);setPdfDirectory(null)
      toast.success('文件路径已保存')
    } catch(error) {toast.error(error instanceof Error?error.message:'路径保存失败，请重试')}
    finally {setBusy(false)}
  }
  async function action(next:Mode|'stop') {
    setBusy(true)
    try {
      const pub=number.trim().toUpperCase()
      if(next!=='stop' && (candidateFile!==null || pdfDirectory!==null)) throw new Error('请先保存文件路径，再启动任务')
      const body=next==='stop' ? {action:'stop'} : {mode:next,pipelineScope:next==='download'?pipelineScope:undefined,number:next==='apply' ? displayNumber : next==='preview' ? pub : undefined,limit:next==='download'?0:Number(limit),delay:Number(delay),proxy:offline?'':proxy.trim(),retry:false,recheckMissing:next==='download' && recheckMissing,concurrency:Number(concurrency)}
      const response=await fetch('/api/patent-image-repair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      const result=await response.json()
      if(!response.ok) throw new Error(result.error || '启动失败，请重试')
      if(next==='preview') setSelected(pub)
      setDialog(null)
      await mutate()
      if(next==='stop') toast.info('正在停止任务')
      else toast.success('任务已启动')
    } catch(e) { toast.error(e instanceof Error ? e.message : '操作失败，请重试') }
    finally { setBusy(false) }
  }
  return <AppShell><Header title="专利附图修复" description="下载专利 PDF，提取并核对说明书附图" onRefresh={()=>{void mutate();void refreshPreview()}} isRefreshing={isLoading}/>
    <main className="flex flex-col gap-6 p-6">
      <Alert><Images/><AlertTitle>图片处理说明</AlertTitle><AlertDescription>只提取、修复说明书附图。批量修复按候选名单直接删除重名的 SMS 正文图片、数据库关联及正文中的对应图片占位，不再提取或替换正文图片。仅包含正文图片的候选无需下载 PDF；此删除无法恢复。仅下载 PDF 时不清理正文图片。</AlertDescription></Alert>
      <section className="grid gap-6 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <div><h2 className="text-base font-semibold">下载与提取</h2><p className="text-muted-foreground mt-1 text-sm">持续任务使用启动时读取的候选 Excel 名单。</p></div>
          <FieldGroup className="gap-5">
            <Field><FieldLabel htmlFor="repair-candidates">候选名单 Excel 路径</FieldLabel><Input id="repair-candidates" value={candidateFile??paths?.candidateFile??''} onChange={e=>setCandidateFile(e.target.value)} disabled={!!running||busy}/><FieldDescription>填写运行服务的电脑上的 .xlsx 完整路径，表格需沿用现有候选名单格式。</FieldDescription></Field>
            <Field><FieldLabel htmlFor="repair-pdf-directory">PDF 存放目录</FieldLabel><Input id="repair-pdf-directory" value={pdfDirectory??paths?.pdfDirectory??''} onChange={e=>setPdfDirectory(e.target.value)} disabled={!!running||busy}/><FieldDescription>已有 PDF 会优先复用，新下载文件也保存在此目录。成功后的清理规则仍适用。</FieldDescription></Field>
            <Button variant="outline" disabled={!!running||busy||!paths} onClick={()=>void savePaths()}>保存文件路径</Button>
            <Field><FieldLabel>下载方式</FieldLabel><RadioGroup value={mode} onValueChange={v=>setMode(v as 'preview'|'download')} className="gap-3" disabled={!!running}><div className="flex items-start gap-2"><RadioGroupItem id="repair-one" value="preview"/><label htmlFor="repair-one" className="text-sm leading-none">下载一件并预览</label></div><div className="flex items-start gap-2"><RadioGroupItem id="repair-many" value="download"/><label htmlFor="repair-many" className="text-sm leading-none">批量处理候选名单</label></div></RadioGroup><FieldDescription>明确损坏的旧附图会在新图校验后删除并按原路径重传。缺图跳过并记录到 Excel。</FieldDescription></Field>
            {mode==='download' && <Field>
              <FieldLabel id="repair-scope">批量处理方式</FieldLabel>
              <RadioGroup aria-labelledby="repair-scope" value={pipelineScope} onValueChange={value=>setPipelineScope(value as PipelineScope)} disabled={!!running} className="gap-2">
                <Field orientation="horizontal"><RadioGroupItem id="repair-combined" value="combined"/><FieldLabel htmlFor="repair-combined">优先修复本地 PDF，同时下载缺少的 PDF</FieldLabel></Field>
                <Field orientation="horizontal"><RadioGroupItem id="repair-pdf-only" value="pdf-only"/><FieldLabel htmlFor="repair-pdf-only">仅下载 PDF，不提取和替换附图</FieldLabel></Field>
                <Field orientation="horizontal"><RadioGroupItem id="repair-local-only" value="local-only"/><FieldLabel htmlFor="repair-local-only">仅修复本地 PDF，不联网下载</FieldLabel></Field>
              </RadioGroup>
              <FieldDescription>校验通过后立即记录，批量同步至 Excel 的 F 列“PDF下载备注”。修复优先使用已标记且仍在本地的 PDF。E 列单独记录附图修复结果。</FieldDescription>
            </Field>}
            {mode==='preview' && <Field><FieldLabel htmlFor="repair-number">专利公开号</FieldLabel><Input id="repair-number" value={number} onChange={e=>setNumber(e.target.value)} placeholder="CN222254999U" disabled={!!running}/><FieldDescription>包含 CN 和文献种类码，且必须在候选名单中。</FieldDescription></Field>}
            {mode==='download' && <Field><FieldLabel htmlFor="repair-concurrency">本地并发数</FieldLabel><Input id="repair-concurrency" type="number" min={1} step={1} value={concurrency} onChange={e=>setConcurrency(e.target.value)} disabled={!!running}/><FieldDescription>{pipelineScope==='pdf-only'?'并行检查旧附图和本地文件，联网下载逐件进行。':'提取和替换各自最多并行处理此数量。批量提取采用 220 DPI。'}</FieldDescription></Field>}
            {!offline && <Field><FieldLabel htmlFor="repair-proxy">本机代理地址</FieldLabel><Input id="repair-proxy" value={proxy} onChange={e=>setProxy(e.target.value)} disabled={!!running}/><FieldDescription>可留空；填写时仅支持本机 HTTP 代理。</FieldDescription></Field>}
            {mode==='download' && !offline && <Field><FieldLabel htmlFor="repair-delay">初始下载间隔（秒）</FieldLabel><Input id="repair-delay" type="number" min={0} step="any" value={delay} onChange={e=>setDelay(e.target.value)} disabled={!!running}/><FieldDescription>默认 5 秒。每连续下载成功 10 件，按 20 → 15 → 10 → 5 → 3 → 2 → 1 秒降一档。每次限流增加 5 秒，1 分钟后自动重试。服务器要求等待更久时按其要求执行。</FieldDescription></Field>}
            {mode==='download' && <Field>
              <Field orientation="horizontal">
                <Checkbox id="repair-recheck" checked={recheckMissing} onCheckedChange={value=>setRecheckMissing(value===true)} disabled={!!running||busy}/>
                <FieldLabel htmlFor="repair-recheck">重新检查缺失附图和未匹配专利</FieldLabel>
              </Field>
              <FieldDescription>补齐图片或导入修复库后可勾选。已有完成标记的专利整件跳过。仅正文清理完成时，仍可补修附图。</FieldDescription>
            </Field>}
          </FieldGroup>
          <Button disabled={busy||!!running} onClick={()=>void action(mode)}><Download data-icon="inline-start"/>{mode==='preview'?'下载并提取图片':pipelineScope==='pdf-only'?'开始下载 PDF':offline?'开始修复本地 PDF':'开始下载并修复'}</Button>
          {mode==='download' && <p className="text-muted-foreground text-sm">{pipelineScope==='pdf-only'?'PDF 将保留在指定目录中。可随时停止，稍后选择本地修复。':'附图替换成功并同步 Excel 后，清理已核对的 PDF。'}</p>}
          <details className="rounded-lg border p-3"><summary className="cursor-pointer text-sm font-medium">手动处理已有结果（可选）</summary><div className="mt-3 flex flex-col gap-3"><Field><FieldLabel htmlFor="repair-limit">手动批量更新最多处理数量</FieldLabel><Input id="repair-limit" type="number" min={1} max={10000} value={limit} onChange={e=>setLimit(e.target.value)} disabled={!!running}/><FieldDescription>仅用于下方手动操作；持续任务没有数量上限。</FieldDescription></Field><Button variant="outline" disabled={busy||!!running} onClick={()=>setDialog('apply-batch')}><Play data-icon="inline-start"/>批量更新已提取附图</Button></div></details>
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-base font-semibold">任务状态</h2><p className="text-muted-foreground mt-1 text-sm">关闭页面不会停止任务；服务重启后任务会中断。更新期间请勿重启服务。</p></div>{running && (task?.mode==='preview'||task?.mode==='download') && <Button variant="outline" size="sm" disabled={busy} onClick={()=>void action('stop')}><Square data-icon="inline-start"/>停止任务</Button>}</div>
          {isLoading ? <Skeleton className="h-32 w-full"/> : error ? <Alert variant="destructive"><AlertTitle>无法读取任务</AlertTitle><AlertDescription>请检查服务状态后刷新页面。</AlertDescription></Alert> : task ? <div className="flex flex-col gap-3 rounded-lg border p-4" aria-live="polite"><div className="flex flex-wrap items-center gap-2"><Badge variant={task.status==='failed'?'destructive':'secondary'}>{({running:'运行中',completed:'已完成',failed:'失败',stopped:'已停止'})[task.status]}</Badge><span className="text-sm">{task.status==='running' && task.storage?.resumeAt && !task.stopping ? '等待对象存储恢复' : task.status==='running' && task.downloads?.cooldownUntil && !task.stopping ? '等待 Google 恢复下载' : task.message}</span></div>{task.storage && <StorageProgressView stats={task.storage} running={task.status==='running' && !task.stopping}/>}{task.downloads && <DownloadProgress stats={task.downloads} running={task.status==='running' && !task.stopping}/>}{task.limit>0 && <Progress value={Math.min(100,Math.round((task.completed+task.failed)/task.limit*100))}/>}{task.stats ? <RepairCounts task={task} stats={task.stats}/> : <p className="text-muted-foreground text-sm tabular-nums">已处理 {task.completed+task.failed}{task.limit>0 && ` / 最多 ${task.limit}`} 项 · 成功 {task.completed} · 失败 {task.failed}</p>}{task.logs.length>0 && <div className="bg-muted/40 max-h-56 overflow-auto rounded-md p-3 text-xs"><ul className="flex flex-col gap-1">{task.logs.map((line,i)=><li key={i} className="break-words">{line}</li>)}</ul></div>}</div> : <Empty className="border"><EmptyHeader><EmptyTitle>暂无任务</EmptyTitle><EmptyDescription>选择下载方式后开始处理。</EmptyDescription></EmptyHeader></Empty>}
          {task?.timings && <p className="text-muted-foreground text-sm tabular-nums">累计耗时：下载及附图提取 {(task.timings.downloadMs/1000).toFixed(1)} 秒 · 正文重名图删除 {(task.timings.smsMs/1000).toFixed(1)} 秒 · 附图更新 {(task.timings.drawingMs/1000).toFixed(1)} 秒 · Excel 同步 {(task.timings.excelMs/1000).toFixed(1)} 秒。并行任务的耗时为各任务累计值。{task.excelPending ? ` 待同步 Excel ${task.excelPending} 项。` : ''}</p>}
          {mode==='preview' && <section className="flex flex-col gap-4"><div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-base font-semibold">附图预览</h2><p className="text-muted-foreground mt-1 text-sm">预览仅显示说明书附图，更新前请核对图形及图号。</p></div>{preview && <Button variant="outline" disabled={busy||!!running} onClick={()=>setDialog('apply')}>更新此专利</Button>}</div>{previewError ? <Alert variant="destructive"><AlertTitle>无法读取预览</AlertTitle><AlertDescription>请重新下载并提取该专利。</AlertDescription></Alert> : preview?.images.length ? <><p className="text-sm"><span translate="no">{preview.number}</span> · {preview.images.length} 张</p><div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{preview.images.map(image=><figure key={image.index} className="overflow-hidden rounded-lg border"><Image src={`/api/patent-image-repair?number=${encodeURIComponent(preview.number)}&image=${image.index}`} alt={`${preview.number} ${image.label}`} width={image.width} height={image.height} unoptimized className="h-auto w-full"/><figcaption className="border-t p-3 text-sm">{image.label} · PDF 第 {image.page} 页</figcaption></figure>)}</div></> : <Empty className="border"><EmptyHeader><EmptyTitle>暂无预览</EmptyTitle><EmptyDescription>输入公开号，选择“下载并提取图片”。</EmptyDescription></EmptyHeader></Empty>}</section>}
        </div>
      </section>
    </main>
    <Dialog open={dialog!==null} onOpenChange={open=>{if(!open)setDialog(null)}}><DialogContent><DialogHeader><DialogTitle>{dialog==='apply'?'更新此专利附图':'批量更新已提取附图'}</DialogTitle><DialogDescription>{dialog==='apply' ? `将使用 ${displayNumber || ''} 的提取结果更新说明书附图。` : `将最多更新 ${limit} 项已提取且通过校验的专利。`}原关联会备份，正文内嵌图片和摘要图不会替换。</DialogDescription></DialogHeader><DialogFooter><Button variant="outline" onClick={()=>setDialog(null)}>取消</Button><Button disabled={busy} onClick={()=>void action(dialog!)}>更新附图</Button></DialogFooter></DialogContent></Dialog>
  </AppShell>
}
