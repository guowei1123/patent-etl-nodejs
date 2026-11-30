import { describe, expect, it } from 'vitest'
import { parseJsonLines } from '../json-lines'

async function* chunks(...values: string[]) {
  yield* values
}

describe('历史导入 JSONL 读取', () => {
  it('保留字符串中的 Unicode 分隔符，并支持跨块记录和 CRLF', async () => {
    const first = { publication: 'CN107892286B', raw: 'Zhang\u2028et al.\u2029参考文献' }
    const input = JSON.stringify(first) + '\r\n' + JSON.stringify({ title: '末行' })
    const boundary = input.indexOf('et al.')
    const records = []
    for await (const record of parseJsonLines(chunks(input.slice(0, boundary), input.slice(boundary)))) {
      records.push(record)
    }
    expect(records).toEqual([first, { title: '末行' }])
  })

  it('真实损坏的 JSON 给出准确行号', async () => {
    await expect(async () => {
      for await (const record of parseJsonLines(chunks('{}\n{"bad":\n'))) void record
    }).rejects.toThrow('预览数据第 2 行格式错误，请重新生成预览')
  })
})
