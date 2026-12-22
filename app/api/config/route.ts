import { NextResponse } from 'next/server'
import { isDbConfigured } from '@/lib/db'
import { isFtpConfigured } from '@/lib/ftp-client'
import { isOssConfigured } from '@/lib/oss-client'
import { isRedisClassificationsConfigured } from '@/lib/redis-classifications'
import { getClassificationVectorSearchAvailability } from '@/lib/redis-classification-vectors'
import { isEmbeddingConfigured } from '@/lib/embedding'

function parseDataPaths(): {
  invention: string
  invention_application: string
  utility_model: string
} {
  const raw = process.env.CNIPA_FTP_DATA_PATHS || ''
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  return {
    invention: parts[0] || '',
    utility_model: parts[1] || '',
    invention_application: parts[2] || '',
  }
}

function parseRedisUrl(): { host: string; port: string; db: string } {
  const url = process.env.REDIS_URL || ''
  if (!url) return { host: '', port: '', db: '' }
  try {
    const parsed = new URL(url)
    return {
      host: parsed.hostname,
      port: parsed.port || '6379',
      db: parsed.pathname && parsed.pathname.length > 1 ? parsed.pathname.slice(1) : '0',
    }
  } catch {
    return { host: '', port: '', db: '' }
  }
}

export async function GET() {
  const redis = parseRedisUrl()
  let semanticSearch: Awaited<
    ReturnType<typeof getClassificationVectorSearchAvailability>
  > = { available: false, reason: '语义搜索状态获取失败' }

  try {
    semanticSearch = await getClassificationVectorSearchAvailability('ipc')
  } catch (error) {
    semanticSearch = {
      available: false,
      reason: `语义搜索状态获取失败：${error instanceof Error ? error.message : '未知错误'}`,
    }
  }

  return NextResponse.json({
    ftp: {
      configured: isFtpConfigured(),
      host: process.env.CNIPA_FTP_HOST || process.env.FTP_HOST || '',
      port: process.env.CNIPA_FTP_PORT || process.env.FTP_PORT || '21',
      user: process.env.CNIPA_FTP_USER || process.env.FTP_USER || '',
      data_paths: parseDataPaths(),
    },
    oss: {
      configured: isOssConfigured(),
      bucket: process.env.MINIO_BUCKET_NAME || process.env.CNIPA_OSS_BUCKET_NAME || '',
      region: process.env.MINIO_REGION || process.env.CNIPA_OSS_REGION || '',
      endpoint: process.env.MINIO_ENDPOINT || process.env.CNIPA_OSS_ENDPOINT || '',
    },
    database: {
      configured: isDbConfigured(),
      host: process.env.CNIPA_PG_HOST || '',
      port: process.env.CNIPA_PG_PORT || '5432',
      db: process.env.CNIPA_PG_DB || '',
      user: process.env.CNIPA_PG_USER || '',
    },
    redis: {
      configured: isRedisClassificationsConfigured(),
      host: redis.host,
      port: redis.port,
      db: redis.db,
    },
    embedding: {
      configured: isEmbeddingConfigured(),
      model: process.env.OPENAI_EMBEDDING_MODEL || '',
    },
    semantic_search: {
      available: semanticSearch.available,
      reason: semanticSearch.reason || '',
      warning: semanticSearch.warning || '',
      model: semanticSearch.model || '',
      dimensions: semanticSearch.dimensions ?? null,
      vector_count: semanticSearch.vectorCount ?? 0,
      ready_count: semanticSearch.readyCount ?? 0,
      cache_enabled: semanticSearch.cacheEnabled ?? false,
    },
  })
}

