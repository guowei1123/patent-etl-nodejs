\copy public.sync_batches FROM 'sync_batches.bin' WITH (FORMAT binary)
\copy cnipa.patent FROM 'patent.bin' WITH (FORMAT binary)
\copy cnipa.image_asset FROM 'image_asset.bin' WITH (FORMAT binary)
\copy cnipa.patent_image FROM 'patent_image.bin' WITH (FORMAT binary)

SELECT 1 / CASE WHEN
  (SELECT count(*) FROM cnipa.patent) = :patents AND
  (SELECT count(*) FROM cnipa.patent_image) = :images AND
  (SELECT count(*) FROM cnipa.image_asset) = :assets
THEN 1 ELSE 0 END AS import_verified;
ANALYZE cnipa.patent;
ANALYZE cnipa.patent_image;
ANALYZE cnipa.image_asset;
