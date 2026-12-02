import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { crc32, deflateRawSync } from 'zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { extractFiles, withPreparedArchiveFiles } from '../file-processor'

let directory: string
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'split-extract-'))
})
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true })
})

// 与源文件一致：绝对路径名、UTF-8 + data descriptor、deflate、跨卷数据。
function fixture(zip64: boolean) {
  const name = Buffer.from('/20260501/20260501-1-001.ZIP')
  const content = Buffer.from('nested zip data '.repeat(100))
  const compressed = deflateRawSync(content)
  const checksum = crc32(content)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x808, 6)
  local.writeUInt16LE(8, 8)
  local.writeUInt16LE(name.length, 26)
  const descriptor = Buffer.alloc(16)
  descriptor.writeUInt32LE(0x08074b50)
  descriptor.writeUInt32LE(checksum, 4)
  descriptor.writeUInt32LE(compressed.length, 8)
  descriptor.writeUInt32LE(content.length, 12)
  const marker = Buffer.from([0x50, 0x4b, 0x07, 0x08])
  const body = Buffer.concat([marker, local, name, compressed, descriptor])
  const splitAt = marker.length + local.length + name.length + 5
  const centralOffset = body.length - splitAt
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x808, 8)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(checksum, 16)
  central.writeUInt32LE(compressed.length, 20)
  central.writeUInt32LE(content.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt32LE(4, 42)
  const cd = Buffer.concat([central, name])
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 4)
  end.writeUInt16LE(1, 6)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(zip64 ? 0xffffffff : cd.length, 12)
  end.writeUInt32LE(zip64 ? 0xffffffff : centralOffset, 16)
  const tail: Buffer[] = []
  if (zip64) {
    const record = Buffer.alloc(56)
    record.writeUInt32LE(0x06064b50)
    record.writeBigUInt64LE(BigInt(44), 4)
    record.writeUInt16LE(45, 12)
    record.writeUInt16LE(45, 14)
    record.writeUInt32LE(1, 16)
    record.writeUInt32LE(1, 20)
    record.writeBigUInt64LE(BigInt(1), 24)
    record.writeBigUInt64LE(BigInt(1), 32)
    record.writeBigUInt64LE(BigInt(cd.length), 40)
    record.writeBigUInt64LE(BigInt(centralOffset), 48)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50)
    locator.writeUInt32LE(1, 4)
    locator.writeBigUInt64LE(BigInt(centralOffset + cd.length), 8)
    locator.writeUInt32LE(2, 16)
    tail.push(record, locator)
  }
  fs.writeFileSync(path.join(directory, 'batch.z01'), body.subarray(0, splitAt))
  fs.writeFileSync(
    path.join(directory, 'batch.zip'),
    Buffer.concat([body.subarray(splitAt), cd, ...tail, end]),
  )
  return content
}

describe('split archive end-to-end extraction', () => {
  it('rejects a malformed central directory before rewriting the merged file', async () => {
    fixture(false)
    const main = path.join(directory, 'batch.zip')
    const data = fs.readFileSync(main)
    const offset = data.readUInt32LE(data.length - 22 + 16)
    data.writeUInt32LE(0, offset)
    fs.writeFileSync(main, data)
    await expect(
      withPreparedArchiveFiles(directory, async () => {}),
    ).rejects.toThrow('中央目录损坏')
  })

  it('rejects a ZIP64 locator pointing outside the source volumes', async () => {
    fixture(true)
    const main = path.join(directory, 'batch.zip')
    const data = fs.readFileSync(main)
    data.writeBigUInt64LE(BigInt('0xffffffffffffffff'), data.length - 22 - 20 + 8)
    fs.writeFileSync(main, data)
    await expect(
      withPreparedArchiveFiles(directory, async () => {}),
    ).rejects.toThrow('ZIP64 结束记录偏移超出文件范围')
  })

  for (const zip64 of [false, true]) {
    it(`merges and extracts a ${zip64 ? 'ZIP64' : 'classic'} split archive`, async () => {
      const expected = fixture(zip64)
      const files = await withPreparedArchiveFiles(directory, (paths) =>
        extractFiles(paths, path.join(directory, 'extracted')),
      )
      expect(files).toHaveLength(1)
      expect(fs.readFileSync(files[0])).toEqual(expected)
      expect(fs.existsSync(path.join(directory, 'batch.merged.zip'))).toBe(
        false,
      )
    })
  }
})
