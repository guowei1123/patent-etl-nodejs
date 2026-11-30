import { NextResponse } from 'next/server'
import { getDashboardStats, initializeDatabase, testConnection } from '@/lib/db'
import { isFtpConfigured } from '@/lib/ftp-client'
import { isOssConfigured } from '@/lib/oss-client'
export async function GET() {
  try {
    const connection = await testConnection()
    if (!connection.success)
      return NextResponse.json(
        {
          success: false,
          error: '数据库连接失败，请检查数据库服务后刷新。',
          data: null,
        },
        { status: 503 },
      )
    await initializeDatabase()
    const stats = await getDashboardStats()
    return NextResponse.json({
      success: true,
      warning: [
        stats.total_applicants,
        stats.total_inventors,
        stats.total_citations,
      ].some((v) => v === null)
        ? '部分关联统计暂不可用，请接回承载表空间的 E 盘；下方核心统计为实际查询结果。'
        : undefined,
      data: {
        ...stats,
        database_connected: true,
        ftp_configured: isFtpConfigured(),
        oss_configured: isOssConfigured(),
      },
    })
  } catch (error) {
    console.error('获取统计数据失败:', error)
    const missing = (error as { code?: string })?.code === '58P01'
    return NextResponse.json(
      {
        success: false,
        error: missing
          ? '数据库存储文件不可访问，请接回承载表空间的 E 盘并确认原盘符，再刷新。当前无法确认统计数量，请勿重复导入或删除批次。'
          : '统计查询失败，请检查数据库状态后刷新。当前无法确认数据数量。',
        data: null,
      },
      { status: 503 },
    )
  }
}
