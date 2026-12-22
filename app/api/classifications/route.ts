import { NextRequest, NextResponse } from 'next/server'
import {
  getClassificationList,
  getClassificationSemanticList,
  getClassificationTree,
  initializeDatabase,
} from '@/lib/db'
import { isRedisClassificationsConfigured } from '@/lib/redis-classifications'
import { isEmbeddingConfigured } from '@/lib/embedding'
import type { ClassificationSearchMode, ClassificationType } from '@/types'

function parsePositiveInt(value: string | null, fallback: number): number {
  const parsed = Number.parseInt(value || '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function isClassificationType(
  value: string | null,
): value is ClassificationType {
  return value === 'ipc' || value === 'cpc'
}

function getClassificationSearchMode(
  value: string | null,
): ClassificationSearchMode {
  return value === 'semantic' ? 'semantic' : 'keyword'
}

/** 去掉错误信息中可能出现的凭据，避免通过接口外泄。 */
function redactSensitive(message: string): string {
  return message
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//***:***@')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    .slice(0, 300)
}

export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams
    const type = searchParams.get('type')

    if (!isClassificationType(type)) {
      return NextResponse.json(
        {
          success: false,
          error: '分类类型必须是 ipc 或 cpc',
        },
        { status: 400 },
      )
    }

    const page = parsePositiveInt(searchParams.get('page'), 1)
    const limit = Math.min(parsePositiveInt(searchParams.get('limit'), 20), 100)
    const q = searchParams.get('q')?.trim() || undefined
    const view = searchParams.get('view')
    const mode = getClassificationSearchMode(searchParams.get('mode'))
    const parent = searchParams.get('parent')?.trim() || null

    if (mode === 'semantic') {
      if (type === 'cpc') {
        return NextResponse.json(
          {
            success: false,
            error: '语义搜索当前仅支持 IPC，请先生成 CPC 向量后再使用',
          },
          { status: 400 },
        )
      }

      if (!q) {
        return NextResponse.json(
          {
            success: false,
            error: '语义搜索需要输入技术描述或关键词',
          },
          { status: 400 },
        )
      }

      const semanticLimit = Math.min(
        parsePositiveInt(searchParams.get('limit'), 20),
        50,
      )

      // 向量存放在 Redis 时不初始化 PostgreSQL，避免数据库迁移语句阻塞请求
      if (isRedisClassificationsConfigured()) {
        const { getClassificationVectorSearchAvailability } = await import(
          '@/lib/redis-classification-vectors'
        )
        const availability = await getClassificationVectorSearchAvailability(type)
        if (!availability.available) {
          return NextResponse.json(
            {
              success: false,
              error: availability.reason || '语义搜索当前不可用',
            },
            { status: 400 },
          )
        }

        const result = await getClassificationSemanticList(
          { type, q },
          semanticLimit,
        )

        return NextResponse.json({
          success: true,
          data: result,
        })
      }

      if (!isEmbeddingConfigured()) {
        return NextResponse.json(
          {
            success: false,
            error:
              '未配置 embedding 服务（缺少 OPENAI_EMBEDDING_MODEL），无法使用语义搜索',
          },
          { status: 400 },
        )
      }

      await initializeDatabase()

      const result = await getClassificationSemanticList(
        { type, q },
        semanticLimit,
      )

      return NextResponse.json({
        success: true,
        data: result,
      })
    }

    // IPC/CPC 关键词搜索走 Redis 时不需要初始化 PostgreSQL
    const skipPgInit =
      isRedisClassificationsConfigured() && mode !== 'semantic'

    if (!skipPgInit) {
      await initializeDatabase()
    }

    if (view === 'tree') {
      const treeLimit = Math.min(
        parsePositiveInt(searchParams.get('limit'), 100),
        200,
      )
      const result = await getClassificationTree({ type, q }, parent, treeLimit)

      return NextResponse.json({
        success: true,
        data: result,
      })
    }

    const result = await getClassificationList({ type, q }, page, limit)

    return NextResponse.json({
      success: true,
      data: result,
    })
  } catch (error) {
    console.error('查询分类字典失败:', error)

    // 语义检索失败多来自 embedding 服务或向量数据，返回具体原因便于排查
    const isSemantic = request.nextUrl.searchParams.get('mode') === 'semantic'
    const message = error instanceof Error ? error.message : ''

    return NextResponse.json(
      {
        success: false,
        error: isSemantic
          ? `语义检索失败：${redactSensitive(message) || '未知错误'}`
          : '分类字典查询失败，请检查数据库连接后重试',
      },
      { status: 500 },
    )
  }
}
