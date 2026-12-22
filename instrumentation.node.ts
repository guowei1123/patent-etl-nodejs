async function initializeAutoSync(): Promise<void> {
  try {
    const { initializeDatabase, isDbConfigured } = await import('@/lib/db')
    if (!isDbConfigured()) return
    await initializeDatabase()
    const { startInlineScheduler } = await import('@/lib/etl/inline-scheduler')
    startInlineScheduler()
  } catch (error) {
    console.error('自动同步调度器初始化失败:', error)
  }
}

async function warmupClassificationVectors(): Promise<void> {
  try {
    const { warmupClassificationVectorIndex } = await import(
      '@/lib/redis-classification-vectors'
    )
    const started = Date.now()
    const result = await warmupClassificationVectorIndex('ipc')
    if (result.warmed) {
      console.log(
        `[semantic] IPC 向量索引预热完成：${result.count} 条，用时 ${Date.now() - started}ms`,
      )
    } else {
      console.log(`[semantic] IPC 向量索引未预热：${result.reason}`)
    }
  } catch (error) {
    console.error('IPC 向量索引预热失败:', error)
  }
}

export function registerNode(): void {
  if (process.env.NEXT_PHASE === 'phase-production-build') return

  // Next.js 会等待 register 完成后才处理请求。数据库初始化可能被锁等待，
  // 因此让自动调度器在后台完成初始化，避免阻塞整个 Web 服务。
  void initializeAutoSync()
  // 向量索引冷加载约 20 秒，同样放到后台，避免首个语义查询长时间等待。
  void warmupClassificationVectors()
}
