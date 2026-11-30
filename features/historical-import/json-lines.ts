// JSON strings may contain U+2028/U+2029. Only LF separates JSONL records.
export async function* parseJsonLines(source: AsyncIterable<string>) {
  let pending = ''
  let lineNumber = 0
  const parse = (line: string) => {
    lineNumber++
    try {
      return JSON.parse(line)
    } catch {
      throw new Error(`预览数据第 ${lineNumber} 行格式错误，请重新生成预览`)
    }
  }
  for await (const chunk of source) {
    pending += chunk
    let start = 0
    let end: number
    while ((end = pending.indexOf('\n', start)) !== -1) {
      yield parse(pending.slice(start, end))
      start = end + 1
    }
    pending = pending.slice(start)
  }
  if (pending) yield parse(pending)
}
