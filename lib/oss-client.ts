import OSS from 'ali-oss'
import * as path from 'path'
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'

function isMinioStorage(): boolean {
  return process.env.OBJECT_STORAGE_TYPE === 'minio'
}

export function isOssConfigured(): boolean {
  if (isMinioStorage()) {
    return !!(
      process.env.MINIO_ENDPOINT &&
      process.env.MINIO_ACCESS_KEY &&
      process.env.MINIO_SECRET_KEY &&
      process.env.MINIO_BUCKET_NAME
    )
  }
  return !!(
    process.env.CNIPA_OSS_ACCESS_KEY_ID &&
    process.env.CNIPA_OSS_ACCESS_KEY_SECRET &&
    process.env.CNIPA_OSS_BUCKET_NAME
  )
}

function createOssClient(): OSS {
  return new OSS({
    accessKeyId: process.env.CNIPA_OSS_ACCESS_KEY_ID!,
    accessKeySecret: process.env.CNIPA_OSS_ACCESS_KEY_SECRET!,
    bucket: process.env.CNIPA_OSS_BUCKET_NAME!,
    region: process.env.CNIPA_OSS_REGION || 'cn-shenzhen',
    endpoint: process.env.CNIPA_OSS_ENDPOINT,
  })
}

export function minioEndpointForKey(ossKey = ''): string {
  const historical = ossKey.startsWith('patents/history/')
    || /^patents\/[^/]+\/\d{7,12}\/(?:摘要|说明书)-[^/]+\.png$/u.test(ossKey)
  return (historical && process.env.MINIO_HISTORY_ENDPOINT)
    || process.env.MINIO_ENDPOINT || 'http://localhost:9000'
}

async function createMinioClient(ossKey = '') {
  const { Client } = await import('minio')
  const rawEndpoint = minioEndpointForKey(ossKey)
  const url = new URL(rawEndpoint.includes('://') ? rawEndpoint : `http://${rawEndpoint}`)
  return new Client({
    endPoint: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 9000)),
    useSSL: url.protocol === 'https:',
    accessKey: process.env.MINIO_ACCESS_KEY || 'minioadmin',
    secretKey: process.env.MINIO_SECRET_KEY || 'minioadmin',
  })
}

function getBucketName(): string {
  return isMinioStorage()
    ? process.env.MINIO_BUCKET_NAME || 'patent-images'
    : process.env.CNIPA_OSS_BUCKET_NAME || ''
}

// Keep the region cache for repeated signed HEADs. The SDK's statObject retry
// wrapper drops the x-minio-error-desc header on HTTP 500.
const signingClients=new Map<string,ReturnType<typeof createMinioClient>>()
export async function repairMinioRequest(key:string,method:'HEAD'|'GET') {
  if(!isMinioStorage() || !isOssConfigured()) throw new Error('MinIO 未配置')
  const endpoint=minioEndpointForKey(key)
  if(!signingClients.has(endpoint)) signingClients.set(endpoint,createMinioClient(key))
  const client=await signingClients.get(endpoint)!
  const url=await withTimeout(client.presignedUrl(method,getBucketName(),key,90),15000,'对象存储签名超时')
  const signal=AbortSignal.timeout(method==='HEAD'?15000:60000)
  try {
    return await fetch(url,{method,signal,redirect:'error',cache:'no-store'})
  } catch(error) {
    if(signal.aborted) throw new Error(method==='HEAD'?'对象存储检查超时':'对象存储回读超时')
    const code=(error as {cause?:{code?:string}}).cause?.code
    throw new Error('对象存储连接失败'+(code?' '+code:''))
  }
}

// Only trust the drive reported by the running, authenticated server. Never
// derive a delete target from the historical import directory alone.
export async function localRepairDrive(key:string) {
  if(!isMinioStorage() || !isOssConfigured()) throw new Error('本地 MinIO 未配置')
  const raw=minioEndpointForKey(key)
  const url=new URL(raw.includes('://')?raw:'http://'+raw)
  if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname) || url.username || url.password)
    throw new Error('仅允许本机 MinIO 直接清理损坏附图')
  const bucket=getBucketName()
  const client=await createMinioClient(key)
  const info=await withTimeout((async()=>{
    const response=await client.makeRequestAsync({
      method:'GET',bucketName:'minio',objectName:'admin/v3/info',
    },'',[200],process.env.MINIO_REGION||'us-east-1')
    return JSON.parse((await streamToBuffer(response)).toString('utf8'))
  })(),15000,'MinIO 数据盘核验超时')
  const drives=info.servers?.[0]?.drives
  if(info.servers?.length!==1 || drives?.length!==1 || !info.deploymentID || !drives[0].endpoint)
    throw new Error('无法确认 MinIO 为单机单盘，禁止直接清理')
  const versioning=await withTimeout(client.getBucketVersioning(bucket),15000,'MinIO 版本设置核验超时')
  if(versioning?.Status || (typeof versioning==='string' && versioning!==''))
    throw new Error('版本控制桶禁止直接清理损坏附图')
  return {root:String(drives[0].endpoint),deploymentId:String(info.deploymentID),bucket}
}

export type ImageStorageOptions = { originalPath?: boolean }

export function storageObjectKey(ossKey: string, options?: ImageStorageOptions): string {
  return !options?.originalPath && process.env.PATENT_D_IMPORT_ROOT ? `d-import/${ossKey}` : ossKey
}

function getImageUploadTimeoutMs(): number {
  const value = parseInt(process.env.IMAGE_UPLOAD_TIMEOUT_MS || '60000', 10)
  return Number.isFinite(value) && value > 0 ? value : 60000
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

export function buildPatentImageKey(
  batchCode: string,
  docNumber: string,
  fileName: string,
): string {
  const safeBatchCode = batchCode.replace(/[^A-Za-z0-9._-]/g, '_')
  const safeDocNumber = docNumber.replace(/[^A-Za-z0-9._-]/g, '_')
  const safeFileName = path.basename(fileName).replace(/[^A-Za-z0-9._-]/g, '_')
  return `patents/${safeBatchCode}/${safeDocNumber}/${safeFileName}`
}

export async function putPatentImage(
  ossKey: string,
  content: Buffer,
  contentType: string,
  options?: ImageStorageOptions,
): Promise<void> {
  if (!isOssConfigured()) {
    throw new Error('OSS 配置未设置，无法存储专利附图')
  }

  const timeoutMs = getImageUploadTimeoutMs()
  if (isMinioStorage()) {
    const client = await createMinioClient(ossKey)
    await withTimeout(
      client.putObject(getBucketName(), storageObjectKey(ossKey, options), content, content.length, {
        'Content-Type': contentType,
        'Cache-Control': 'private, max-age=86400',
      }),
      timeoutMs,
      `MinIO 图片上传超时: ${ossKey}`,
    )
    return
  }

  const client = createOssClient()
  await withTimeout(
    client.put(storageObjectKey(ossKey, options), content, {
      timeout: timeoutMs,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'private, max-age=86400',
      },
    }),
    timeoutMs,
    `OSS 图片上传超时: ${ossKey}`,
  )
}

export async function removePatentImage(ossKey: string, options?: ImageStorageOptions): Promise<void> {
  if (!isOssConfigured()) throw new Error('对象存储未配置')
  if (isMinioStorage()) {
    const client = await createMinioClient(ossKey)
    await client.removeObject(getBucketName(), storageObjectKey(ossKey, options))
  } else {
    const client = createOssClient() as unknown as { delete(key: string): Promise<unknown> }
    await client.delete(storageObjectKey(ossKey, options))
  }
}

export async function patentImageExists(ossKey: string, options?: ImageStorageOptions): Promise<boolean> {
  if (!isOssConfigured()) {
    throw new Error('OSS 配置未设置，无法检查专利附图')
  }

  if (isMinioStorage()) {
    const client = await createMinioClient(ossKey)
    // The SDK filters signal out of setRequestOptions. Isolate this check so
    // cancellation destroys only its own sockets.
    const Agent = /^https:\/\//i.test(minioEndpointForKey(ossKey)) ? HttpsAgent : HttpAgent
    const agent = new Agent()
    client.setRequestOptions({agent})
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        client.statObject(getBucketName(), storageObjectKey(ossKey, options)),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            reject(new Error('对象存储检查超时，请检查存储服务'))
          }, 15000)
        }),
      ])
      return true
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error as { code?: string }).code === 'NotFound') {
        return false
      }
      throw error
    } finally {
      if (timeout) clearTimeout(timeout)
      agent.destroy()
    }
  }

  const client = createOssClient()
  try {
    await client.head(storageObjectKey(ossKey, options), { timeout: getImageUploadTimeoutMs() })
    return true
  } catch (error) {
    if (
      error instanceof Error &&
      'status' in error &&
      (error as { status?: number }).status === 404
    ) {
      return false
    }
    throw error
  }
}

function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    stream.on('end', () => resolve(Buffer.concat(chunks)))
    stream.on('error', reject)
  })
}

export async function getPatentImage(ossKey: string, options?: ImageStorageOptions): Promise<{
  content: Buffer
  contentType: string
}> {
  if (!isOssConfigured()) {
    throw new Error('OSS 配置未设置，无法读取专利附图')
  }

  if (isMinioStorage()) {
    const client = await createMinioClient(ossKey)
    const [stat, stream] = await Promise.all([
      client.statObject(getBucketName(), storageObjectKey(ossKey, options)),
      client.getObject(getBucketName(), storageObjectKey(ossKey, options)),
    ])
    return {
      content: await streamToBuffer(stream),
      contentType: String(stat.metaData?.['content-type'] || stat.metaData?.['Content-Type'] || 'image/jpeg'),
    }
  }

  const client = createOssClient()
  const result = await client.get(storageObjectKey(ossKey, options))
  const rawContentType = result.res?.headers?.['content-type']
  const contentType = Array.isArray(rawContentType)
    ? rawContentType[0]
    : rawContentType
  return {
    content: result.content,
    contentType: contentType || 'image/jpeg',
  }
}

export async function testOssConnection(): Promise<{
  success: boolean
  error?: string
}> {
  try {
    if (isMinioStorage()) {
      const client = await createMinioClient()
      await client.bucketExists(getBucketName())
    } else {
      const client = createOssClient()
      await client.list({ 'max-keys': 1 })
    }
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }
  }
}
