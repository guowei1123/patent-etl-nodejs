'use client'

import { useState } from 'react'
import Image from 'next/image'
import useSWR from 'swr'
import { toast } from 'sonner'
import { Archive, LoaderCircle, Play, ScanSearch, Square } from 'lucide-react'
import { AppShell } from '@/components/layout/app-shell'
import { Header } from '@/components/layout/header'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Field,
  FieldLabel,
  FieldDescription,
  FieldGroup,
  FieldSet,
  FieldLegend,
} from '@/components/ui/field'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Progress } from '@/components/ui/progress'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Empty,
  EmptyHeader,
  EmptyTitle,
  EmptyDescription,
} from '@/components/ui/empty'
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from '@/components/ui/table'
import { configSchema, type ImportConfig, type HistoryJob } from './model'

const initial: ImportConfig = {
  ...configSchema.parse({
    stage: 'metadata',
    excelPath: '_',
    descriptionPath: '_',
    claimsPath: '_',
    pdfPath: 'F:/历史数据/PDF文件-发明申请（第二部分）',
    columns: {},
  }),
  excelPath: '',
  descriptionPath: '',
  claimsPath: '',
}

const fetcher = async (url: string) => {
  const response = await fetch(url)
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || '读取任务失败，请刷新重试')
  return body
}

function imageRoleLabel(role?: string) {
  return (
    (
      {
        abstract: '摘要附图',
        drawing: '说明书附图',
        body_figure: '正文插图',
        table: '正文表格',
        formula: '正文公式',
      } as Record<string, string>
    )[role || 'drawing'] || '正文插图'
  )
}
const labels = {
  pending: '待处理',
  processing: '处理中',
  cancelling: '取消中',
  cancelled: '已取消',
  completed: '已完成',
  failed: '失败',
}
function jobStatusLabel(job: HistoryJob) {
  if (job.mode === 'import') {
    if (job.status === 'cancelling') return '正在停止'
    if (job.status === 'cancelled') return '已停止'
  }
  return labels[job.status]
}
const stageLabels = {
  metadata: '基础信息',
  text: '正文',
  images: '附图',
  all: '旧版全量',
}
const number = new Intl.NumberFormat('zh-CN')
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short',
  timeStyle: 'short',
})

export default function HistoricalImportPage() {
  const [config, setConfig] = useState<ImportConfig>(initial)
  const [separateTextSources, setSeparateTextSources] = useState(false)
  const sharedTextSource = config.stage === 'text' && !separateTextSources
  function loadConfig(saved: ImportConfig) {
    setConfig({ ...saved, columns: configSchema.shape.columns.parse(saved.columns) })
    setSeparateTextSources(
      saved.descriptionPath !== saved.claimsPath ||
        saved.descriptionKey !== saved.claimsKey,
    )
  }
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [inspection, setInspection] = useState<Record<
    string,
    { fileCount: number; samples: Array<{ file: string; columns: string[] }> }
  > | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [imagePreview, setImagePreview] = useState<{
    jobId: string
    publication: string
    uniqueImages: number
    images: Array<{
      file_name: string
      page: number
      width: number
      height: number
      image_role?: string
      figure_label?: string
      canonical: string
    }>
  } | null>(null)
  const [cleanup, setCleanup] = useState<{
    jobId: string
    keys: string[]
  } | null>(null)
  const {
    data,
    error: loadError,
    isLoading,
    mutate,
  } = useSWR<{ data: HistoryJob[] }>('/api/historical-import', fetcher, {
    refreshInterval: 3000,
  })
  const jobs = data?.data || []
  const activeJobs = jobs.filter((item) =>
    ['pending', 'processing', 'cancelling'].includes(item.status),
  )
  const job =
    jobs.find((item) => item.id === selected) || activeJobs[0] || jobs[0]
  const active = activeJobs.length > 0
  const preparation = job?.preparationProgress
  const preparationUnit =
    preparation?.phase === 'match' ? '个公开号' : '个 Parquet 读取项'
  const progressTotal = preparation?.total ?? job?.candidateTotal ?? 0
  const progressDone = preparation?.completed ?? job?.processed ?? 0
  async function showImages(publication: string) {
    if (!job) return
    setBusy('images')
    try {
      const response = await fetch(
        `/api/historical-import?id=${job.id}&publication=${publication}`,
      )
      const body = await response.json()
      if (!response.ok) throw new Error(body.error)
      setImagePreview({ ...body.data, jobId: job.id })
    } catch {
      toast.error('无法预览附图，请检查提取结果或重新生成预览')
    } finally {
      setBusy(null)
    }
  }

  async function act(action: 'inspect' | 'preview' | 'import') {
    if (
      !(
        document.getElementById('history-form') as HTMLFormElement
      ).reportValidity()
    )
      return
    setBusy(action)
    setError('')
    try {
      const response = await fetch('/api/historical-import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          config,
          previewId:
            action === 'import' &&
            config.stage === 'metadata' &&
            job?.mode === 'preview' &&
            job.status === 'completed'
              ? job.id
              : undefined,
        }),
      })
      const body = await response.json()
      if (!response.ok)
        throw new Error(body.error || '操作失败，请检查配置后重试')
      if (action === 'inspect') {
        setInspection(body.data)
        toast.success('来源字段已读取，请核对列名映射')
      } else {
        setSelected(body.data.id)
        if (action === 'preview') loadConfig(body.data.config)
        await mutate()
        toast.success(
          action === 'preview' ? '预览任务已创建' : '导入任务已创建',
        )
      }
    } catch (caught) {
      const message =
        caught instanceof Error ? caught.message : '操作失败，请重试'
      setError(message)
      toast.error(message)
    } finally {
      setBusy(null)
    }
  }
  async function cancelTask(jobId: string, mode: HistoryJob['mode']) {
    const actionLabel = mode === 'import' ? '停止' : '取消'
    setBusy('cancel')
    try {
      const response = await fetch('/api/historical-import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel', jobId }),
      })
      const body = await response.json()
      if (!response.ok)
        throw new Error(body.error || `${actionLabel}失败，请重试`)
      await mutate()
      toast.success(
        ['cancelled', 'completed', 'failed'].includes(body.data.status)
          ? '任务已结束'
          : mode === 'import'
            ? '正在停止并保存进度'
            : '正在取消预览',
      )
    } catch (caught) {
      toast.error(
        caught instanceof Error ? caught.message : `${actionLabel}失败，请重试`,
      )
    } finally {
      setBusy(null)
    }
  }
  async function resumeTask(jobId: string) {
    setBusy('resume')
    try {
      const response = await fetch('/api/historical-import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resume', jobId }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error || '恢复失败，请刷新后重试')
      setSelected(body.data.id)
      await mutate()
      toast.success('已从保存进度继续导入')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '恢复失败，请重试')
    } finally {
      setBusy(null)
    }
  }
  async function previewCleanup(jobId: string) {
    setBusy('cleanup-preview')
    try {
      const body = await fetcher(
        `/api/historical-import?id=${jobId}&cleanup=true`,
      )
      if (!body.data.length) toast.info('没有可清理的无引用图片')
      else setCleanup({ jobId, keys: body.data })
    } catch {
      toast.error('无法读取清理清单，请检查数据库连接')
    } finally {
      setBusy(null)
    }
  }
  async function runCleanup() {
    if (!cleanup) return
    setBusy('cleanup')
    try {
      const response = await fetch('/api/historical-import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'cleanup',
          jobId: cleanup.jobId,
          keys: cleanup.keys,
        }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error)
      toast.success(`已清理 ${body.data} 个无引用图片对象`)
      setCleanup(null)
    } catch (caught) {
      toast.error(
        caught instanceof Error ? caught.message : '清理失败，请重新预览',
      )
    } finally {
      setBusy(null)
    }
  }
  const paths: Array<
    [
      keyof Pick<
        ImportConfig,
        'excelPath' | 'descriptionPath' | 'claimsPath' | 'pdfPath'
      >,
      string,
      string,
    ]
  > = [
    ['excelPath', '基础信息 Excel', '填写 .xlsx 文件或包含 Excel 的目录'],
    ['descriptionPath', '说明书 Parquet', '填写 .parquet 文件或目录'],
    ['claimsPath', '权利要求 Parquet', '填写 .parquet 文件或目录'],
    ['pdfPath', '附图 PDF', '填写 PDF、TAR、ZIP 文件或目录'],
  ]
  const visiblePaths = paths.filter(
    ([key]) =>
      config.stage === 'all' ||
      (config.stage === 'metadata'
        ? key === 'excelPath'
        : config.stage === 'images'
          ? key === 'pdfPath'
          : key === 'descriptionPath' ||
            (!sharedTextSource && key === 'claimsPath')),
  )
  const mapping: Array<[keyof ImportConfig['columns'], string]> = [
    ['publication', '公开（公告）号'],
    ['application', '申请号'],
    ['title', '中文名称'],
    ['date', '公开（公告）日'],
    ['grant', '授权公告号'],
    ['grantDate', '授权公告日'],
    ['appDate', '申请日'],
    ['appType', '专利类型'],
    ['appCountry', '申请国家'],
    ['priorityInfo', '优先权信息'],
    ['priorityNumber', '优先权号'],
    ['priorityDate', '优先权日'],
    ['priorityCountry', '优先权国别'],
    ['applicantAddress', '申请人地址(原始)'],
    ['applicantCountry', '申请人国家/地区'],
    ['applicantProvince', '申请人省市代码'],
    ['applicantCity', '中国申请人地市'],
    ['applicantCounty', '中国申请人区县'],
    ['agency', '代理机构'],
    ['agent', '代理人'],
    ['examiner', '审查员'],
    ['assignee', '当前权利人'],
    ['assigneeAddress', '当前专利权人地址'],
    ['citation', '引证专利'],
    ['claimCount', '权利要求数量'],
    ['independentCount', '独立权利要求数量'],
    ['abstract', '中文摘要'],
    ['applicant', '申请人'],
    ['inventor', '发明人'],
    ['ipc', 'IPC'],
  ]
  return (
    <AppShell>
      <Header
        title="历史数据导入"
        description="分阶段导入基础信息、正文与附图，按公开号补齐数据库"
        onRefresh={() => mutate()}
      />
      <main className="flex min-w-0 flex-col gap-6 p-6">
        <Alert>
          <Archive aria-hidden="true" />
          <AlertTitle>授权版本优先</AlertTitle>
          <AlertDescription>
            基础信息、正文与附图可分次导入，正文也可单独补入说明书或权利要求。按完整公开号匹配，授权资料全部补齐后才替换申请记录。原始
            Excel、Parquet 和压缩包不会自动删除。
          </AlertDescription>
        </Alert>
        {(error || loadError) && (
          <Alert variant="destructive">
            <AlertTitle>需要处理</AlertTitle>
            <AlertDescription>{error || loadError.message}</AlertDescription>
          </Alert>
        )}
        {active && (
          <Alert>
            <LoaderCircle aria-hidden="true" />
            <AlertTitle>有任务正在运行</AlertTitle>
            <AlertDescription>
              <p>新建任务前，请等待运行中的任务结束，或查看该任务并停止。</p>
              {activeJobs.map((running) => (
                <div
                  key={running.id}
                  className="flex min-w-0 flex-wrap items-center gap-2"
                >
                  <span className="min-w-0 break-words">
                    {running.mode === 'preview' ? '预览任务' : '导入任务'} ·{' '}
                    {dateFormat.format(new Date(running.createdAt))} ·{' '}
                    {labels[running.status]}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setSelected(running.id)}
                  >
                    查看运行任务
                  </Button>
                </div>
              ))}
            </AlertDescription>
          </Alert>
        )}
        <form
          id="history-form"
          onSubmit={(event) => {
            event.preventDefault()
            void act('preview')
          }}
          className="bg-card flex flex-col gap-6 rounded-lg border p-5"
        >
          <FieldSet>
            <FieldLegend>导入阶段</FieldLegend>
            <RadioGroup
              value={config.stage}
              onValueChange={(stage: ImportConfig['stage']) => {
                setConfig({ ...config, stage })
                setInspection(null)
              }}
              className="grid gap-3 sm:grid-cols-3"
            >
              {(
                [
                  ['metadata', '基础信息'],
                  ['text', '说明书与权利要求'],
                  ['images', '附图提取与导入'],
                ] as const
              ).map(([value, label]) => (
                <Field key={value} orientation="horizontal">
                  <RadioGroupItem id={`stage-${value}`} value={value} />
                  <FieldLabel htmlFor={`stage-${value}`}>{label}</FieldLabel>
                </Field>
              ))}
            </RadioGroup>
            <FieldDescription>
              三类数据可任意顺序导入，以完整公开号建立或补齐同一条记录。每件文献独立事务，失败记录可重试。
            </FieldDescription>
          </FieldSet>
          <FieldSet>
            <FieldLegend>数据来源</FieldLegend>
            <FieldDescription>
              {config.stage === 'images'
                ? '按完整公开号一次匹配本批专利。未匹配的附图先暂存，主表到位后再关联。'
                : config.stage === 'text'
                  ? '同一份 Parquet 可同时导入说明书和权利要求。按完整公开号建立或更新记录。'
                  : '路径指运行本工作台的服务器本机路径。目录中的文件会递归读取，Excel 默认使用第一个工作表。'}
            </FieldDescription>
            <FieldGroup className="grid gap-4 lg:grid-cols-2">
              {config.stage === 'text' && (
                <Field orientation="horizontal">
                  <Checkbox
                    id="separate-text-sources"
                    checked={separateTextSources}
                    onCheckedChange={(checked) => {
                      setSeparateTextSources(checked === true)
                      if (checked !== true) {
                        const useDescription = !!config.descriptionPath
                        const source = useDescription
                          ? config.descriptionPath
                          : config.claimsPath
                        const key = useDescription
                          ? config.descriptionKey
                          : config.claimsKey
                        setConfig({
                          ...config,
                          descriptionPath: source,
                          claimsPath: source,
                          descriptionKey: key,
                          claimsKey: key,
                        })
                      }
                    }}
                  />
                  <FieldLabel htmlFor="separate-text-sources">
                    单独指定说明书或权利要求来源
                  </FieldLabel>
                </Field>
              )}
              {visiblePaths.map(([key, label, placeholder]) => (
                <Field key={key}>
                  <FieldLabel htmlFor={key}>
                    {sharedTextSource ? '说明书与权利要求 Parquet' : label}
                  </FieldLabel>
                  <Input
                    id={key}
                    required={config.stage !== 'text' || sharedTextSource}
                    value={config[key]}
                    placeholder={placeholder}
                    onChange={(event) =>
                      setConfig(
                        sharedTextSource
                          ? {
                              ...config,
                              descriptionPath: event.target.value,
                              claimsPath: event.target.value,
                            }
                          : { ...config, [key]: event.target.value },
                      )
                    }
                  />
                </Field>
              ))}
            </FieldGroup>
          </FieldSet>
          <details className="rounded-lg border p-4">
            <summary className="cursor-pointer font-medium focus-visible:outline-offset-4">
              列名映射与处理范围
            </summary>
            <div className="mt-4 flex flex-col gap-5">
              {['metadata', 'all'].includes(config.stage) && (
                <FieldSet>
                  <FieldLegend>Excel 列名</FieldLegend>
                  <FieldDescription>
                    申请日与公告日分别导入。缺少申请国家时从申请号前缀识别。缺列不清空已有数据，法律状态仅保留在来源记录中。
                  </FieldDescription>
                  <FieldGroup className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                    {mapping.map(([key, label]) => (
                      <Field key={key}>
                        <FieldLabel htmlFor={`column-${key}`}>
                          {label}
                        </FieldLabel>
                        <Input
                          id={`column-${key}`}
                          value={config.columns[key]}
                          onChange={(event) =>
                            setConfig({
                              ...config,
                              columns: {
                                ...config.columns,
                                [key]: event.target.value,
                              },
                            })
                          }
                        />
                      </Field>
                    ))}
                  </FieldGroup>
                </FieldSet>
              )}
              <FieldGroup className="grid gap-4 sm:grid-cols-2">
                {(
                  [
                    ['descriptionKey', '说明书公开号列'],
                    ['descriptionText', '说明书正文列'],
                    ['claimsKey', '权利要求公开号列'],
                    ['claimsText', '权利要求正文列'],
                    ['sheet', 'Excel 工作表名称（可选）'],
                  ] as const
                )
                  .filter(
                    ([key]) =>
                      !(sharedTextSource && key === 'claimsKey') &&
                      (config.stage === 'all' ||
                        (key === 'sheet'
                          ? config.stage === 'metadata'
                          : config.stage === 'text')),
                  )
                  .map(([key, label]) => (
                    <Field key={key}>
                      <FieldLabel htmlFor={key}>
                        {sharedTextSource && key === 'descriptionKey'
                          ? '公开号列'
                          : label}
                      </FieldLabel>
                      <Input
                        id={key}
                        value={config[key]}
                        onChange={(event) =>
                          setConfig(
                            sharedTextSource && key === 'descriptionKey'
                              ? {
                                  ...config,
                                  descriptionKey: event.target.value,
                                  claimsKey: event.target.value,
                                }
                              : { ...config, [key]: event.target.value },
                          )
                        }
                      />
                    </Field>
                  ))}
                <Field>
                  <FieldLabel htmlFor="limit">候选处理数量</FieldLabel>
                  <Input
                    id="limit"
                    type="number"
                    min={0}
                    max={1000000}
                    required
                    value={config.limit}
                    onChange={(event) =>
                      setConfig({
                        ...config,
                        limit: Number(event.target.value),
                      })
                    }
                  />
                  <FieldDescription>
                    默认处理全部符合筛选条件的候选文献（0）。可填写正整数限制本次处理数量。
                  </FieldDescription>
                </Field>
                {['images', 'all'].includes(config.stage) && (
                  <Field>
                    <FieldLabel htmlFor="noDrawingNumbers">
                      已确认无附图的公开号
                    </FieldLabel>
                    <Textarea
                      id="noDrawingNumbers"
                      placeholder="每行一项，例如 CN123456789B"
                      value={config.noDrawingNumbers.join('\n')}
                      onChange={(event) =>
                        setConfig({
                          ...config,
                          noDrawingNumbers: event.target.value
                            .split(/\s+/)
                            .filter(Boolean),
                        })
                      }
                    />
                    <FieldDescription>
                      仅填写人工确认无附图的文献，其他文献缺少附图时不会入库。
                    </FieldDescription>
                  </Field>
                )}
              </FieldGroup>
            </div>
          </details>
          <FieldGroup className="gap-3">
            {['images', 'all'].includes(config.stage) && (
              <Field orientation="horizontal">
                <Checkbox
                  id="ocr"
                  checked={config.ocr}
                  onCheckedChange={(checked) =>
                    setConfig({ ...config, ocr: checked === true })
                  }
                />
                <FieldLabel htmlFor="ocr">
                  扫描 PDF 使用 OCR 识别附图页
                </FieldLabel>
              </Field>
            )}
            <Field orientation="horizontal">
              <Checkbox
                id="cleanupApplications"
                checked={config.cleanupApplications}
                onCheckedChange={(checked) =>
                  setConfig({
                    ...config,
                    cleanupApplications: checked === true,
                  })
                }
              />
              <FieldLabel htmlFor="cleanupApplications">
                授权数据完整入库后删除同申请的申请记录
              </FieldLabel>
            </Field>
            <FieldDescription>
              申请号、基础信息和授权正文、附图齐备后执行清理；不删除来源文件。无引用图片对象会进入清理清单。
            </FieldDescription>
          </FieldGroup>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button
              type="button"
              variant="outline"
              disabled={!!busy || active}
              onClick={() => act('inspect')}
            >
              {busy === 'inspect' ? (
                <LoaderCircle
                  data-icon="inline-start"
                  className="animate-spin motion-reduce:animate-none"
                />
              ) : (
                <ScanSearch data-icon="inline-start" />
              )}
              {config.stage === 'images' ? '检查压缩包' : '检查来源字段'}
            </Button>
            <Button type="submit" disabled={!!busy || active}>
              {busy === 'preview' && (
                <LoaderCircle
                  data-icon="inline-start"
                  className="animate-spin motion-reduce:animate-none"
                />
              )}
              生成导入预览
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!!busy || active}
              onClick={() => act('import')}
            >
              {busy === 'import' ? (
                <LoaderCircle
                  data-icon="inline-start"
                  className="animate-spin motion-reduce:animate-none"
                />
              ) : (
                <Play data-icon="inline-start" />
              )}
              开始导入
            </Button>
          </div>
          <p className="text-muted-foreground text-sm">
            可先生成预览检查数据，也可按当前配置直接开始导入。导入时会校验数据，只写入当前阶段，不清空其他阶段已有内容。
          </p>
        </form>
        {inspection && (
          <section className="flex flex-col gap-3 rounded-lg border p-5">
            <h2 className="font-medium">来源字段检查</h2>
            {Object.entries(inspection).map(([key, source]) => (
              <details key={key}>
                <summary className="cursor-pointer text-sm focus-visible:outline-offset-4">
                  {key === 'textPath'
                    ? '说明书与权利要求 Parquet'
                    : paths.find(([name]) => name === key)?.[1]}{' '}
                  · {number.format(source.fileCount)} 个文件
                </summary>
                {source.samples.map((file) => (
                  <div
                    key={file.file}
                    className="mt-2 flex min-w-0 flex-col gap-2 text-sm"
                  >
                    <p className="break-words" translate="no">
                      {file.file}
                    </p>
                    <p className="text-muted-foreground break-words">
                      {file.columns.join('、')}
                    </p>
                  </div>
                ))}
              </details>
            ))}
          </section>
        )}
        <section className="flex min-w-0 flex-col gap-4" aria-live="polite">
          <h2 className="font-medium">任务进度与预览</h2>
          {isLoading ? (
            <Skeleton className="h-32 w-full" />
          ) : !job ? (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>尚未创建历史导入任务</EmptyTitle>
                <EmptyDescription>
                  填写来源路径后开始导入，也可先生成预览检查数据。
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <>
              <div className="bg-card flex flex-col gap-3 rounded-lg border p-5">
                <div className="flex flex-wrap items-center gap-3">
                  <Badge
                    variant={
                      job.status === 'failed' ? 'destructive' : 'secondary'
                    }
                  >
                    {jobStatusLabel(job)}
                  </Badge>
                  <span className="text-sm">
                    {job.mode === 'preview' ? '预览任务' : '导入任务'}·{' '}
                    {stageLabels[job.config.stage || 'all']}
                  </span>
                  <span className="text-muted-foreground text-xs">
                    {dateFormat.format(new Date(job.createdAt))}
                  </span>
                  {['pending', 'processing', 'cancelling'].includes(
                    job.status,
                  ) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!!busy || job.status === 'cancelling'}
                      onClick={() => cancelTask(job.id, job.mode)}
                    >
                      {busy === 'cancel' || job.status === 'cancelling' ? (
                        <LoaderCircle
                          data-icon="inline-start"
                          className="animate-spin motion-reduce:animate-none"
                        />
                      ) : (
                        <Square data-icon="inline-start" />
                      )}
                      {job.mode === 'import'
                        ? job.status === 'cancelling'
                          ? '正在停止…'
                          : '停止导入'
                        : job.status === 'cancelling'
                          ? '取消中…'
                          : '取消预览'}
                    </Button>
                  )}
                </div>
                <p className="text-sm break-words" aria-live="polite">
                  {job.message}
                </p>
                {preparation && (
                  <p className="text-muted-foreground text-sm tabular-nums">
                    已处理 {number.format(preparation.completed)}
                    {preparation.total > 0 &&
                      ` / ${number.format(preparation.total)}`}{' '}
                    {preparationUnit}
                    {preparation.rows !== undefined &&
                      ` · 已读取 ${number.format(preparation.rows)} 行正文`}
                  </p>
                )}
                {!preparation && job.matchingOutputBytes !== undefined && (
                  <p className="text-muted-foreground text-sm tabular-nums">
                    已生成{' '}
                    {number.format(
                      Math.round((job.matchingOutputBytes / 1024 / 1024) * 10) /
                        10,
                    )}{' '}
                    MB 匹配结果
                  </p>
                )}
                {!preparation && progressTotal > 0 && (
                  <p className="text-muted-foreground text-sm tabular-nums">
                    已处理 {number.format(progressDone)} /{' '}
                    {number.format(progressTotal)} 件候选文献
                  </p>
                )}
                {(progressTotal > 0 || job.status === 'completed') && (
                  <Progress
                    value={
                      job.status === 'completed'
                        ? 100
                        : Math.min((progressDone / progressTotal) * 100, 100)
                    }
                    aria-label={
                      preparation ? '当前准备步骤进度' : '候选文献处理进度'
                    }
                  />
                )}
                <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                  {(
                    [
                      ['候选文献', job.candidateTotal ?? job.summary.total],
                      ['可导入', job.summary.ready],
                      ['待补齐', job.summary.blocked],
                      ['已导入', job.summary.imported],
                      ['附图待关联', job.summary.pendingMapping ?? 0],
                      ['已跳过', job.summary.skipped],
                      ['入库失败', job.summary.failed],
                      ['已清理申请记录', job.summary.removedApplications],
                    ] as const
                  ).map(([label, value]) => (
                    <div key={label}>
                      <p className="text-muted-foreground">{label}</p>
                      <p className="font-medium tabular-nums">
                        {number.format(value)}
                      </p>
                    </div>
                  ))}
                </div>
                <p
                  className="text-muted-foreground text-xs break-words"
                  translate="no"
                >
                  结果目录：data/historical-import/{job.id}
                </p>
                {['completed', 'failed', 'cancelled'].includes(job.status) && (
                  <div className="flex flex-wrap gap-2">
                    {job.resumeAvailable &&
                      ['failed', 'cancelled'].includes(job.status) && (
                        <Button
                          disabled={!!busy || active}
                          size="sm"
                          onClick={() => resumeTask(job.id)}
                        >
                          <Play data-icon="inline-start" />
                          继续导入
                        </Button>
                      )}
                    <Button asChild variant="outline" size="sm">
                      <a
                        href={`/api/historical-import?id=${job.id}&report=results.jsonl`}
                      >
                        下载校验结果
                      </a>
                    </Button>
                    <Button asChild variant="outline" size="sm">
                      <a
                        href={`/api/historical-import?id=${job.id}&report=source-errors.jsonl`}
                      >
                        下载来源异常
                      </a>
                    </Button>
                    {job.mode === 'import' && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!!busy}
                        onClick={() => previewCleanup(job.id)}
                      >
                        预览无引用图片清理
                      </Button>
                    )}
                  </div>
                )}
              </div>
              <div className="overflow-x-auto rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>公开号</TableHead>
                      <TableHead>名称</TableHead>
                      <TableHead>公告日期</TableHead>
                      <TableHead>校验结果</TableHead>
                      <TableHead>附图</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {job.sample.map((record) => (
                      <TableRow key={record.publication}>
                        <TableCell className="whitespace-nowrap" translate="no">
                          {record.publication}
                        </TableCell>
                        <TableCell className="max-w-72">
                          <span className="line-clamp-2 break-words">
                            {record.title || '标题待补齐'}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {record.date || '日期待补齐'}
                        </TableCell>
                        <TableCell className="max-w-96">
                          <span className="break-words">
                            {record.pendingMapping ? '附图已暂存，待关联专利' : record.status === 'ready'
                              ? record.metadataPending
                                ? '可导入 · 基础信息待补齐'
                                : '可导入'
                              : record.reasons.join('；')}
                          </span>
                        </TableCell>
                        <TableCell>
                          {record.pdfManifest ? (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={!!busy}
                              onClick={() => showImages(record.publication)}
                            >
                              查看附图
                            </Button>
                          ) : (
                            '—'
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <p className="text-muted-foreground text-xs">
                展示前 30 件候选。完整结果见任务目录中的
                results.jsonl，来源异常见 source-errors.jsonl。
              </p>
            </>
          )}
        </section>
        {jobs.length > 0 && (
          <section className="flex flex-col gap-3">
            <h2 className="font-medium">最近任务</h2>
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>创建时间</TableHead>
                    <TableHead>操作</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead className="text-right">已处理</TableHead>
                    <TableHead>查看</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {jobs.map((item) => (
                    <TableRow key={item.id}>
                      <TableCell className="whitespace-nowrap">
                        {dateFormat.format(new Date(item.createdAt))}
                      </TableCell>
                      <TableCell>
                        {item.mode === 'preview' ? '预览' : '导入'}·{' '}
                        {stageLabels[item.config.stage || 'all']}
                      </TableCell>
                      <TableCell>{jobStatusLabel(item)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {number.format(item.processed)}
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setSelected(item.id)
                            if (item.mode === 'preview') loadConfig(item.config)
                          }}
                        >
                          查看任务
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </section>
        )}
      </main>
      <Dialog
        open={!!imagePreview}
        onOpenChange={(open) => {
          if (!open) setImagePreview(null)
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>附图预览 · {imagePreview?.publication}</DialogTitle>
            <DialogDescription>
              候选 {imagePreview?.images.length || 0} 张，去重后{' '}
              {imagePreview?.uniqueImages || 0}{' '}
              张资源。摘要和说明书用途分别保留；请核对提取区域是否完整。
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 sm:grid-cols-2">
            {imagePreview?.images.map((image) => (
              <figure
                key={image.file_name}
                className="min-w-0 rounded-lg border p-3"
              >
                <Image
                  src={`/api/historical-import?id=${imagePreview.jobId}&publication=${imagePreview.publication}&image=${image.file_name}`}
                  width={image.width}
                  height={image.height}
                  unoptimized
                  alt={`${imageRoleLabel(image.image_role)}，原 PDF 第 ${image.page} 页`}
                  className="h-auto w-full"
                />
                <figcaption className="mt-2 text-sm break-words">
                  {imageRoleLabel(image.image_role)} · 第 {image.page} 页
                  {image.figure_label ? ` · ${image.figure_label}` : ''}
                  <br />
                  {image.canonical !== image.file_name
                    ? `复用 ${image.canonical}`
                    : image.file_name}
                </figcaption>
              </figure>
            ))}
          </div>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!cleanup}
        onOpenChange={(open) => {
          if (!open && busy !== 'cleanup') setCleanup(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>清理无引用图片</DialogTitle>
            <DialogDescription>
              下列 {cleanup?.keys.length || 0}{' '}
              个对象已失去专利引用。确认后永久删除对象及资产记录；执行时会再次检查引用。每次最多清理
              100 个。
            </DialogDescription>
          </DialogHeader>
          <ul
            className="flex max-h-64 flex-col gap-2 overflow-y-auto text-xs"
            translate="no"
          >
            {cleanup?.keys.map((key) => (
              <li key={key} className="break-words">
                {key}
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy === 'cleanup'}
              onClick={() => setCleanup(null)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={busy === 'cleanup'}
              onClick={runCleanup}
            >
              {busy === 'cleanup' && (
                <LoaderCircle
                  data-icon="inline-start"
                  className="animate-spin motion-reduce:animate-none"
                />
              )}
              清理所列图片
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppShell>
  )
}
