const quote = (name) => '"' + name.replaceAll('"', '""') + '"'
const relations = [
  'patent_applicant',
  'patent_inventor',
  'patent_agent',
  'patent_ipc',
  'patent_citation',
  'patent_examiner',
  'patent_assignee',
  'patent_claim',
  'patent_image',
  'history_import_part',
]
const publication = (alias) =>
  `upper(coalesce(nullif(btrim(${alias}.pub_country), ''), 'CN')) ||
   ':' || regexp_replace(regexp_replace(upper(btrim(${alias}.doc_number)), '^CN', ''),
     CASE WHEN upper(btrim(${alias}.kind)) ~ '^[ABCUY][0-9]?$'
       THEN upper(btrim(${alias}.kind)) || '$' ELSE '$' END, '') ||
   ':' || coalesce(upper(btrim(${alias}.kind)), '')`
const application = (alias) =>
  `regexp_replace(regexp_replace(upper(btrim(${alias}.app_number)), '^(CN|ZL)', ''), '[.[:space:]]', '', 'g')`

export async function merge(db, staging, apply, progress = { step: console.log, log: console.log }) {
  let prefix = apply ? '正式合并' : '合并预检（不写入）'
  const step = label => progress.step(prefix + ' | ' + label)
  const fmt = n => n.toLocaleString('zh-CN')
  step('核对表结构和数据库锁')
  async function columns(table) {
    return (
      await db.query(
        'SELECT column_name, data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position',
        [staging, table],
      )
    ).rows
  }

  async function copy(
    table,
    schema,
    tail = '',
    expression = (name) => 's.' + quote(name),
  ) {
    step('写入 ' + table + '（尚未提交）')
    const names = (await columns(table)).map((column) => column.column_name)
    if (!names.length) throw Error(`暂存表缺失 ${table}`)
    const result = await db.query(
      `INSERT INTO ${schema}.${quote(table)} (${names.map(quote).join(', ')})
     SELECT ${names.map(expression).join(', ')}
     FROM ${staging}.${quote(table)} s ${tail} ${table === 'patent_image' ? '' : 'ON CONFLICT DO NOTHING'}`,
    )
    progress.log(table + ' 本次插入 ' + fmt(result.rowCount) + ' 行，尚未提交')
  }

  try {
    {
      const tables = [
        ['public', 'sync_batches'],
        ...['patent', 'image_asset', ...relations].map(
          (name) => ['cnipa', name],
        ),
      ]
      for (const [schema, table] of tables) {
        const source = await columns(table)
        const { rows } = await db.query(
          "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND is_generated='NEVER'",
          [schema, table],
        )
        const targetTypes = new Map(
          rows.map((column) => [column.column_name, column.data_type]),
        )
        if (
          !source.length ||
          source.some(
            (column) =>
              targetTypes.get(column.column_name) !== column.data_type,
          )
        ) {
          throw Error(`暂存表与公司库字段不兼容，请核对 ${schema}.${table}`)
        }
      }
    }
    if (apply) {
      const {
        rows: [lock],
      } = await db.query(
        "SELECT pg_try_advisory_lock(hashtext('merge-d-import-on-e')) AS acquired",
      )
      if (!lock.acquired) throw Error('已有合并任务运行')
    }
    await db.query('BEGIN')
    const { rowCount: staged } = await db.query(
      `SELECT 1 FROM ${staging}.patent LIMIT 1`,
    )
    if (!staged) throw Error('暂存专利主表为空，已停止合并')
    await db.query("SET LOCAL lock_timeout='30s'")
    if (apply) {
      await db.query(`LOCK TABLE public.sync_batches, cnipa.patent, cnipa.image_asset,
      ${relations.map((name) => 'cnipa.' + name).join(', ')}
      IN SHARE ROW EXCLUSIVE MODE`)
    }
    step('生成专利匹配键、去重索引及 UUID 映射')
    await db.query(`
    CREATE TEMP TABLE migration_keys AS
    SELECT id, target, kind, pub, batch_id,
      CASE WHEN app ~ '^([0-9]{8}|[0-9]{12})([0-9X])?$'
        THEN CASE WHEN length(app) IN (9,13) THEN left(app,-1) ELSE app END END AS app
    FROM (
      SELECT p.id, true AS target, upper(p.kind) AS kind, ${publication('p')} AS pub,
        p.batch_id, CASE WHEN coalesce(nullif(upper(p.pub_country),''),'CN')='CN' THEN ${application('p')} END AS app
      FROM cnipa.patent p
      UNION ALL
      SELECT p.id, false, upper(p.kind), ${publication('p')},
        p.batch_id, CASE WHEN coalesce(nullif(upper(p.pub_country),''),'CN')='CN' THEN ${application('p')} END
      FROM ${staging}.patent p
    ) k;
    CREATE INDEX ON migration_keys (target, pub);
    ANALYZE migration_keys;
    CREATE TEMP TABLE migration_grants AS
      SELECT DISTINCT app FROM migration_keys WHERE kind LIKE 'B%' AND app IS NOT NULL;
    CREATE UNIQUE INDEX ON migration_grants (app);
    CREATE TEMP TABLE migration_omit AS
      SELECT k.id,k.target,k.batch_id,k.app FROM migration_keys k JOIN migration_grants g USING(app)
      WHERE k.kind LIKE 'A%'
      AND (NOT k.target OR EXISTS (SELECT FROM migration_keys s WHERE NOT s.target AND s.app=k.app));
    CREATE UNIQUE INDEX ON migration_omit (target,id);
    CREATE TEMP TABLE migration_map AS
      SELECT s.id AS old_id, coalesce(t.id,s.id) AS new_id, t.id IS NULL AS is_new
      FROM migration_keys s LEFT JOIN migration_keys t ON t.target AND t.pub=s.pub
      WHERE NOT s.target AND NOT EXISTS (SELECT FROM migration_omit o WHERE NOT o.target AND o.id=s.id);
    CREATE UNIQUE INDEX ON migration_map (old_id);
    CREATE UNIQUE INDEX ON migration_map (new_id);
    ANALYZE migration_map;
  `)
    step('统计新增、已存在及跳过数量')
    const {
      rows: [totals],
    } = await db.query(`SELECT
    (SELECT count(*) FROM migration_map WHERE is_new)::int AS insert_patents,
    (SELECT count(*) FROM migration_map WHERE NOT is_new)::int AS existing_patents,
    (SELECT count(*) FROM migration_omit WHERE NOT target)::int AS skip_incoming_applications,
    (SELECT count(*) FROM migration_omit WHERE target)::int AS delete_existing_applications`)
    const total = totals.insert_patents + totals.existing_patents
    progress.log('本次计划 ' + fmt(total) + ' 件，新增 ' + fmt(totals.insert_patents) +
      '，匹配已有 ' + fmt(totals.existing_patents) + '，跳过申请 ' + fmt(totals.skip_incoming_applications))
    console.log(
      '预计新增',
      totals.insert_patents,
      '匹配已有',
      totals.existing_patents,
      '跳过申请',
      totals.skip_incoming_applications,
      '清理公司库申请',
      totals.delete_existing_applications,
    )
    {
      const collision = await db.query(`SELECT 1 FROM migration_map m
      JOIN migration_keys t ON t.target AND t.id=m.new_id
      WHERE m.is_new LIMIT 1`)
      if (collision.rowCount)
        throw Error('暂存专利 ID 与公司库其他文献冲突，请先核对数据')
    }
    if (apply) {
      await db.query(`CREATE TABLE IF NOT EXISTS ${staging}.merge_checkpoint (
      singleton boolean PRIMARY KEY CHECK (singleton), last_id uuid, completed boolean NOT NULL DEFAULT false
    )`)
      const {
        rows: [checkpoint],
      } = await db.query(
        `SELECT last_id, completed FROM ${staging}.merge_checkpoint`,
      )
      if (checkpoint?.completed) {
        await db.query('ROLLBACK')
        console.log('合并已完成')
        return
      }
      let lastId = checkpoint?.last_id ?? null
      let committed = lastId ? (await db.query(
        'SELECT count(*)::int n FROM migration_map WHERE old_id <= $1::uuid', [lastId],
      )).rows[0].n : 0
      const summary = () => '专利及关联已提交 ' + fmt(committed) + '/' + fmt(total) +
        ' 件' + (total ? '（' + (100*committed/total).toFixed(2) + '%）' : '')
      progress.log((lastId ? '恢复断点 | ' : '') + summary())
      for (const table of ['patent', ...relations]) {
        step('检查或创建暂存索引 ' + table)
        const field = table === 'patent' ? 'id' : 'patent_id'
        await db.query(
          `CREATE INDEX IF NOT EXISTS ${table}_merge_lookup ON ${staging}.${table} (${field})`,
        )
      }
      await db.query('ALTER TABLE migration_map RENAME TO migration_plan')
      await db.query(
        'CREATE TEMP TABLE migration_map (LIKE migration_plan INCLUDING INDEXES) ON COMMIT DELETE ROWS',
      )
      await copy('sync_batches', 'public', '', (name) => {
        if (name === 'status') return "'pending'"
        if (
          [
            'total_files',
            'processed_files',
            'total_patents',
            'imported_patents',
          ].includes(name)
        )
          return '0'
        if (['completed_at', 'started_at', 'error_message'].includes(name))
          return 'NULL'
        return 's.' + quote(name)
      })
      {
        await copy('image_asset', 'cnipa')
        step('核对图片路径、内容哈希及资产 UUID')
        await db.query(`CREATE TEMP TABLE migration_assets AS
      SELECT s.id AS old_id, t.id AS new_id, t.oss_key
      FROM ${staging}.image_asset s LEFT JOIN cnipa.image_asset t USING(oss_key,content_hash);
      ALTER TABLE migration_assets ADD PRIMARY KEY (old_id);
      ANALYZE migration_assets`)
        const conflict = await db.query('SELECT 1 FROM migration_assets WHERE new_id IS NULL LIMIT 1')
        if (conflict.rowCount)
          throw Error('图片资产路径与内容哈希不匹配或资产 ID 冲突，请核对后重试')
      }
      step('提交批次和图片资产')
      await db.query('COMMIT')
      progress.log('批次和图片资产已提交')
      while (true) {
        progress.checkPause?.()
        prefix = summary()
        step('选取下一批')
        await db.query('BEGIN')
        const {
          rows: [chunk],
        } = await db.query(
          `WITH added AS (
        INSERT INTO migration_map
        SELECT * FROM migration_plan WHERE old_id >= coalesce($1::uuid, '00000000-0000-0000-0000-000000000000')
          AND old_id IS DISTINCT FROM $1::uuid
        ORDER BY old_id LIMIT 100000 RETURNING old_id
      ) SELECT count(*)::int AS count, max(old_id::text) AS last FROM added`,
          [lastId],
        )
        if (!chunk.count) {
          await db.query('ROLLBACK')
          break
        }
        prefix = summary() + ' | 本批第 ' + fmt(committed + 1) + '–' + fmt(committed + chunk.count) + ' 件'
        await db.query('ANALYZE migration_map')
        await copy(
          'patent',
          'cnipa',
          'JOIN migration_map m ON m.old_id=s.id AND m.is_new',
        )
        step('核对主表并补全已有专利字段')
        const missing = await db.query(
          'SELECT 1 FROM migration_map m LEFT JOIN cnipa.patent p ON p.id=m.new_id WHERE p.id IS NULL LIMIT 1',
        )
        if (missing.rowCount) throw Error('部分专利发生唯一键冲突，事务已停止')
        const core = (await columns('patent')).filter((column) =>
          [
            'pub_date',
            'app_number',
            'app_date',
            'app_country',
            'app_type',
            'title',
            'abstract',
            'description',
            'claims',
            'lang',
            'grant_number',
            'grant_date',
            'priority_info',
            'claim_count',
            'independent_claim_count',
            'raw_xml',
          ].includes(column.column_name),
        )
        const absent = ({ column_name: name, data_type: type }, alias) => {
          const field = alias + '.' + quote(name)
          if (type === 'text' || type === 'character varying')
            return `nullif(btrim(${field}), '') IS NULL`
          if (type === 'jsonb')
            return `(${field} IS NULL OR ${field} IN ('null','{}','[]','""'))`
          return `${field} IS NULL`
        }
        const claimsColumn = core.find(c => c.column_name === 'claims')
        const updates = core.map((c) => {
          const field = quote(c.column_name)
          const compatible = claimsColumn && ['claim_count', 'independent_claim_count'].includes(c.column_name)
            ? ` AND (${absent(claimsColumn, 'p')} OR p.claims IS NOT DISTINCT FROM s.claims)`
            : ''
          return `${field}=CASE WHEN ${absent(c, 'p')} AND NOT (${absent(c, 's')})${compatible} THEN s.${field} ELSE p.${field} END`
        })
        await db.query(`UPDATE cnipa.patent p SET ${updates.join(', ')}
      FROM ${staging}.patent s JOIN migration_map m ON m.old_id=s.id AND NOT m.is_new
      WHERE p.id=m.new_id AND (${core.map((c) => `(${absent(c, 'p')} AND NOT (${absent(c, 's')}))`).join(' OR ')})`)
        for (const table of relations) {
          const assets =
            table === 'patent_image'
              ? 'LEFT JOIN migration_assets a ON a.old_id=s.asset_id'
              : ''
          const dest = quote(table)
          // 批次图保留原策略。历史 PDF 按目标专利、资产及用途逐张补齐。
          let condition = table === 'patent_image'
            ? `WHERE NOT EXISTS (
                SELECT FROM cnipa.patent_image t WHERE t.patent_id=m.new_id
                AND (s.source_section IS DISTINCT FROM 'PDF-history' OR (
                  t.asset_id=a.new_id AND t.image_role=s.image_role
                  AND t.figure_label IS NOT DISTINCT FROM s.figure_label
                )))`
            : table.startsWith('history_import_')
              ? ''
              : `WHERE m.is_new OR NOT EXISTS (SELECT FROM cnipa.${dest} t WHERE t.patent_id=m.new_id)`
          // 不把另一版本的权项明细挂到目标库已保留的全文上。
          if (table === 'patent_claim' && claimsColumn)
            condition += ` AND EXISTS (SELECT FROM ${staging}.patent src JOIN cnipa.patent dst ON dst.id=m.new_id
              WHERE src.id=m.old_id AND src.claims IS NOT DISTINCT FROM dst.claims)`
          await copy(
            table,
            'cnipa',
            `JOIN migration_map m ON m.old_id=s.patent_id ${assets} ${condition}`,
            (name) =>
              name === 'patent_id'
                ? 'm.new_id'
                : name === 'asset_id'
                  ? 'a.new_id'
                  : table === 'patent_image' && name === 'oss_key'
                    ? 'a.oss_key'
                    : 's.' + quote(name),
          )
          if (table === 'patent_image') {
            step('补齐摘要图关联')
            await db.query(`UPDATE cnipa.patent p SET abstract_fig_key=q.oss_key
              FROM (
                SELECT DISTINCT ON (m.new_id) m.new_id, a.oss_key
                FROM ${staging}.patent_image s
                JOIN migration_map m ON m.old_id=s.patent_id
                JOIN migration_assets a ON a.old_id=s.asset_id
                WHERE s.source_section='PDF-history' AND s.is_abstract
                ORDER BY m.new_id, s.sort_order, s.id
              ) q WHERE p.id=q.new_id AND nullif(btrim(p.abstract_fig_key),'') IS NULL`)
          }
        }
        step('保存断点并提交本批，请勿关闭窗口')
        lastId = chunk.last
        await db.query(
          `INSERT INTO ${staging}.merge_checkpoint(singleton,last_id)
        VALUES (true,$1) ON CONFLICT (singleton) DO UPDATE SET last_id=EXCLUDED.last_id`,
          [lastId],
        )
        await db.query('COMMIT')
        committed += chunk.count
        progress.log(summary() + ' | 断点 ' + lastId)
      }
      prefix = '收尾（尚未完成）'
      step('复核授权专利')
      await db.query('BEGIN')
      await db.query(`CREATE TEMP TABLE verified_grants ON COMMIT DROP AS
      SELECT DISTINCT CASE WHEN length(app) IN (9,13) THEN left(app,-1) ELSE app END AS app
      FROM (SELECT ${application('p')} AS app FROM cnipa.patent p
        WHERE upper(p.kind) LIKE 'B%' AND coalesce(nullif(upper(p.pub_country),''),'CN')='CN') g
      WHERE app ~ '^([0-9]{8}|[0-9]{12})([0-9X])?$'`)
      step('清理已有授权的申请记录')
      const removed =
        await db.query(`DELETE FROM cnipa.patent p USING migration_omit o, verified_grants g
      WHERE o.target AND p.id=o.id AND o.app=g.app AND upper(p.kind) LIKE 'A%'
      AND coalesce(nullif(upper(p.pub_country),''),'CN')='CN'
      AND CASE WHEN length(${application('p')}) IN (9,13) THEN left(${application('p')},-1)
               ELSE ${application('p')} END=o.app`)
      if (removed.rowCount !== totals.delete_existing_applications)
        throw Error('申请去重数量与核对结果不符')
      step('汇总各批次专利数量')
      await db.query(`UPDATE public.sync_batches b
      SET imported_patents=q.n,total_patents=q.n
      FROM (
        SELECT touched.batch_id, count(p.id)::int AS n FROM (
          SELECT batch_id FROM ${staging}.patent WHERE batch_id IS NOT NULL
          UNION SELECT batch_id FROM migration_omit WHERE target AND batch_id IS NOT NULL
        ) touched LEFT JOIN cnipa.patent p ON p.batch_id=touched.batch_id GROUP BY touched.batch_id
      ) q WHERE b.batch_code=q.batch_id`)
      await db.query(
        `INSERT INTO ${staging}.merge_checkpoint(singleton,last_id,completed)
      VALUES(true,$1,true) ON CONFLICT(singleton) DO UPDATE SET completed=true`,
        [lastId],
      )
      step('提交清理结果和完成标记')
      await db.query('COMMIT')
      progress.log('公司库合并已提交')
    } else {
      await db.query('ROLLBACK')
    }
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {})
    throw error
  }
}
