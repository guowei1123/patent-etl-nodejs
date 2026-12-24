import { z } from 'zod'

export const configSchema = z
  .object({
    stage: z.enum(['metadata', 'text', 'images', 'all']).default('all'),
    excelPath: z.string().trim().default(''),
    descriptionPath: z.string().trim().default(''),
    claimsPath: z.string().trim().default(''),
    pdfPath: z.string().trim().default(''),
    sheet: z.string().trim().default(''),
    columns: z.object({
      publication: z.string().min(1).default('公开(公告)号'),
      application: z.string().min(1).default('申请号'),
      title: z.string().min(1).default('标题(中文)'),
      date: z.string().min(1).default('公开(公告)日'),
      grant: z.string().default('授权公告号'),
      grantDate: z.string().default('授权公告日'),
      appDate: z.string().default('申请日'),
      appType: z.string().default('专利类型'),
      appCountry: z.string().default('申请国家'),
      priorityInfo: z.string().default('优先权信息'),
      priorityNumber: z.string().default('优先权号'),
      priorityDate: z.string().default('优先权日'),
      priorityCountry: z.string().default('优先权国别'),
      applicantAddress: z.string().default('申请人地址(原始)'),
      applicantCountry: z.string().default('申请人国家/地区'),
      applicantProvince: z.string().default('申请人省市代码'),
      applicantCity: z.string().default('中国申请人地市'),
      applicantCounty: z.string().default('中国申请人区县'),
      agency: z.string().default('代理机构'),
      agent: z.string().default('代理人'),
      examiner: z.string().default('审查员'),
      assignee: z.string().default('当前权利人')
        .transform((label) => label.trim() === '受让人' ? '当前权利人' : label),
      assigneeAddress: z.string().default('当前专利权人地址')
        .transform((label) => label.trim() === '受让人地址' ? '当前专利权人地址' : label),
      citation: z.string().default('引证专利'),
      claimCount: z.string().default('权利要求数量'),
      independentCount: z.string().default('独立权利要求数量'),
      abstract: z.string().default('摘要(中文)'),
      applicant: z.string().default('申请人'),
      inventor: z.string().default('发明人'),
      ipc: z.string().default('IPC'),
    }),
    descriptionKey: z.string().min(1).default('公开号'),
    descriptionText: z.string().min(1).default('说明书'),
    claimsKey: z.string().min(1).default('公开号'),
    claimsText: z.string().min(1).default('权利要求'),
    limit: z.number().int().min(0).max(1000000).default(0),
    cleanupApplications: z.boolean().default(true),
    ocr: z.boolean().default(true),
    noDrawingNumbers: z
      .array(z.string().regex(/^CN\d{7,12}[ABCUY]\d?$/))
      .default([]),
  })
  .superRefine((config, context) => {
    const needed =
      config.stage === 'all'
        ? ['excelPath', 'descriptionPath', 'claimsPath', 'pdfPath']
        : config.stage === 'metadata'
          ? ['excelPath']
          : config.stage === 'images'
            ? ['pdfPath']
            : []
    for (const key of needed)
      if (!config[key as 'excelPath'].trim())
        context.addIssue({
          code: 'custom',
          path: [key],
          message: '请填写本阶段来源路径',
        })
    if (
      config.stage === 'text' &&
      !config.descriptionPath &&
      !config.claimsPath
    )
      context.addIssue({
        code: 'custom',
        path: ['descriptionPath'],
        message: '请至少填写一种正文来源',
      })
  })
export type ImportConfig = z.infer<typeof configSchema>
export type SavedImportConfig = ImportConfig & {
  // Older previews and queued jobs retain the date scope they were created with.
  beforeDate?: string
}
export interface ImportRecord {
  publication: string
  application: string
  kind: string
  date: string
  title: string
  abstract: string
  applicant: string
  inventor: string
  ipc: string
  grant: string
  grantDate: string
  extra?: {
    patent?: Record<string, unknown>
    applicant?: Record<string, string>[]
    agent?: Record<string, string>[]
    examiner?: Record<string, string>[]
    assignee?: Record<string, string>[]
    citation?: Record<string, string>[]
  }
  description: string
  claims: string
  raw: Record<string, unknown>
  source: string
  pdfManifest?: string
  _cacheEnd?: boolean
  metadataPending?: boolean
  pendingMapping?: boolean
  imageTargetId?: string | null
  status: 'ready' | 'blocked'
  reasons: string[]
}
export interface JobSummary {
  total: number
  ready: number
  blocked: number
  imported: number
  pendingMapping?: number
  skipped: number
  failed: number
  removedApplications: number
}
export interface HistoryJob {
  id: string
  mode: 'preview' | 'import'
  status:
    | 'pending'
    | 'processing'
    | 'cancelling'
    | 'cancelled'
    | 'completed'
    | 'failed'
  createdAt: string
  updatedAt: string
  message: string
  processed: number
  streamImages?: boolean
  config: SavedImportConfig
  summary: JobSummary
  sample: ImportRecord[]
  pid?: number
  cancellationSupported?: boolean
  internalValidation?: boolean
  resumeAvailable?: boolean
  scannedRows?: number
  candidateTotal?: number
  preparationProgress?: {
    phase: 'source' | 'match' | 'body'
    completed: number
    total: number
    rows?: number
  }
  matchingOutputBytes?: number
  previewId?: string
  previewExpiresAt?: number
}
export const emptySummary = (): JobSummary => ({
  total: 0,
  ready: 0,
  blocked: 0,
  imported: 0,
  skipped: 0,
  failed: 0,
  removedApplications: 0,
})
export function announcementBatch(date: string, kind: string) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !/^[ABCUY]\d?$/.test(kind) ||
    Number.isNaN(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    throw new Error('公告日期或种类码无效')
  const prefix = kind.startsWith('A')
    ? 'CN-PA-TXTS-10-A'
    : /^[BC]/.test(kind)
      ? 'CN-PA-TXTS-10-B'
      : 'CN-PA-TXTS-20-U'
  return `${prefix}-${date.replaceAll('-', '')}`
}
