import { appendFileSync, openSync, closeSync } from 'node:fs'
import path from 'node:path'
import { Transform } from 'node:stream'

const elapsed = (ms) =>
  [
    Math.floor(ms / 3600000),
    Math.floor(ms / 60000) % 60,
    Math.floor(ms / 1000) % 60,
  ]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')

export function transferMeter() {
  let bytes = 0,
    last = Date.now(),
    previous = 0
  // 二进制协议用数据库进度视图报告行数，不能按换行字节计数。
  const stream = new Transform({
    transform(chunk, encoding, done) {
      bytes += chunk.length
      done(null, chunk)
    },
  })
  return {
    stream,
    detail() {
      const now = Date.now()
      const rate =
        ((bytes - previous) * 1000) / Math.max(1, now - last) / 1048576
      previous = bytes
      last = now
      return (
        '本段已传输 ' +
        (bytes / 1048576).toFixed(1) +
        ' MiB，近期 ' +
        rate.toFixed(2) +
        ' MiB/s，暂存未提交'
      )
    },
  }
}

export function progressReporter(directory, observe) {
  let fd,
    timer,
    stage,
    since,
    detail,
    busy = false
  const start = Date.now()
  const file = path.join(directory, 'merge-progress-' + start + '.log')
  function log(msg) {
    const line =
      '[' +
      new Date().toLocaleString('zh-CN', { hour12: false }) +
      ' | 累计 ' +
      elapsed(Date.now() - start) +
      '] ' +
      msg
    console.log(line)
    if (fd !== undefined) {
      try {
        appendFileSync(fd, line + '\r\n')
      } catch {
        close()
        console.warn('无法继续写入进度日志，请查看控制台')
      }
    }
  }
  function close() {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* 日志异常不影响合并 */
      }
      fd = undefined
    }
  }
  try {
    fd = openSync(file, 'wx')
    log('进度日志 ' + file)
  } catch {
    console.warn('进度日志创建失败，仅显示控制台进度')
  }
  function step(label, info) {
    clearInterval(timer)
    stage = label
    since = Date.now()
    detail = info
    log(label)
    if (!label || label.startsWith('等待确认')) return
    timer = setInterval(async () => {
      if (busy) return
      busy = true
      let state = ''
      try {
        state = await observe?.()
      } catch {
        state = '数据库监测暂不可用'
      } finally {
        busy = false
      }
      if (stage !== label) return
      log(
        [label, '本步 ' + elapsed(Date.now() - since), detail?.(), state]
          .filter(Boolean)
          .join(' | '),
      )
    }, 10000)
    timer.unref()
  }
  return {
    step,
    log,
    stop() {
      stage = null
      clearInterval(timer)
      close()
    },
  }
}
