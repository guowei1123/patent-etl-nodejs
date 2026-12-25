"""按来源顺序执行附图计划。只有父进程访问压缩包，子进程各自复用 OCR。"""
import contextlib
import hashlib
import importlib.util
import json
import os
import sys
from collections import deque
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from queue import Queue, Full
from threading import Event
from pathlib import Path
from types import SimpleNamespace
from image_cache import cache_directory, staged_batches, acknowledge, available_memory
from image_index import positions, selected_entries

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
    image_format = os.getenv('HISTORY_IMAGE_FORMAT', 'jpg').strip().lower()
    if image_format not in ('jpg', 'png'):
        raise ValueError('HISTORY_IMAGE_FORMAT 仅支持 jpg 或 png')
    source = Path(config['pdfPath'])
    signature = fingerprint(source)
    numbers = {}
    duplicates = set()
    for i, (_, name, _) in enumerate(positions(source, output, signature, pdf, progress), 1):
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
        'jpeg_quality': 95 if image_format == 'jpg' else None,
        'fast_png': os.getenv('HISTORY_IMAGE_PNG', 'fast') == 'fast',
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


def extract(record, entry, output, ocr, before, fast_png=False, ocr_threads=1, jpeg_quality=None):
    global reader
    if reader is None:
        import cv2
        cv2.setNumThreads(1)
        reader = pdf.TextReader(ocr)
        reader.ocr_threads = ocr_threads
        reader.fast_drawing = reader.reuse_caption_ocr = True
    origin, name, content = entry
    if isinstance(content, Path):
        content = content.read_bytes()
    args = SimpleNamespace(output=str(output / 'images' / record['publication']),
                           dpi=220, batch='HISTORY', pages=None, max_pages=500,
                           fast_png=fast_png, text_cache={}, reuse_retry=True,
                           jpeg_quality=jpeg_quality,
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


def worker_count():
    default = min(6, (os.cpu_count() or 2) // 2)
    count = min(8, int(os.getenv('HISTORY_IMAGE_WORKERS', str(default))))
    free = available_memory()
    if free is not None:
        count = min(count, (free - 1024**3) // (768 * 1024**2))
    return max(1, count)


def prefetch(records, count):
    # Only completed metadata enters the queue. PDF bytes remain bounded by the worker window.
    queue = Queue(maxsize=count)
    stop = Event()
    def send(item):
        while not stop.is_set():
            try:
                queue.put(item, timeout=0.2)
                return True
            except Full:
                pass
        return False
    def produce():
        try:
            for row in records:
                if not send(row):
                    return
        finally:
            send(None)
    with ThreadPoolExecutor(max_workers=1) as executor:
        task = executor.submit(produce)
        try:
            while (item := queue.get()) is not None:
                yield item
            task.result()
        finally:
            stop.set()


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
    def progress(message):
        if '--index-progress' in sys.argv:
            print(json.dumps({'indexProgress': message}), flush=True)
    entries = selected_entries(source, output, info['fingerprint'], pdf, targets, progress)
    def pairs():
        for record in remaining():
            entry = None
            if record.pop('_extract'):
                entry = next(entries, None)
                if not entry or pdf.patent_number(entry[1]) != record['publication']:
                    raise ValueError('PDF 文件顺序或公开号变化，请重新创建附图任务')
            yield record, entry

    def submit(record, entry):
        if entry is None:
            return record
        return pool.submit(extract, record, entry, output, config['ocr'], config.get('beforeDate'),
                           info.get('fast_png', False), 1 if workers > 4 else 2,
                           None if record.get('keepPng') else info.get('jpeg_quality'))

    def take(item):
        return item if isinstance(item, dict) else item.result()

    def process(batch):
        pending = deque()
        for record, entry in batch:
            pending.append(submit(record, entry))
            if len(pending) >= workers + 1:
                yield take(pending.popleft())
        while pending:
            yield take(pending.popleft())

    with contextlib.closing(entries), contextlib.ExitStack() as stack:
        pool = ProcessPoolExecutor(max_workers=workers)
        # If the parent disappears before ACK, do not start hundreds of queued extractions.
        stack.callback(pool.shutdown, wait=True, cancel_futures=True)
        folder = cache_directory(source, output, info['fingerprint']) if '--cache-protocol' in sys.argv else None
        if not folder:
            yield from prefetch(process(pairs()), 500)
            return
        limit = int(os.getenv('HISTORY_IMAGE_CACHE_MB', '5120')) * 1024**2
        if limit < 100 * 1024**2:
            raise ValueError('缓存上限不能低于 100 MiB')
        memory = max(0, min(512, int(os.getenv('HISTORY_IMAGE_MEMORY_MB', '128')))) * 1024**2
        yield {'cacheStart': True}
        with contextlib.closing(staged_batches(pairs(), folder, limit, 500,
                                              memory_limit=memory, submit=submit)) as batches:
            for batch, jobs in batches:
                for i, job in enumerate(jobs, 1):
                    record = take(job)
                    if i == len(batch):
                        record['_cacheEnd'] = True
                    yield record
                acknowledge(batch, sys.stdin.readline())


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        count = worker_count()
        for row in stream(Path(sys.argv[1]), int(sys.argv[2]), count):
            print(json.dumps(row, ensure_ascii=False), flush=True)
    except OSError as exc:
        print(json.dumps({'error': 'space' if exc.errno == 28 else 'io'}), flush=True)
        sys.exit(1)
    except ValueError as exc:
        print(json.dumps({'error': str(exc)}), flush=True)
        sys.exit(1)
