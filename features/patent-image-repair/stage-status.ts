import { smsNamePattern } from './sms-delete'
import { wasRateLimited } from './download-pacer'

export type StageStats = {
  partial:number
  skippedCompleted:number
  databaseMissing:number
  sms: { cleaned:number; objects:number; alreadyCleaned:number; failed:number; corrupt:number; corruptObjects:number; skippedOnly:number }
  drawing: { replaced:number; images:number; alreadyUpdated:number; missing:number; failed:number }
}

export type PipelineItem = {
  publication_number:string
  batch:string
  image_names:string[]
  repair_status?:string
  pdf_downloaded?:boolean
  storage_note?:string
  sms_cleanup_status?:string
}

export type Stages = {
  sms_status:'not_required'|'pending'|'completed'|'corrupt_skipped'|'failed'
  sms_corrupt_keys?:string[]
  drawing_status:'not_required'|'pending'|'replaced'|'already_updated'|'storage_missing'|'failed'|'transient_failure'|'rate_limited'
  sms_objects?:number
  drawing_images?:number
}

export type HistoryRecord = Partial<Stages> & Partial<PipelineItem> & {
  status:string
  storage_scope?:string
  error?:string
}

const missingNote='对象存储中附图不存在'
const smsNames=(names:string[])=>names.filter(name=>smsNamePattern.test(name.trim())).map(name=>name.trim().toUpperCase()).sort()

export function planStages(item:PipelineItem, previous:HistoryRecord|undefined, input:{retry:boolean;recheckMissing?:boolean}, downloadFailed:boolean) {
  const blocked=previous?.status==='database_missing' && !input.recheckMissing
  const names=smsNames(item.image_names)
  const smsOnly=names.length>0 && names.length===item.image_names.length
  const oldNames=previous?.image_names
  const sameSms=names.length>0 && (!oldNames || smsNames(oldNames).join(',')===names.join(','))
  const smsCorrupt=sameSms && (previous?.sms_status==='corrupt_skipped' || item.sms_cleanup_status==='重名正文图损坏已跳过')
  const smsDone=sameSms && (item.sms_cleanup_status==='重名正文图已清理' ||
    previous?.sms_status==='completed' || previous?.status==='storage_missing' && !previous.sms_status)
  const recheckOriginalPath=previous?.status==='storage_missing' && previous.storage_scope!=='original'
  const missing=!recheckOriginalPath && !input.recheckMissing && (item.storage_note===missingNote ||
    (!input.retry && previous?.drawing_status==='storage_missing') || (!input.retry && previous?.status==='storage_missing'))
  // Legacy runs recorded a local configuration error as a permanent patent failure.
  const retryConfiguration=previous?.status==='failed' && previous.error?.startsWith('附图修复库密码未配置')===true
  // Older versions discarded MinIO's error description on HEAD 500. Re-inspect,
  // never infer corruption from this legacy message.
  const legacyHeadFailure=previous?.status==='failed' && /^Request failed after \d+ retries: Error: Retryable HTTP status: 500$/.test(previous.error??'')
  const failed=!input.retry && !retryConfiguration && !legacyHeadFailure && !wasRateLimited(previous) && (previous?.drawing_status==='failed' ||
    (!previous?.drawing_status && previous?.status==='failed' && !previous.error?.includes('正文图片待处理')) ||
    (!names.length && !previous && downloadFailed))
  const stages:Stages={
    sms_status:!names.length?'not_required':smsCorrupt?'corrupt_skipped':smsDone?'completed':'pending',
    sms_corrupt_keys:smsCorrupt?previous?.sms_corrupt_keys:undefined,
    drawing_status:smsOnly?'not_required':missing?'storage_missing':failed?'failed':'pending',
  }
  return { stages, retryConfiguration, recheckOriginalPath, needsWork:!blocked && (stages.sms_status==='pending' || stages.drawing_status==='pending') }
}
