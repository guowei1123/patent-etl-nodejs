import { describe, expect, it, vi } from 'vitest'
import type pg from 'pg'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { execFileSync } from 'node:child_process'
import { publishImages } from '../images'
import type { PdfManifest } from '../pdf/historical-pdf'

function mockAssets() {
  return vi.fn(async (sql: string, args: string[]) => ({
    rows: sql.startsWith('INSERT INTO cnipa.image_asset')
      ? JSON.parse(args[0]).map((row: { index: number }) => ({ ...row, id: 'asset-' + row.index }))
      : [],
  }))
}

async function fixture(differentSize = false) {
  const svg =
    '<svg width="200" height="200"><rect width="200" height="200" fill="white"/><rect x="30" y="40" width="120" height="100" stroke="black" fill="none" stroke-width="4"/><path d="M30 40 L150 140" stroke="black" stroke-width="4"/></svg>'
  const drawing = await sharp(Buffer.from(svg)).png().toBuffer()
  const abstract = differentSize
    ? await sharp(drawing).resize(140, 140).png().toBuffer()
    : drawing
  const contents = [abstract, drawing]
  const manifest: PdfManifest = {
    version: 'pdf-figures-v2',
    batch: 'HISTORY',
    patent_number: 'CN1577321B',
    pdf_hash: 'a'.repeat(64),
    source: 'fixture',
    images: contents.map((content, index) => ({
      file_name: `CN1577321B_${index === 0 ? 'abstract' : 'drawing'}_001.png`,
      page: index + 1,
      width: 200,
      height: 200,
      content_hash: createHash('sha256').update(content).digest('hex'),
      image_role: index === 0 ? 'abstract' : 'drawing',
      figure_label: '图1',
    })),
  }
  return { manifest, contents }
}
describe('复用摘要附图匹配器', () => {
  it('JPG 资产、MinIO 上传和两个用途关联使用相同的 JPEG 类型', async () => {
    const { manifest, contents } = await fixture()
    const jpg = await sharp(contents[0]).jpeg({ quality: 95 }).toBuffer()
    manifest.jpeg_quality = 95
    for (const image of manifest.images) {
      image.file_name = image.file_name.replace('.png', '.jpg')
      image.content_hash = createHash('sha256').update(jpg).digest('hex')
    }
    const query = mockAssets()
    const upload = vi.fn()
    await publishImages({ query } as unknown as pg.PoolClient, 'patent', 'batch',
      manifest, [jpg, jpg], upload, 'job')
    expect(upload).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledWith(expect.stringMatching(/\.jpg$/), jpg, 'image/jpeg')
    const asset = query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO cnipa.image_asset'))!
    expect(JSON.parse(asset[1][0])[0].content_type).toBe('image/jpeg')
    const links = query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO cnipa.patent_image'))!
    expect(JSON.parse(links[1][1])).toMatchObject([
      { content_type: 'image/jpeg', image_role: 'abstract' },
      { content_type: 'image/jpeg', image_role: 'drawing' },
    ])
  })

  it('每件专利最多并发上传八张图，并等待最后一组完成', async () => {
    const { manifest } = await fixture()
    const contents = Array.from({ length: 10 }, (_, i) => Buffer.from([i]))
    manifest.images = contents.map((content, i) => ({
      ...manifest.images[1],
      file_name: `CN1577321B_drawing_${String(i + 1).padStart(3, '0')}.png`,
      content_hash: createHash('sha256').update(content).digest('hex'),
    }))
    const query = mockAssets()
    let active = 0
    let peak = 0
    const upload = vi.fn(async () => {
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
    })
    await publishImages({ query } as unknown as pg.PoolClient, 'patent',
      'HIST-20080101-B', manifest, contents, upload, 'job')
    expect(upload).toHaveBeenCalledTimes(10)
    expect(query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO cnipa.image_asset'))).toHaveLength(1)
    expect(query.mock.calls.filter(([sql]) => sql.includes('pg_advisory_xact_lock'))).toHaveLength(2)
    expect(peak).toBe(8)
    expect(active).toBe(0)
  })

  it('相同摘要与说明书图只上传一个对象，保留两个用途关联', async () => {
    const { manifest, contents } = await fixture()
    const query = mockAssets()
    const upload = vi.fn()
    await publishImages(
      { query } as unknown as pg.PoolClient,
      'patent',
      'HIST-20080101-B',
      manifest,
      contents,
      upload,
      'job',
    )
    expect(upload).toHaveBeenCalledTimes(1)
    const links = query.mock.calls.filter(([sql]) =>
      sql.startsWith('INSERT INTO cnipa.patent_image'),
    )
    expect(links).toHaveLength(1)
    const values = JSON.parse(links[0][1][1])
    expect(values[0].asset_id).toBe(values[1].asset_id)
    expect(values[0].oss_key).toBe(values[1].oss_key)
    expect(values.map((row: { image_role: string }) => row.image_role)).toEqual(['abstract', 'drawing'])
    expect(String(upload.mock.calls[0][0])).toBe(
      `patents/HIST-20080101-B/1577321/${manifest.images[1].file_name}`,
    )
  })
  it('正文表格保留用途，不伪装为附图或用于摘要视觉匹配', async () => {
    const { manifest, contents } = await fixture()
    manifest.images[1].image_role = 'table'
    manifest.images[1].file_name = 'CN1577321B_table_001.png'
    const query = mockAssets()
    await publishImages(
      { query } as unknown as pg.PoolClient,
      'patent',
      'batch',
      manifest,
      contents,
      vi.fn(),
      'job',
    )
    const calls = query.mock.calls as unknown as Array<[string, unknown[]]>
    expect(
      calls
        .filter(([sql]) => sql.startsWith('INSERT INTO cnipa.patent_image'))
        .flatMap(([, args]) => JSON.parse(String(args[1])).map((row: { image_role: string }) => row.image_role)),
    ).toEqual(['abstract', 'table'])
  })
  it('不同尺寸的同图通过现有结构匹配算法复用说明书图', async () => {
    const { manifest, contents } = await fixture(true)
    // The shared matcher's dynamic Sharp loader must run in the actual Node worker runtime.
    const script = `import { readFileSync } from 'node:fs'; import { imageAssetPlan } from './features/historical-import/images.ts';
      const input=JSON.parse(readFileSync(0,'utf8')); const plan=await imageAssetPlan(input.manifest,input.contents.map(c=>Buffer.from(c,'base64')));
      process.stdout.write(JSON.stringify(plan));`
    const plan = JSON.parse(
      execFileSync(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '-e', script],
        {
          input: JSON.stringify({
            manifest,
            contents: contents.map((c) => c.toString('base64')),
          }),
          windowsHide: true,
          encoding: 'utf8',
          timeout: 15000,
        },
      ),
    )
    expect(plan[0].canonical).toBe(1)
    expect(plan[0].method).toBe('hash-top5-binary-structure')
  })
  it('数据库已有相同 SHA 图片时无需再次上传', async () => {
    const { manifest, contents } = await fixture()
    const query = vi.fn(async (sql: string) => ({
      rows: sql.startsWith('SELECT a.id,a.oss_key')
        ? [{ id: 'existing', oss_key: 'patents/existing.png', content_hash: manifest.images[0].content_hash, size: contents[0].length }]
        : [],
      rowCount: 0,
    }))
    const upload = vi.fn()
    await publishImages(
      { query } as unknown as pg.PoolClient,
      'patent',
      'HIST-20080101-B',
      manifest,
      contents,
      upload,
      'job',
    )
    expect(upload).not.toHaveBeenCalled()
    expect(
      query.mock.calls.some(([sql]) =>
        sql.startsWith('INSERT INTO cnipa.image_asset'),
      ),
    ).toBe(false)
  })
  it('上传失败前不删除原有图片关联', async () => {
    const { manifest, contents } = await fixture()
    const query = mockAssets()
    await expect(
      publishImages(
        { query } as unknown as pg.PoolClient,
        'patent',
        'batch',
        manifest,
        contents,
        vi.fn().mockRejectedValue(new Error('failed')),
        'job',
      ),
    ).rejects.toThrow('failed')
    expect(
      (query.mock.calls as unknown as Array<[string]>).some(([sql]) =>
        sql.startsWith('DELETE'),
      ),
    ).toBe(false)
  })

  it('回滚后只复用对象存储中核验通过的上传记录', async () => {
    const { manifest, contents } = await fixture()
    const directory = await mkdtemp(path.join(tmpdir(), 'history-checkpoint-'))
    try {
      const read = vi.fn(async () => ({ content: contents[1] }))
      const upload = vi.fn()
      const run = () => publishImages({ query: mockAssets() } as unknown as pg.PoolClient,
        null, 'batch', manifest, contents, upload, 'job', { directory, read })
      await run()
      expect(read).not.toHaveBeenCalled()
      await run()
      expect(upload).toHaveBeenCalledTimes(1)
      read.mockResolvedValueOnce({ content: Buffer.from('changed') })
      await expect(run()).rejects.toThrow('图片内容发生变化')
      expect(upload).toHaveBeenCalledTimes(1)
      read.mockRejectedValueOnce(Object.assign(new Error(), { code: 'NoSuchKey' }))
      await run()
      expect(upload).toHaveBeenCalledTimes(2)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('同名文件编码改变时核验原图，只复用像素完全一致的旧资产', async () => {
    const { manifest, contents } = await fixture()
    const original = await sharp(contents[1]).png({ compressionLevel: 0 }).toBuffer()
    expect(original.equals(contents[1])).toBe(false)
    const key = 'patents/batch/1577321/' + manifest.images[1].file_name
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes('WHERE oss_key=ANY') ? [{
        id: 'old', oss_key: key, size: original.length,
        content_hash: createHash('sha256').update(original).digest('hex'),
      }] : [],
    }))
    const upload = vi.fn()
    const read = vi.fn(async () => ({ content: original }))
    const run = () => publishImages({ query } as unknown as pg.PoolClient, 'patent',
      'batch', manifest, contents, upload, 'job', { directory: tmpdir(), read })
    await run()
    expect(read).toHaveBeenCalledWith(key)
    contents[1] = await sharp(original).negate().png().toBuffer()
    contents[0] = contents[1]
    for (const image of manifest.images)
      image.content_hash = createHash('sha256').update(contents[1]).digest('hex')
    await expect(run()).rejects.toThrow('同名图片已有不同内容')
    expect(upload).not.toHaveBeenCalled()
  })

  it('同一简化路径存在不同内容时不覆盖对象', async () => {
    const { manifest, contents } = await fixture()
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes('WHERE oss_key=ANY')
        ? [{ id: 'conflict', oss_key: 'patents/batch/1577321/' + manifest.images[1].file_name, content_hash: 'old' }]
        : [],
    }))
    const upload = vi.fn()
    await expect(publishImages({ query } as unknown as pg.PoolClient, 'patent', 'batch', manifest, contents, upload, 'job')).rejects.toThrow('同名图片已有不同内容')
    expect(upload).not.toHaveBeenCalled()
  })
})
