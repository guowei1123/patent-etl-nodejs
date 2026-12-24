"""按来源顺序执行附图计划。只有父进程访问压缩包，子进程各自复用 OCR。"""
import contextlib
import hashlib
import importlib.util
import json
import os
import sys
from collections import deque
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from image_cache import cache_directory, staged_batches, acknowledge

spec = importlib.util.spec_from_file_location('history_pdf', Path(__file__).parent / 'pdf/extract-patent-pdf.py')
pdf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pdf)
reader = None


def fingerprint(source):
    digest = hashlib.sha256()
    for file in sorted(source.rglob('*')) if source.is_dir() else [source]:
        if not file.is_file() or not file.name.lower().endswith(('.pdf', '.zip', '.tar', '.tar.gz', '.tgz')):
            continue
        info = file.stat()
        digest.update(json.dumps([str(file.resolve()), info.st_size, info.st_mtime_ns]).encode())
    return digest.hexdigest()


def scan(config, output, progress):
    source = Path(config['pdfPath'])
    signature = fingerprint(source)
    numbers = {}
    duplicates = set()
    for i, (_, name) in enumerate(pdf.pdf_names(source, 9999), 1):
        number = pdf.patent_number(name)
        if number:
            if number in numbers:
                duplicates.add(number)
            numbers[number] = None
        if i % 2000 == 0:
            progress(f'已扫描 {i} 个 PDF 文件名')
    numbers.update(dict.fromkeys(config['noDrawingNumbers']))
    with (output / 'requested.jsonl').open('w', encoding='utf-8') as dest:
        for number in numbers:
            print(json.dumps(number), file=dest)
    (output / 'image-source.json').write_text(json.dumps({
        'fingerprint': signature, 'duplicates': sorted(duplicates),
    }), encoding='utf-8')
    return len(numbers)


def write_plan(db, output, config):
    info = json.loads((output / 'image-source.json').read_text(encoding='utf-8'))
    duplicates = set(info['duplicates'])
    excluded = set(config['noDrawingNumbers'])
    with (output / 'requested.jsonl').open(encoding='utf-8') as keys, \
            (output / 'records.jsonl').open('w', encoding='utf-8') as dest:
        for key in keys:
            pub = json.loads(key)
            row = db.execute('SELECT data FROM chosen WHERE pub=?', (pub,)).fetchone()
            if not row:
                continue
            record = json.loads(row[0])
            if pub in duplicates and pub not in excluded:
                record['reasons'].append('同一公开号存在多个 PDF，请核对来源版本')
            if record['reasons']:
                record['status'] = 'blocked'
            record['_extract'] = pub not in excluded and record['status'] == 'ready'
            print(json.dumps(record, ensure_ascii=False), file=dest)


def extract(record, entry, output, ocr, before):
    global reader
    if reader is None:
        reader = pdf.TextReader(ocr)
        reader.fast_drawing = reader.reuse_caption_ocr = True
    origin, name, content = entry
    if isinstance(content, Path):
        content = content.read_bytes()
    args = SimpleNamespace(output=str(output / 'images' / record['publication']),
                           dpi=220, batch='HISTORY', pages=None, max_pages=500,
                           before_year=9999, figures=True, save_pdf=False,
                           include_body_figures=False, publication_date=record.get('date') or None)
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = pdf.extract(content, name, origin, args, reader)
            if result['status'] == 'needs_review':
                args.dpi = 300
                reader.fast_drawing = reader.reuse_caption_ocr = False
                try:
                    result = pdf.extract(content, name, origin, args, reader)
                finally:
                    reader.fast_drawing = reader.reuse_caption_ocr = True
        if result['status'] != 'extracted':
            record['reasons'].append('PDF 未识别附图，请核对页码或确认无附图')
        else:
            date = result.get('publication_date')
            if date and record.get('date') and record['date'] != date:
                record['reasons'].append('PDF 公告日期与基础信息不一致，请核对')
            if date and before and date >= before:
                record['reasons'].append('PDF 公告日期超出原预览范围，请重新生成预览')
            record['date'] = date or record.get('date')
            record['metadataPending'] = not all(record.get(k) for k in ('application', 'date', 'title'))
            record['pdfManifest'] = str(Path(result['directory']) / 'manifest.json')
    except (OSError, MemoryError):
        raise
    except Exception as exc:
        record['reasons'].append(f'PDF 解析失败（{type(exc).__name__}），请检查文件及 OCR 依赖')
    if record['reasons']:
        record['status'] = 'blocked'
    return record


def stream(output, offset, workers):
    config = json.loads((output / 'config.json').read_text(encoding='utf-8'))
    source = Path(config['pdfPath'])
    info = json.loads((output / 'image-source.json').read_text(encoding='utf-8'))
    if fingerprint(source) != info['fingerprint']:
        raise ValueError('来源文件已变化，请重新创建附图任务')
    def remaining():
        with (output / 'records.jsonl').open(encoding='utf-8') as records:
            for i, line in enumerate(records):
                if i >= offset:
                    yield json.loads(line)
    targets = {r['publication'] for r in remaining() if r['_extract']}
    entries = pdf.prepared_pdf_entries(source, 9999, 100 * 1024**2, None, targets)
    def pairs():
        for record in remaining():
            entry = None
            if record.pop('_extract'):
                entry = next(entries, None)
                if not entry or pdf.patent_number(entry[1]) != record['publication']:
                    raise ValueError('PDF 文件顺序或公开号变化，请重新创建附图任务')
            yield record, entry

    def process(batch):
        pending = deque()
        def take():
            item = pending.popleft()
            return item if isinstance(item, dict) else item.result()
        for record, entry in batch:
            if entry:
                pending.append(pool.submit(extract, record, entry, output, config['ocr'], config.get('beforeDate')))
            else:
                pending.append(record)
            if len(pending) >= workers + 1:
                yield take()
        while pending:
            yield take()

    with contextlib.closing(entries), ProcessPoolExecutor(max_workers=workers) as pool:
        folder = cache_directory(source, output, info['fingerprint']) if '--cache-protocol' in sys.argv else None
        if not folder:
            yield from process(pairs())
            return
        limit = int(os.getenv('HISTORY_IMAGE_CACHE_MB', '5120')) * 1024**2
        if limit < 100 * 1024**2:
            raise ValueError('缓存上限不能低于 100 MiB')
        yield {'cacheStart': True}
        with contextlib.closing(staged_batches(pairs(), folder, limit, 500)) as batches:
            for batch in batches:
                for i, record in enumerate(process(batch), 1):
                    if i == len(batch):
                        record['_cacheEnd'] = True
                    yield record
                acknowledge(batch, sys.stdin.readline())


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        count = max(1, min(4, int(os.getenv('HISTORY_IMAGE_WORKERS', '4'))))
        for row in stream(Path(sys.argv[1]), int(sys.argv[2]), count):
            print(json.dumps(row, ensure_ascii=False), flush=True)
    except OSError as exc:
        print(json.dumps({'error': 'space' if exc.errno == 28 else 'io'}), flush=True)
        sys.exit(1)
    except ValueError as exc:
        print(json.dumps({'error': str(exc)}), flush=True)
        sys.exit(1)
