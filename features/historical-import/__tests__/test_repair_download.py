import importlib.util
import unittest
import io
import json
from unittest.mock import patch, mock_open, MagicMock
from pathlib import Path

import requests
import pymupdf
from patent_downloader.exceptions import PatentNotFoundError

spec = importlib.util.spec_from_file_location(
    'repair_download', Path(__file__).resolve().parents[1] / 'pdf/repair-download.py'
)
repair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(repair)


def response(html):
    result = requests.Response()
    result.status_code = 200
    result.url = 'https://patents.google.com/patent/CN222254999U/en'
    result._content = html.encode('utf-8')
    return result


class RepairDownloadTests(unittest.TestCase):
    def test_worker_reuses_session_after_429_and_reports_each_request_once(self):
        limited = response('Too Many Requests')
        limited.status_code = 429
        limited.headers['Retry-After'] = '600'
        page = response('<meta name="citation_pdf_url" content="https://patentimages.storage.googleapis.com/a.pdf">')
        pdf = response('%PDF-1.4 content')
        pdf.url = 'https://patentimages.storage.googleapis.com/a.pdf'
        pdf._content_consumed = True
        item = {'publication_number': 'CN222254999U', 'batch': 'batch', 'image_names': ['FT_1.JPG']}
        lines = ''.join(json.dumps(dict(item, request_id=i)) + '\n' for i in [1, 2])
        stdout = io.StringIO()
        doc = pymupdf.open()
        doc.new_page()
        data = doc.tobytes()
        doc.close()
        with patch.object(repair.sys, 'argv', ['repair-download.py', '--worker', '--pdf-only']), \
             patch.object(repair.sys, 'stdin', io.StringIO(lines)), patch.object(repair.sys, 'stdout', stdout), \
             patch.object(Path, 'mkdir'), patch.object(Path, 'exists', return_value=False), \
             patch.object(Path, 'open', mock_open()), patch.object(Path, 'is_file', return_value=True), \
             patch.object(Path, 'stat', return_value=MagicMock(st_size=len(data))), \
             patch.object(Path, 'read_bytes', return_value=data), \
             patch.object(repair.RepairReader, 'read', return_value=item['publication_number']), \
             patch.object(repair.extractor, 'publication_number_on_page', return_value=item['publication_number']), \
             patch.object(requests.Session, 'get', autospec=True, side_effect=[limited, page, pdf]) as get:
            self.assertEqual(repair.main(), 0)
        replies = [json.loads(line) for line in stdout.getvalue().splitlines()]
        self.assertEqual([(r['request_id'], r['result']['status']) for r in replies], [(1, 'rate_limited'), (2, 'pdf_ready')])
        self.assertEqual(replies[0]['result']['retry_after_seconds'], 600)
        self.assertNotIn('retry_after_seconds', replies[1]['result'])
        self.assertEqual(get.call_count, 3)
        self.assertIs(get.call_args_list[0].args[0], get.call_args_list[1].args[0])

    def test_worker_reuses_reader_and_resets_drawing_state_between_items(self):
        numbers = ['CN222254999U', 'CN222254998U']
        lines = ''.join(json.dumps(dict(publication_number=n, batch='batch', image_names=[], request_id=i)) + '\n'
                        for i, n in enumerate(numbers))
        doc = pymupdf.open()
        doc.new_page()
        data = doc.tobytes()
        doc.close()
        stdout = io.StringIO()
        readers = []

        def extract(content, name, source, settings, reader):
            readers.append(reader)
            self.assertIsNone(reader.caption_ocr_cache)
            self.assertEqual(reader.profile, {})
            reader.caption_ocr_cache = (0, ['label'])
            reader.profile['ocr_calls'] = 1
            print('progress')
            return dict(status='extracted', pdf_hash='test', directory='test', images=[{}])

        with patch.object(repair.sys, 'argv', ['repair-download.py', '--worker', '--local-only']), \
             patch.object(repair.sys, 'stdin', io.StringIO(lines)), patch.object(repair.sys, 'stdout', stdout), \
             patch.object(repair.sys, 'stderr', io.StringIO()), patch.object(Path, 'mkdir'), \
             patch.object(Path, 'exists', return_value=True), patch.object(Path, 'is_file', return_value=True), \
             patch.object(Path, 'stat', return_value=MagicMock(st_size=len(data))), \
             patch.object(Path, 'read_bytes', return_value=data), patch.object(repair.RepairReader, 'read', return_value=''), \
             patch.object(repair.extractor, 'publication_number_on_page', side_effect=numbers), \
             patch.object(repair.extractor, 'extract', side_effect=extract), patch.object(requests.Session, 'get') as get:
            self.assertEqual(repair.main(), 0)
        get.assert_not_called()
        self.assertIs(readers[0], readers[1])
        self.assertEqual([json.loads(line)['result']['status'] for line in stdout.getvalue().splitlines()], ['ready', 'ready'])

    def test_download_uses_one_page_and_one_pdf_request(self):
        page = response('<meta name="citation_pdf_url" content="https://patentimages.storage.googleapis.com/a.pdf">')
        pdf = response('%PDF-1.4 content')
        pdf.url = 'https://patentimages.storage.googleapis.com/a.pdf'
        pdf._content_consumed = True
        downloader = repair.PagePdfDownloader()
        with patch.object(downloader.session, 'get', side_effect=[page, pdf]) as get, \
             patch.object(Path, 'open', mock_open()) as output:
            self.assertTrue(downloader.download_patent('CN222254999U'))
        self.assertEqual([call.args[0] for call in get.call_args_list], [page.url, pdf.url])
        output().write.assert_called_once_with(pdf.content)

    def test_rate_limit_stops_at_first_response_on_page_or_pdf(self):
        page = response('<a href="https://patentimages.storage.googleapis.com/a.pdf">PDF</a>')
        for responses in ([], [page]):
            limited = response('Too Many Requests')
            limited.status_code = 429
            limited.headers['Retry-After'] = '420'
            limited._content_consumed = True
            item = {'publication_number': 'CN222254999U', 'batch': 'batch', 'image_names': ['FT_1.JPG']}
            stdout = io.StringIO()
            with patch.object(repair.sys, 'argv', ['repair-download.py', '--single-stdin', '--pdf-only']), \
                 patch.object(repair.sys, 'stdin', io.StringIO(json.dumps(item))), \
                 patch.object(repair.sys, 'stdout', stdout), patch.object(Path, 'mkdir'), \
                 patch.object(Path, 'exists', return_value=False), \
                 patch.object(requests.Session, 'get', side_effect=responses + [limited]) as get:
                self.assertEqual(repair.main(), 1)
            record = json.loads(stdout.getvalue().splitlines()[0])
            self.assertEqual(record['status'], 'rate_limited')
            self.assertEqual(record['retry_after_seconds'], 420)
            self.assertEqual(get.call_count, len(responses) + 1)

    def test_retry_after_date_and_invalid_header(self):
        with patch.object(repair.time, 'time', return_value=120):
            self.assertEqual(repair.retry_after_seconds('Thu, 01 Jan 1970 00:05:00 GMT'), 180)
        self.assertIsNone(repair.retry_after_seconds(None))
        self.assertIsNone(repair.retry_after_seconds('invalid'))

    def test_local_extraction_never_downloads_when_pdf_disappears(self):
        item = {'publication_number': 'CN222254999U', 'batch': 'batch', 'image_names': ['FT_1.JPG']}
        stdout = io.StringIO()
        with patch.object(repair.sys, 'argv', ['repair-download.py', '--single-stdin', '--local-only']), \
             patch.object(repair.sys, 'stdin', io.StringIO(json.dumps(item))), \
             patch.object(repair.sys, 'stdout', stdout), patch.object(Path, 'mkdir'), \
             patch.object(Path, 'exists', return_value=False), patch.object(requests.Session, 'get') as get:
            self.assertEqual(repair.main(), 1)
        get.assert_not_called()
        self.assertEqual(json.loads(stdout.getvalue())['error_code'], 'local_pdf_missing')

    def test_pdf_only_does_not_extract_drawing_pages(self):
        doc = pymupdf.open()
        doc.new_page()
        pdf = doc.tobytes()
        doc.close()
        item = {'publication_number': 'CN222254999U', 'batch': 'batch', 'image_names': ['SMS_1.JPG']}
        stdout = io.StringIO()
        with patch.object(repair.sys, 'argv', ['repair-download.py', '--single-stdin', '--pdf-only']), \
             patch.object(repair.sys, 'stdin', io.StringIO(json.dumps(item))), \
             patch.object(repair.sys, 'stdout', stdout), \
             patch.object(Path, 'mkdir'), patch.object(Path, 'exists', return_value=True), \
             patch.object(Path, 'is_file', return_value=True), \
             patch.object(Path, 'stat', return_value=MagicMock(st_size=len(pdf))), \
             patch.object(Path, 'read_bytes', return_value=pdf), \
             patch.object(repair.RepairReader, 'read', return_value='CN222254999U'), \
             patch.object(repair.extractor, 'publication_number_on_page', return_value='CN222254999U'), \
             patch.object(repair.extractor, 'extract') as extract:
            self.assertEqual(repair.main(), 0)
        extract.assert_not_called()
        result = json.loads(stdout.getvalue())
        self.assertEqual(result['status'], 'pdf_ready')
        self.assertTrue(result['pdf_verified'])
        self.assertNotIn('manifest', result)

    def test_batch_prioritizes_but_does_not_replace_application_versions(self):
        lines = '\n'.join(['{"publication_number":"CN116661005A"}',
                           '{"publication_number":"CN116661005B"}',
                           '{"publication_number":"CN222254999U"}'])
        with patch.object(Path, 'open', mock_open(read_data=lines)):
            values = [item['publication_number'] for item in repair.candidates(Path('unused'), set())]
        self.assertEqual(values, ['CN116661005B', 'CN116661005A', 'CN222254999U'])

    def test_grant_cover_prefers_actual_publication_over_earlier_application(self):
        doc = pymupdf.open()
        page = doc.new_page(width=600, height=800)
        page.insert_text((40, 220), 'CN 116661005 A')
        page.insert_text((420, 100), 'CN 116661005 B')
        self.assertEqual(repair.extractor.publication_number_on_page(page, page.get_text()), 'CN116661005B')
        doc.close()

    def test_ambiguous_cover_does_not_guess_version(self):
        doc = pymupdf.open()
        page = doc.new_page(width=600, height=800)
        page.insert_text((40, 220), 'CN 116661005 A')
        page.insert_text((40, 260), 'CN 116661005 B')
        with self.assertRaisesRegex(ValueError, '多个文献号'):
            repair.extractor.publication_number_on_page(page, page.get_text())
        doc.close()

    def test_no_published_pdf_does_not_probe_guessed_endpoints(self):
        downloader = repair.PagePdfDownloader()
        page = response('<html><body>Patent without PDF</body></html>')
        self.assertEqual(downloader._build_pdf_candidate_urls(page, 'CN222254999U'), [])
        with self.assertRaisesRegex(PatentNotFoundError, '未提供 PDF'):
            downloader._retrieve_pdf_link('CN222254999U', page)

    def test_accepts_published_pdf_and_rejects_unrelated_hosts(self):
        downloader = repair.PagePdfDownloader()
        page = response('<meta name="citation_pdf_url" content="https://patentimages.storage.googleapis.com/a/b.pdf">'
                        '<a href="https://example.com/other.pdf">PDF</a>')
        self.assertEqual(downloader._build_pdf_candidate_urls(page, 'CN222254999U'),
                         ['https://patentimages.storage.googleapis.com/a/b.pdf'])

    def test_rate_limit_found_in_exception_chain(self):
        r = requests.Response()
        r.status_code = 429
        source = requests.HTTPError(response=r)
        wrapper = RuntimeError('request failed')
        wrapper.__cause__ = source
        self.assertTrue(repair.is_rate_limited(wrapper))
        self.assertFalse(repair.is_rate_limited(ValueError('other failure')))

    def test_existing_pdf_link_reports_actual_http_failure(self):
        downloader = repair.PagePdfDownloader()
        page = response('<meta name="citation_pdf_url" content="https://patentimages.storage.googleapis.com/a/b.pdf">')
        failed = MagicMock()
        failed.__enter__.return_value = failed
        failed.ok = False
        failed.status_code = 403
        downloader.session.get = MagicMock(return_value=failed)
        with self.assertRaisesRegex(PatentNotFoundError, 'HTTP 403'):
            downloader._retrieve_pdf_link('CN222254999U', page)

    def test_existing_pdf_link_is_accepted_by_pdf_signature(self):
        downloader = repair.PagePdfDownloader()
        url = 'https://patentimages.storage.googleapis.com/a/b.pdf'
        page = response(f'<meta name="citation_pdf_url" content="{url}">')
        downloaded = MagicMock()
        downloaded.__enter__.return_value = downloaded
        downloaded.ok = True
        downloaded.status_code = 200
        downloaded.url = url
        downloaded.iter_content.return_value = iter([b'%PDF-1.4', b'content', b'%%EOF'])
        downloader.session.get = MagicMock(return_value=downloaded)
        self.assertEqual(downloader._retrieve_pdf_link('CN222254999U', page), url)
        self.assertEqual(downloader._download_pdf_data(url, 'CN222254999U', page.url), b'%PDF-1.4content%%EOF')
        downloader.session.get.assert_called_once()
        self.assertIsNone(downloader._verified_pdf)


if __name__ == '__main__':
    unittest.main()
