import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type pg from 'pg'
import { matchPatentAbstractToDrawing } from '../../lib/patent-image-matcher.ts'
import { figureContentType, type PdfManifest } from './pdf/historical-pdf.ts'
import type { putPatentImage } from '../../lib/oss-client.ts'

export async function imageAssetPlan(
  manifest: PdfManifest,
  contents: Buffer[],
) {
  const plan = manifest.images.map((image, index) => ({
    image,
    index,
    canonical: index,
    rotation: 0,
    method: 'sha256',
    score: 1,
  }))
  const hashes = new Map<string, number>()
  for (const item of [...plan].sort(
    (a, b) =>
      Number(a.image.image_role === 'abstract') -
      Number(b.image.image_role === 'abstract'),
  )) {
    const old = hashes.get(item.image.content_hash)
    if (old !== undefined) item.canonical = old
    else hashes.set(item.image.content_hash, item.index)
  }
  const drawings = plan.filter(
    (item) => !item.image.image_role || item.image.image_role === 'drawing',
  )
  for (const item of plan.filter(
    (item) => item.image.image_role === 'abstract',
  )) {
    const match = await matchPatentAbstractToDrawing(
      {
        fileName: item.image.file_name,
        content: contents[item.index],
        contentHash: item.image.content_hash,
      },
      drawings.map((drawing) => ({
        fileName: drawing.image.file_name,
        content: contents[drawing.index],
        contentHash: drawing.image.content_hash,
      })),
    )
    if (match) {
      item.canonical = drawings.find(
        (drawing) => drawing.image.file_name === match.drawingFileName,
      )!.canonical
      item.rotation = match.rotation
      item.method = match.method
      item.score = match.score
    }
  }
  return plan
}


type Asset = { id: string; oss_key: string; content_hash: string; content_type: string; size: number }
type Checkpoint = {
  directory: string
  read: (key: string) => Promise<{ content: Buffer }>
}

async function lockImages(client: pg.PoolClient, keys: string[]) {
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended(k,0))
     FROM unnest($1::text[]) WITH ORDINALITY AS locks(k,ord) ORDER BY ord`,
    [keys.sort()],
  )
}

function sha256(content: Buffer) {
  return createHash('sha256').update(content).digest('hex')
}

// Legacy and adaptive PNGs can have different byte hashes. Never replace a shared object.
async function samePixels(old: Asset, content: Buffer, checkpoint: Checkpoint) {
  const stored = (await checkpoint.read(old.oss_key)).content
  if (sha256(stored) !== old.content_hash) return false
  const { default: sharp } = await import('sharp')
  const decode = (data: Buffer) =>
    sharp(data).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const a = await decode(stored)
  const b = await decode(content)
  return a.info.width === b.info.width && a.info.height === b.info.height && a.data.equals(b.data)
}

async function uploadMissing(
  pending: { key: string; index: number; hash: string }[],
  contents: Buffer[],
  upload: typeof putPatentImage,
  checkpoint?: Checkpoint,
) {
  if (!pending.length) return
  const file = checkpoint && path.join(checkpoint.directory, 'uploads.json')
  let saved: Record<string, string> = {}
  if (file) {
    try {
      const value = JSON.parse(await readFile(file, 'utf8'))
      if (value && typeof value === 'object' && !Array.isArray(value)) saved = value
    } catch (err) {
      if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  for (let i = 0; i < pending.length; i += 8) {
    const group = pending.slice(i, i + 8)
    const results = await Promise.allSettled(group.map(async ({ key, index, hash }) => {
      if (checkpoint && saved[key] === hash) {
        // A local marker alone is insufficient after a rollback or storage change.
        try {
          const remote = await checkpoint.read(key)
          if (sha256(remote.content) === hash) return
          throw new Error('已上传图片内容发生变化，请核对对象存储')
        } catch (error) {
          const e = error as { code?: string; status?: number }
          if (e.status !== 404 && e.code !== 'NoSuchKey' && e.code !== 'NotFound') throw error
        }
      }
      await upload(key, contents[index], figureContentType(key))
      saved[key] = hash
    }))
    if (file) {
      await writeFile(file + '.part', JSON.stringify(saved))
      await rename(file + '.part', file)
    }
    const failed = results.find((item) => item.status === 'rejected')
    if (failed) throw failed.reason
  }
}

export async function publishImages(
  client: pg.PoolClient,
  patentId: string | null,
  batch: string,
  manifest: PdfManifest,
  contents: Buffer[],
  upload: typeof putPatentImage,
  jobId: string,
  checkpoint?: Checkpoint,
) {
  const plan = await imageAssetPlan(manifest, contents)
  const number = manifest.patent_number.replace(/^CN/, '').replace(/[ABCUSY]\d?$/, '')
  const candidates = [...new Set(plan.map((item) => item.canonical))].map((index) => {
    const image = manifest.images[index]
    return {
      index, oss_key: `patents/${batch}/${number}/${image.file_name}`,
      content_type: figureContentType(image.file_name),
      content_hash: image.content_hash, size: contents[index].length,
      width: image.width, height: image.height,
    }
  })
  const hashes = candidates.map((item) => item.content_hash).sort()
  await lockImages(client, hashes.map((hash) => `image:${hash}`))
  const existing = await client.query<Asset>(
    `SELECT a.id,a.oss_key,a.content_hash,a.content_type,a.size FROM unnest($1::text[]) AS h(hash)
     CROSS JOIN LATERAL (
       SELECT id,oss_key,content_hash,content_type,size FROM cnipa.image_asset
       WHERE content_hash=h.hash ORDER BY created_at,id LIMIT 1 FOR UPDATE
     ) a`, [hashes],
  )
  const assets = new Map(existing.rows.map((asset) => [asset.content_hash, asset]))
  const missing = candidates.filter((item) => !assets.has(item.content_hash))
  if (missing.length) {
    await lockImages(client, missing.map((item) => `object:${item.oss_key}`))
    const created = await client.query<Asset>(
      `INSERT INTO cnipa.image_asset(oss_key,content_hash,content_type,size,width,height)
       SELECT oss_key,content_hash,content_type,size,width,height FROM jsonb_to_recordset($1::jsonb)
       AS x(oss_key text,content_hash text,content_type text,size int,width int,height int)
       ON CONFLICT(oss_key) DO NOTHING RETURNING id,oss_key,content_hash,content_type,size`,
      [JSON.stringify(missing)],
    )
    for (const asset of created.rows) assets.set(asset.content_hash, asset)
    const conflicts = missing.filter((item) => !assets.has(item.content_hash))
    if (conflicts.length) {
      const previous = await client.query<Asset>(
        'SELECT id,oss_key,content_hash,content_type,size FROM cnipa.image_asset WHERE oss_key=ANY($1::text[]) FOR UPDATE',
        [conflicts.map((item) => item.oss_key)],
      )
      for (const item of conflicts) {
        const old = previous.rows.find((row) => row.oss_key === item.oss_key)
        if (!old || (old.content_hash !== item.content_hash &&
            !(checkpoint && await samePixels(old, contents[item.index], checkpoint))))
          throw new Error('同名图片已有不同内容，请先清理原导入，避免覆盖共享资产')
        assets.set(item.content_hash, old)
      }
    }
    const inserted = new Set(created.rows.map((asset) => asset.content_hash))
    await uploadMissing(missing.filter((item) => inserted.has(item.content_hash))
      .map((item) => ({ key: item.oss_key, hash: item.content_hash, index: item.index })),
      contents, upload, checkpoint)
  }

  const links = plan.map((item) => {
    const image = manifest.images[item.canonical]
    const asset = assets.get(image.content_hash)!
    return {
      asset_id: asset.id, oss_key: asset.oss_key, size: asset.size, width: image.width, height: image.height,
      content_type: asset.content_type,
      link: {
        file_name: item.image.file_name, is_abstract: item.image.image_role === 'abstract',
        image_role: item.image.image_role || 'drawing', figure_label: item.image.figure_label,
        source_section: 'PDF-history', sort_order: item.index, display_rotation: item.rotation,
        match_method: item.method, match_score: item.score,
        matched_file_name: item.canonical !== item.index ? image.file_name : null,
      },
    }
  })
  await client.query('DELETE FROM cnipa.history_pending_image WHERE publication=$1', [manifest.patent_number])
  if (!patentId) {
    await client.query(
      `INSERT INTO cnipa.history_pending_image(publication,job_id,position,asset_id,link)
       SELECT $1,$2,(link->>'sort_order')::int,asset_id,link
       FROM jsonb_to_recordset($3::jsonb) AS x(asset_id uuid,link jsonb)`,
      [manifest.patent_number, jobId, JSON.stringify(links)],
    )
    return
  }
  // Replacement is transactional: old references stay intact if any upload fails.
  await client.query(
    `INSERT INTO cnipa.history_image_cleanup(oss_key,job_id)
    SELECT DISTINCT COALESCE(a.oss_key,i.oss_key),$2 FROM cnipa.patent_image i LEFT JOIN cnipa.image_asset a ON a.id=i.asset_id
    WHERE i.patent_id=$1 AND i.source_section='PDF-history'
    ON CONFLICT(oss_key) DO UPDATE SET job_id=EXCLUDED.job_id,status='pending'`,
    [patentId, jobId],
  )
  await client.query(
    "DELETE FROM cnipa.patent_image WHERE patent_id=$1 AND source_section='PDF-history'",
    [patentId],
  )
  const seen = new Set<string>()
  const rows = links.flatMap(({ link, ...asset }) => {
    const key = JSON.stringify([asset.asset_id, link.image_role, link.figure_label])
    if (seen.has(key)) return []
    seen.add(key)
    return [{ ...asset, ...link }]
  })
  await client.query(
    `INSERT INTO cnipa.patent_image(patent_id,asset_id,file_name,oss_key,content_type,size,width,height,is_abstract,image_role,figure_label,source_section,sort_order,display_rotation,match_method,match_score,matched_file_name)
     SELECT $1,x.asset_id,x.file_name,x.oss_key,x.content_type,x.size,x.width,x.height,x.is_abstract,x.image_role,x.figure_label,'PDF-history',x.sort_order,x.display_rotation,x.match_method,x.match_score,x.matched_file_name
     FROM jsonb_to_recordset($2::jsonb) AS x(asset_id uuid,file_name text,oss_key text,content_type text,size int,width int,height int,
       is_abstract boolean,image_role text,figure_label text,sort_order int,display_rotation int,
       match_method text,match_score double precision,matched_file_name text)
     WHERE NOT EXISTS (SELECT 1 FROM cnipa.patent_image i WHERE i.patent_id=$1 AND i.asset_id=x.asset_id
       AND i.image_role=x.image_role AND i.figure_label IS NOT DISTINCT FROM x.figure_label)`,
    [patentId, JSON.stringify(rows)],
  )
  const abstract = links.findLast((item) => item.link.is_abstract)
  if (abstract)
    await client.query(
      "UPDATE cnipa.patent SET abstract_fig_key=$2 WHERE id=$1 AND (nullif(abstract_fig_key,'') IS NULL OR NOT EXISTS (SELECT 1 FROM cnipa.patent_image WHERE patent_id=$1 AND is_abstract AND source_section IS DISTINCT FROM 'PDF-history'))",
      [patentId, abstract.oss_key],
    )
}
