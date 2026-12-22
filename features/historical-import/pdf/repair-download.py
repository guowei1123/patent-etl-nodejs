"""Download candidate PDFs and prepare drawing-page manifests for review.

This command never writes to the database or object storage.
"""
import argparse
from contextlib import redirect_stdout
import hashlib
import importlib.util
import json
from email.utils import parsedate_to_datetime
from datetime import timezone
from math import ceil
import os
import re
import time
import sys
import io
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urljoin, urlparse

import pymupdf
import requests
from bs4 import BeautifulSoup
from patent_downloader import PatentDownloader
from patent_downloader.exceptions import PatentNotFoundError

spec = importlib.util.spec_from_file_location('pdf_extract', Path(__file__).with_name('extract-patent-pdf.py'))
extractor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(extractor)
NUMBER = re.compile(r'^CN\d{7,12}[ABCUSY]\d?$')
REPAIR_REVISION = 4
NO_PDF_ERROR = 'Google Patents 页面未提供 PDF 下载链接，无法从该来源提取附图'


class PdfLinkMissing(PatentNotFoundError):
    pass


class PagePdfDownloader(PatentDownloader):
    """Only probe PDF links actually published on the requested patent page."""

    def __init__(self):
        super().__init__()
        self.timings = {'page_ms': 0, 'probe_ms': 0, 'transfer_ms': 0}
        self._verified_pdf = None

    # Both library entry points retry network failures. Only the scheduler
    # can suspend every download immediately on an HTTP 429.
    def download_patent(self, patent_number, output_dir='.'):
        if not NUMBER.fullmatch(patent_number):
            raise ValueError('公开号无效')
        page = self._fetch_patent_page(patent_number)
        link = self._retrieve_pdf_link(patent_number, page)
        content = self._download_pdf_data(link, patent_number, page.url)
        with (Path(output_dir) / (patent_number + '.pdf')).open('xb') as output:
            output.write(content)
        return True

    def _fetch_patent_page(self, patent_number):
        started = time.perf_counter()
        try:
            page = self.session.get(f'https://patents.google.com/patent/{patent_number}/en',
                                    timeout=self.timeout, allow_redirects=True)
            page.raise_for_status()
            return page
        finally:
            self.timings['page_ms'] += round((time.perf_counter() - started) * 1000)

    def _download_pdf_data(self, pdf_link, patent_number, referer):
        cached, self._verified_pdf = self._verified_pdf, None
        if cached and cached[:2] == (patent_number, pdf_link):
            return cached[2]
        raise ValueError('缺少已校验的 PDF 数据')

    def _build_pdf_candidate_urls(self, patent_page, patent_number):
        soup = BeautifulSoup(patent_page.content, 'html.parser')
        candidates = []
        for meta in soup.select('meta[name="citation_pdf_url"][content]'):
            candidates.append(meta['content'])
        for link in soup.select('a[href]'):
            href = link['href']
            label = link.get_text(' ', strip=True).lower()
            if '.pdf' in urlparse(href).path.lower() or 'download pdf' in label:
                candidates.append(href)
        urls = []
        for candidate in candidates:
            url = urljoin(patent_page.url, candidate)
            parsed = urlparse(url)
            if parsed.scheme == 'https' and parsed.hostname in ('patents.google.com', 'patentimages.storage.googleapis.com') and url not in urls:
                urls.append(url)
        return urls

    def _retrieve_pdf_link(self, patent_number, patent_page):
        self._verified_pdf = None
        self.timings['transfer_ms'] = 0
        started = time.perf_counter()
        try:
            return self._probe_pdf_link(patent_number, patent_page)
        finally:
            self.timings['probe_ms'] += max(0, round((time.perf_counter() - started) * 1000) - self.timings['transfer_ms'])

    def _probe_pdf_link(self, patent_number, patent_page):
        urls = self._build_pdf_candidate_urls(patent_page, patent_number)
        if not urls:
            raise PdfLinkMissing(NO_PDF_ERROR)
        failures = []
        for url in urls:
            try:
                with self.session.get(url, headers={'Referer': patent_page.url}, timeout=self.timeout,
                                      allow_redirects=True, stream=True) as response:
                    if response.status_code == 429:
                        response.raise_for_status()
                    if not response.ok:
                        failures.append(f'PDF 服务返回 HTTP {response.status_code}')
                        continue
                    chunks = response.iter_content(chunk_size=64 * 1024)
                    header = next(chunks, b'')
                    if header.startswith(b'%PDF-'):
                        final = urlparse(response.url)
                        if final.scheme == 'https' and final.hostname in ('patents.google.com', 'patentimages.storage.googleapis.com'):
                            # Consume the verified response once, before its context closes.
                            started = time.perf_counter()
                            content = io.BytesIO()
                            content.write(header)
                            for chunk in chunks:
                                if content.tell() + len(chunk) > 100 * 1024 * 1024:
                                    raise ValueError('PDF 超过 100 MB')
                                content.write(chunk)
                            self.timings['transfer_ms'] += round((time.perf_counter()-started)*1000)
                            self._verified_pdf = (patent_number, response.url, content.getvalue())
                            return response.url
                        failures.append('PDF 地址跳转到不受支持的站点')
                    else:
                        failures.append('下载地址返回的内容不是 PDF')
            except requests.HTTPError as error:
                if is_rate_limited(error):
                    raise
                failures.append(f'PDF 服务返回 HTTP {error.response.status_code}' if error.response is not None else 'PDF 服务请求失败')
            except requests.RequestException as error:
                failures.append('连接 PDF 服务超时' if isinstance(error, requests.Timeout) else '连接 PDF 服务失败，请检查代理和网络')
        raise PatentNotFoundError('页面有 PDF 链接，但无法下载：' + '；'.join(dict.fromkeys(failures)))


def retry_after_seconds(value):
    value = (value or '').strip()
    try:
        if re.fullmatch(r'[0-9]+', value):
            return int(value)
        date = parsedate_to_datetime(value)
        if date.tzinfo is None:
            date = date.replace(tzinfo=timezone.utc)
        return max(0, ceil(date.timestamp() - time.time()))
    except (ValueError, TypeError, OverflowError, OSError):
        return None


class RepairReader(extractor.TextReader):
    def read(self, page, header=False):
        text = super().read(page, header)
        # Some PDFs have a corrupted Chinese text layer despite having extractable
        # publication numbers. OCR the header so drawing pages are not missed.
        if header and self.ocr_enabled and ('\ufffd' in text or not re.search(r'[\u4e00-\u9fff]', text)):
            import cv2
            import numpy as np
            rect = page.rect
            clip = pymupdf.Rect(rect.x0, rect.y0, rect.x1, rect.y0 + rect.height * .23)
            pix = page.get_pixmap(dpi=150, clip=clip, colorspace=pymupdf.csRGB, alpha=False)
            pixels = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, 3)
            result = self.ensure_engine()(cv2.cvtColor(pixels, cv2.COLOR_RGB2BGR))
            return text + '\n' + '\n'.join(result.txts or [])
        return text


def candidate_items(source):
    if source.suffix.lower() == '.xlsx':
        import zipfile
        spec = importlib.util.spec_from_file_location('repair_workbook', Path(__file__).with_name('repair-finalize.py'))
        workbook_reader = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(workbook_reader)
        with zipfile.ZipFile(source) as workbook, workbook.open(workbook_reader.SHEET) as sheet:
            yield from workbook_reader.iter_candidate_rows(sheet)
    else:
        with source.open(encoding='utf-8') as file:
            for line in file:
                yield json.loads(line)


def candidates(source, selected):
    # Explicit requests retain their requested version. Batch processing scans
    # grant documents first without treating applications as equivalent records.
    for grant_pass in ([True, False] if not selected else [None]):
        for item in candidate_items(source):
            number = item.get('publication_number', '')
            if not NUMBER.fullmatch(number) or (selected and number not in selected):
                continue
            if grant_pass is not None and bool(re.search(r'B\d?$', number)) != grant_pass:
                continue
            yield item

def rate_limit_response(error):
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        if getattr(getattr(error, 'response', None), 'status_code', None) == 429:
            return error.response
        error = error.__cause__ or error.__context__
    return None


def is_rate_limited(error):
    return rate_limit_response(error) is not None


def prepare_item(item, args, root, downloads, downloader, reader):
    number = item['publication_number']
    reader.caption_ocr_cache = None
    downloader._verified_pdf = None
    result = {'publication_number': number, 'batch': item['batch'], 'candidate_image_names': item['image_names']}
    downloader.timings = {'page_ms': 0, 'probe_ms': 0, 'transfer_ms': 0}
    timings = downloader.timings
    reader.profile = {}
    try:
        target = downloads / (number + '.pdf')
        timings['cached_pdf'] = target.exists()
        if not target.exists():
            if args.local_only:
                result['error_code'] = 'local_pdf_missing'
                raise FileNotFoundError('本地 PDF 已移走，等待下次下载')
            if not downloader.download_patent(number, str(downloads)):
                raise ValueError('已找到 PDF 链接，但下载失败，请检查代理后重试')
        if not target.is_file() or target.stat().st_size > 100 * 1024 * 1024:
            raise ValueError('PDF 不存在或超过 100 MB')
        started = time.perf_counter()
        content = target.read_bytes()
        if not content.startswith(b'%PDF-'):
            raise ValueError('下载内容不是 PDF')
        # Only reuse the cover check for the exact bytes verified by the download worker.
        if not (args.local_only and (args.single_stdin or args.worker) and item.get('verified_pdf_hash')
                and item['verified_pdf_hash'] == hashlib.sha256(content).hexdigest()):
            with pymupdf.open(stream=content, filetype='pdf') as doc:
                if doc.needs_pass or not 1 <= len(doc) <= 500:
                    raise ValueError('PDF 加密或页数不符合要求')
                first = reader.read(doc[0])
                actual = extractor.publication_number_on_page(doc[0], first)
                if actual != number:
                    raise ValueError(f'PDF 首页公开号不匹配或无法识别: {actual}')
        timings['verify_ms'] = round((time.perf_counter() - started) * 1000)
        if args.pdf_only:
            result.update(status='pdf_ready', pdf=str(target), pdf_hash=hashlib.sha256(content).hexdigest(), repair_revision=REPAIR_REVISION)
            result['timings'] = timings
            return result
        settings = SimpleNamespace(output=str(root / 'images-v3'), batch='repair', dpi=220 if args.fast_drawing else 300,
                                   pages=None, before_year=9999, max_pages=500,
                                   figures=True, drawing_only=True, clean_drawing=True, save_pdf=False)
        started = time.perf_counter()
        try:
            manifest = extractor.extract(content, target.name, str(target), settings, reader)
        finally:
            timings['extract_ms'] = round((time.perf_counter() - started) * 1000)
            timings['extract_detail'] = reader.profile
        if manifest['status'] != 'extracted' or not manifest.get('images'):
            raise ValueError(manifest.get('error', '无法确认说明书附图页'))
        result.update(status='ready', pdf=str(target), pdf_hash=manifest['pdf_hash'],
                      manifest=str(Path(manifest['directory']) / 'manifest.json'),
                      drawing_pages=len(manifest['images']), repair_revision=REPAIR_REVISION)
    except Exception as error:
        limited = rate_limit_response(error)
        if limited is not None:
            result.update(status='rate_limited', error_code='rate_limited',
                          retry_after_seconds=retry_after_seconds(limited.headers.get('Retry-After')),
                          error='Google Patents 返回请求过于频繁，请稍后重试')
        elif isinstance(error, requests.RequestException):
            status = getattr(error.response, 'status_code', None)
            result.update(status='failed', error=f'专利详情页返回 HTTP {status}' if status else '专利详情页连接失败，请检查代理和网络')
        else:
            result.update(status='failed', error=str(error))
        if isinstance(error, PdfLinkMissing):
            result['error_code'] = 'no_pdf_link'
    result['timings'] = timings
    return result


def run_worker(args, root, downloads, downloader, reader):
    # A request gets one response, even on a 429. The parent schedules retries.
    for line in sys.stdin:
        item = json.loads(line)
        if (not NUMBER.fullmatch(item.get('publication_number', ''))
                or not isinstance(item.get('batch'), str) or not isinstance(item.get('image_names'), list)):
            raise ValueError('候选记录无效')
        with redirect_stdout(sys.stderr):
            result = prepare_item(item, args, root, downloads, downloader, reader)
        print(json.dumps({'request_id': item['request_id'], 'result': result}, ensure_ascii=False), flush=True)
    return 0


def main():
    parser = argparse.ArgumentParser(description='准备专利附图修复候选，不修改数据库')
    parser.add_argument('--input', default=os.environ.get('REPAIR_WORKBOOK') or 'outputs/repeated-image-audit/candidate-patents.jsonl')
    parser.add_argument('--output', default='data/patent-image-repair')
    parser.add_argument('--publication', action='append', default=[])
    parser.add_argument('--limit', type=int, default=10)
    parser.add_argument('--delay', type=float, default=3)
    parser.add_argument('--ocr', action='store_true')
    parser.add_argument('--fast-drawing', action='store_true', help='批量修复使用 220 DPI，优先采用 PDF 文本图号')
    parser.add_argument('--retry-failed', action='store_true', help='重试报告中已失败的记录')
    parser.add_argument('--single-stdin', action='store_true', help='从标准输入读取单件候选；报告与表格由调用方维护')
    parser.add_argument('--pdf-only', action='store_true', help='只下载并校验 PDF，不提取说明书附图')
    parser.add_argument('--local-only', action='store_true', help='只提取已有 PDF，禁止联网下载')
    parser.add_argument('--worker', action='store_true', help='持续接收逐行 JSON，复用下载连接或提取引擎')
    args = parser.parse_args()
    if args.worker and (args.single_stdin or args.pdf_only == args.local_only):
        parser.error('常驻进程须选择下载或本地提取')
    if args.limit < 1 or args.delay < 0 or any(not NUMBER.fullmatch(n) for n in args.publication):
        parser.error('limit 必须大于 0，delay 不得为负，公开号需为完整 CN 公开号')
    root = Path(args.output).resolve()
    downloads = Path(os.environ.get('REPAIR_PDF_DIR') or root / 'pdf').resolve()
    downloads.mkdir(parents=True, exist_ok=True)
    report_path = root / 'report.jsonl'
    processed = set()
    previous = {}
    notes = {}
    if not args.worker and not args.single_stdin and report_path.exists():
        with report_path.open(encoding='utf-8') as report:
            for line in report:
                record = json.loads(line)
                previous[(record.get('publication_number'), record.get('batch'))] = record
                reusable = (record.get('status') == 'ready' and record.get('repair_revision') == REPAIR_REVISION
                            and record.get('pdf') == str(downloads / (record['publication_number'] + '.pdf'))
                            and (downloads / (record['publication_number'] + '.pdf')).is_file())
                if reusable or (record.get('status') == 'failed' and not args.retry_failed and not args.publication):
                    processed.add(record['publication_number'])
    downloader = PagePdfDownloader()
    reader = RepairReader(args.ocr)
    # Set to 0 to restore high-resolution OCR for every figure crop.
    reader.reuse_caption_ocr = os.environ.get('PDF_REUSE_CAPTION_OCR', '1') == '1'
    reader.fast_drawing = args.fast_drawing and reader.reuse_caption_ocr
    if args.worker:
        try:
            return run_worker(args, root, downloads, downloader, reader)
        finally:
            downloader.session.close()
    count = 0
    failed = False
    single_item = json.load(sys.stdin) if args.single_stdin else None
    if single_item and (not NUMBER.fullmatch(single_item.get('publication_number', '')) or not isinstance(single_item.get('batch'), str) or not isinstance(single_item.get('image_names'), list)):
        parser.error('候选记录无效')
    with (io.StringIO() if args.single_stdin else report_path.open('a', encoding='utf-8')) as report:
        for item in ([single_item] if args.single_stdin else candidates(Path(args.input), set(args.publication))):
            number = item['publication_number']
            if number in processed:
                continue
            count += 1
            result = prepare_item(item, args, root, downloads, downloader, reader)
            if result['status'] in ('pdf_ready', 'ready'):
                processed.add(number)
                if result['status'] == 'ready':
                    prior = previous.get((number, item['batch']), {})
                    if prior.get('error_code') == 'no_pdf_link' or prior.get('error') in (NO_PDF_ERROR, f'Could not find a verified PDF download link for patent {number}'):
                        notes[(number, item['batch'])] = None
            else:
                if result.get('error_code') == 'no_pdf_link':
                    notes[(number, item['batch'])] = 'no_pdf_link'
                failed = True
            report.write(json.dumps(result, ensure_ascii=False) + '\n')
            report.flush()
            print(json.dumps(result, ensure_ascii=False), flush=True)
            if result['status'] == 'rate_limited':
                print('检测到 HTTP 429，停止本次任务；请稍后重试。', flush=True)
                break
            if count >= args.limit:
                break
            time.sleep(args.delay)
    if notes and not args.single_stdin:
        try:
            spec = importlib.util.spec_from_file_location('repair_finalize', Path(__file__).with_name('repair-finalize.py'))
            finalizer = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(finalizer)
            finalizer.update_workbook(set(), {key: finalizer.NO_PDF if value else None for key, value in notes.items()})
            print(json.dumps({'status': 'notes_updated', 'count': len(notes)}, ensure_ascii=False), flush=True)
        except Exception as error:
            print(json.dumps({'status': 'notes_failed', 'error': f'Excel 下载备注未写入：{error}；下载记录已保留'}, ensure_ascii=False), flush=True)
            failed = True
    if not count:
        print('没有需要处理的候选记录。', flush=True)
    return 1 if failed else 0


if __name__ == '__main__':
    raise SystemExit(main())
