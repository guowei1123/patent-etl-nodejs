import { createOpenAI } from '@ai-sdk/openai'

function normalizeRequiredEnv(value: string | undefined, message: string): string {
  const normalized = value?.trim()
  if (!normalized) throw new Error(message)
  return normalized
}

export function createOpenAICompatibleProvider() {
  const apiKey = normalizeRequiredEnv(
    process.env.OPENAI_API_KEY,
    '缺少 OPENAI_API_KEY 配置，无法调用 OpenAI 兼容服务',
  )
  const baseURL = process.env.OPENAI_BASE_URL?.trim()

  return createOpenAI({
    apiKey,
    baseURL: baseURL || undefined,
  })
}

export function getChatModel(model = process.env.OPENAI_CHAT_MODEL) {
  const modelName = normalizeRequiredEnv(
    model,
    '缺少 OPENAI_CHAT_MODEL 配置，无法生成检索式',
  )

  return createOpenAICompatibleProvider().chat(modelName)
}

/**
 * embedding 专用 provider。
 * 优先使用 OPENAI_EMBEDDING_API_KEY / OPENAI_EMBEDDING_BASE_URL，
 * 未配置时回退到对话用的 OPENAI_API_KEY / OPENAI_BASE_URL。
 */
export function createEmbeddingProvider() {
  const apiKey = normalizeRequiredEnv(
    process.env.OPENAI_EMBEDDING_API_KEY?.trim() ||
      process.env.OPENAI_API_KEY?.trim(),
    '缺少 embedding API Key 配置（OPENAI_EMBEDDING_API_KEY 或 OPENAI_API_KEY），无法生成向量',
  )
  const baseURL =
    process.env.OPENAI_EMBEDDING_BASE_URL?.trim() ||
    process.env.OPENAI_BASE_URL?.trim()

  return createOpenAI({
    apiKey,
    baseURL: baseURL || undefined,
  })
}

export function getEmbeddingModelProvider(model: string) {
  return createEmbeddingProvider().embedding(model)
}
