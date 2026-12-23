// 迁移包按完整公开号分组，不携带源库的专利或图片 UUID。
export function exportQuery(hasPending, scope) {
  const pending = hasPending ? `
    SELECT publication, asset_id, link FROM cnipa.history_pending_image` : ''
  if (scope === 'pending' && !hasPending) throw Error('此库尚无待关联表')
  const linked = `
    SELECT 'CN'||regexp_replace(regexp_replace(upper(p.doc_number),'^CN',''),'[ABCUY][0-9]?$','')||p.kind AS publication,
      i.asset_id, to_jsonb(i)-ARRAY['id','asset_id','patent_id','created_at'] AS link
    FROM cnipa.patent_image i JOIN cnipa.patent p ON p.id=i.patent_id
    WHERE coalesce(p.pub_country,'CN')='CN' AND p.kind ~ '^[ABCUY][0-9]?$'
    ${scope === 'history' ? "AND i.source_section='PDF-history'" : ''}`
  const sources = scope === 'pending' ? pending : [linked,pending].filter(Boolean).join(' UNION ALL ')
  return `SELECT publication,jsonb_agg(r.link || (to_jsonb(a)-ARRAY['id','created_at']) ORDER BY a.oss_key,r.link::text) AS images
    FROM (${sources}) r JOIN cnipa.image_asset a ON a.id=r.asset_id
    GROUP BY publication ORDER BY publication`
}

export async function mapImages(db, records, apply) {
  // 整批查一次主表。缺失、重复命中和冲突都留在报告中，不猜测 UUID。
  await db.query(`CREATE TEMP TABLE IF NOT EXISTS image_input(
    publication text, payload jsonb) ON COMMIT DELETE ROWS;
    TRUNCATE pg_temp.image_input`)
  for (let i=0;i<records.length;i+=200) {
    await db.query(`INSERT INTO pg_temp.image_input
      SELECT r.publication, j FROM jsonb_to_recordset($1::jsonb) r(publication text,images jsonb)
      CROSS JOIN LATERAL jsonb_array_elements(r.images) j`,[JSON.stringify(records.slice(i,i+200))])
  }
  if (apply) await db.query('LOCK TABLE cnipa.patent,cnipa.image_asset,cnipa.patent_image IN SHARE ROW EXCLUSIVE MODE')
  await db.query(`CREATE TEMP TABLE image_decisions ON COMMIT DROP AS
    WITH pubs AS (
      SELECT DISTINCT publication, substring(publication from '^CN([0-9]+)') digits,
        substring(publication from '([ABCUY][0-9]?)$') kind FROM pg_temp.image_input
    ), mapping AS (
      SELECT x.publication, count(p.id) n, min(p.id::text)::uuid pid
      FROM pubs x LEFT JOIN cnipa.patent p ON p.kind=x.kind AND coalesce(p.pub_country,'CN')='CN'
        AND p.doc_number=ANY(ARRAY[x.digits,'CN'||x.digits,x.publication,x.digits||x.kind])
      GROUP BY x.publication
    ), items AS (
      SELECT DISTINCT publication,pid,n,payload, payload->>'oss_key' k,payload->>'content_hash' h,
        payload->>'image_role' role,nullif(payload->>'figure_label','') label
      FROM pg_temp.image_input JOIN mapping USING(publication)
    ), conflicts AS (SELECT k FROM items GROUP BY k HAVING count(DISTINCT h)>1),
    figures AS (SELECT pid,role,label FROM items WHERE label IS NOT NULL OR role='abstract'
      GROUP BY pid,role,label HAVING count(DISTINCT h)>1)
    SELECT v.*, CASE WHEN n=0 THEN '未匹配' WHEN n>1 THEN '主表重复'
      WHEN c.k IS NOT NULL OR a.content_hash<>v.h THEN '路径冲突'
      WHEN f.pid IS NOT NULL THEN '包内图号冲突'
      WHEN prior.same THEN '已有'
      WHEN prior.different THEN '图号冲突'
      ELSE '新增' END AS outcome
    FROM items v LEFT JOIN conflicts c USING(k)
    LEFT JOIN figures f ON f.pid=v.pid AND f.role=v.role AND f.label IS NOT DISTINCT FROM v.label
    LEFT JOIN cnipa.image_asset a ON a.oss_key=v.k
    LEFT JOIN LATERAL (
      SELECT bool_or(t.content_hash=v.h) same,
        bool_or(t.content_hash<>v.h AND (v.label IS NOT NULL OR v.role='abstract')) different
      FROM cnipa.patent_image i JOIN cnipa.image_asset t ON t.id=i.asset_id
      WHERE i.patent_id=v.pid AND i.image_role=v.role
        AND (v.role='abstract' OR nullif(i.figure_label,'') IS NOT DISTINCT FROM v.label)
    ) prior ON true`)
  const stats = (await db.query('SELECT outcome,count(*)::int n FROM pg_temp.image_decisions GROUP BY outcome')).rows
  const issues = (await db.query("SELECT publication,k,outcome FROM pg_temp.image_decisions WHERE outcome NOT IN ('已有','新增')")).rows
  if (apply) {
    await db.query(`INSERT INTO cnipa.image_asset(oss_key,content_hash,content_type,size,width,height,perceptual_hash)
      SELECT DISTINCT ON(k) k,h,payload->>'content_type',(payload->>'size')::int,
        (payload->>'width')::int,(payload->>'height')::int,payload->>'perceptual_hash'
      FROM pg_temp.image_decisions WHERE outcome='新增' ON CONFLICT(oss_key) DO NOTHING;
      INSERT INTO cnipa.patent_image(patent_id,asset_id,oss_key,file_name,content_type,size,width,height,
        is_abstract,image_role,figure_label,source_section,display_rotation,sort_order,match_method,match_score,matched_file_name)
      SELECT DISTINCT ON(d.pid,d.h,d.role,d.label) d.pid,a.id,a.oss_key,d.payload->>'file_name',a.content_type,a.size,a.width,a.height,
        (d.payload->>'is_abstract')::boolean,d.role,d.label,d.payload->>'source_section',
        coalesce((d.payload->>'display_rotation')::int,0),(d.payload->>'sort_order')::int,
        d.payload->>'match_method',(d.payload->>'match_score')::float8,d.payload->>'matched_file_name'
      FROM pg_temp.image_decisions d JOIN cnipa.image_asset a ON a.oss_key=d.k AND a.content_hash=d.h
      WHERE outcome='新增' ORDER BY d.pid,d.h,d.role,d.label,d.k;
      UPDATE cnipa.patent p SET abstract_fig_key=i.oss_key FROM cnipa.patent_image i
      WHERE i.patent_id=p.id AND i.is_abstract AND nullif(p.abstract_fig_key,'') IS NULL
        AND p.id IN (SELECT pid FROM pg_temp.image_decisions WHERE outcome IN ('新增','已有') AND role='abstract')`)
    if ((await db.query("SELECT to_regclass('cnipa.history_pending_image') AS pending")).rows[0].pending)
      await db.query(`DELETE FROM cnipa.history_pending_image h USING pg_temp.image_decisions d,cnipa.image_asset a
        WHERE d.outcome IN ('新增','已有') AND h.publication=d.publication AND h.asset_id=a.id
          AND a.oss_key=d.k AND a.content_hash=d.h AND h.link->>'image_role'=d.role
          AND nullif(h.link->>'figure_label','') IS NOT DISTINCT FROM d.label`)
  }
  return {stats,issues}
}
