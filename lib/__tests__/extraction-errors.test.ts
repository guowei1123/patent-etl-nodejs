import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { EventEmitter } from 'events'
import { Readable } from 'stream'
import yauzl from 'yauzl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { extractFiles, extractZip } from '../file-processor'

let directory: string
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'extraction-errors-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(directory, { recursive: true, force: true })
})

function archive(source: () => Readable, openError?: Error) {
  let entries = 0
  const zip = Object.assign(new EventEmitter(), {
    readEntry: vi.fn(() =>
      queueMicrotask(() => {
        if (entries++ === 0) zip.emit('entry', { fileName: 'inner.zip' })
        else zip.emit('end')
      }),
    ),
    close: vi.fn(),
    openReadStream: vi.fn((_entry, callback) => {
      callback(openError ?? null, openError ? undefined : source())
    }),
  })
  vi.spyOn(yauzl, 'open').mockImplementation((...args: unknown[]) => {
    const callback = args[args.length - 1] as (
      error: Error | null,
      zip: yauzl.ZipFile,
    ) => void
    queueMicrotask(() => callback(null, zip as unknown as yauzl.ZipFile))
  })
  return zip
}

describe('ZIP extraction error handling', () => {
  it('times out even when opening the archive never calls back', async () => {
    vi.spyOn(yauzl, 'open').mockImplementation(() => {})
    const progress = vi.fn()
    await expect(
      extractZip('outer.zip', directory, undefined, {
        idleTimeoutMs: 60,
        onProgress: progress,
      }),
    ).rejects.toThrow(/正在打开.*长时间没有写入/)
  })

  it('extracts a real ZIP without treating yauzl auto-close as a failure', async () => {
    const name = Buffer.from('inner.zip')
    const content = Buffer.from('hello')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(0x3610a686, 14)
    local.writeUInt32LE(content.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(0x3610a686, 16)
    central.writeUInt32LE(content.length, 20)
    central.writeUInt32LE(content.length, 24)
    central.writeUInt16LE(name.length, 28)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(1, 8)
    end.writeUInt16LE(1, 10)
    end.writeUInt32LE(central.length + name.length, 12)
    end.writeUInt32LE(local.length + name.length + content.length, 16)
    const file = path.join(directory, 'outer.zip')
    fs.writeFileSync(
      file,
      Buffer.concat([local, name, content, central, name, end]),
    )
    const files = await extractZip(file, path.join(directory, 'extracted'))
    expect(fs.readFileSync(files[0], 'utf8')).toBe('hello')
  })

  it('waits for the output to finish before reporting a successful entry', async () => {
    archive(() => Readable.from([Buffer.from('complete contents')]))
    const files = await extractZip('outer.zip', directory)
    expect(files).toEqual([path.join(directory, 'inner.zip')])
    expect(fs.readFileSync(files[0], 'utf8')).toBe('complete contents')
  })

  it('rejects entry-open errors rather than silently skipping files', async () => {
    const zip = archive(
      () => Readable.from([]),
      new Error('invalid local header'),
    )
    await expect(extractZip('outer.zip', directory)).rejects.toThrow(
      'invalid local header',
    )
    expect(zip.readEntry).toHaveBeenCalledTimes(1)
    expect(zip.close).toHaveBeenCalledOnce()
  })

  it('handles a read/decompression error without leaving the promise pending', async () => {
    archive(
      () =>
        new Readable({
          read() {
            this.destroy(new Error('corrupt deflate data'))
          },
        }),
    )
    await expect(extractZip('outer.zip', directory)).rejects.toThrow(
      'corrupt deflate data',
    )
  })

  it('propagates disk write failures and preserves the reason through extractFiles', async () => {
    fs.mkdirSync(path.join(directory, 'inner.zip'))
    const zip = archive(() => Readable.from([Buffer.from('data')]))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(extractFiles(['outer.zip'], directory)).rejects.toThrow(
      /EISDIR|EPERM|EACCES/,
    )
    expect(zip.readEntry).toHaveBeenCalledTimes(1)
  })

  it('stops an entry that produces no output and reports the stalled filename', async () => {
    const source = new Readable({ read() {} })
    const zip = archive(() => source)
    await expect(
      extractZip('outer.zip', directory, undefined, {
        idleTimeoutMs: 40,
      }),
    ).rejects.toThrow(/inner.zip.*长时间没有写入/)
    expect(source.destroyed).toBe(true)
    expect(zip.close).toHaveBeenCalledOnce()
  })
})
