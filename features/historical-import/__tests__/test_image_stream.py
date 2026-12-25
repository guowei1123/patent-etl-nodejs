import json
import os
import importlib.util
import threading
from unittest.mock import patch
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

import pymupdf

MODULE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('image_cache', MODULE / 'image_cache.py')
cache_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cache_module)


class ImageStreamTest(unittest.TestCase):
    def test_memory_budget_spill_and_overlap(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            ready = threading.Event()
            def submit(record, entry):
                if record['publication'].endswith('2B'):
                    ready.set()
                return record
            def pairs():
                for i in range(4):
                    yield {'publication': f'CN123456{i}B'}, ('archive', 'name', b'1234')
            with patch.object(cache_module, 'available_memory', side_effect=[4*1024**3, 0, 0]):
                batches = cache_module.staged_batches(pairs(), root, 20, 2, reserve=0,
                                                       memory_limit=4, submit=submit)
                first, jobs = next(batches)
                self.assertTrue(ready.wait(5))
                self.assertEqual(len(jobs), 2)
                self.assertIsInstance(first[0][1][2], bytes)
                self.assertTrue(first[1][1][2].exists())
                cache_module.acknowledge(first, json.dumps([x['publication'] for x in jobs]))
                self.assertFalse(first[1][1][2].exists())
                second, _ = next(batches)
                self.assertTrue(all(entry[2].exists() for _, entry in second))
                self.assertEqual(list(batches), [])

    def test_lossless_color_and_monochrome(self):
        import cv2
        import numpy as np
        with patch.object(sys, 'path', [str(MODULE), *sys.path]):
            import image_stream
            encode = image_stream.pdf.figure_module().encode_figure
        for color in (False, True):
            pixels = bytes([42, 42, 42, 255, 254 if color else 255, 255])
            pix = pymupdf.Pixmap(pymupdf.csRGB, 2, 1, pixels, False)
            self.assertEqual(encode(pix, False), pix.tobytes('png'))
            png = np.frombuffer(encode(pix, True), dtype=np.uint8)
            self.assertEqual(cv2.imdecode(png, cv2.IMREAD_UNCHANGED).ndim, 3 if color else 2)
            self.assertEqual(cv2.imdecode(png, cv2.IMREAD_COLOR)[:, :, ::-1].tobytes(), pixels)
            jpg = encode(pix, True, 95)
            self.assertTrue(jpg.startswith(b'\xff\xd8\xff'))
            decoded = cv2.imdecode(np.frombuffer(jpg, np.uint8), cv2.IMREAD_UNCHANGED)
            self.assertEqual(decoded.ndim, 3 if color else 2)

    def test_retry_reuses_header_reads_and_finished_300dpi_manifest(self):
        with patch.object(sys, 'path', [str(MODULE), *sys.path]):
            import image_stream
        number = 'CN1577321B'
        with tempfile.TemporaryDirectory() as folder, pymupdf.open() as doc:
            doc.new_page().insert_text((40, 40), number)
            page = doc.new_page()
            page.insert_text((40, 40), '说明书附图', fontname='china-s')
            page.draw_rect(pymupdf.Rect(100, 100, 300, 300))
            data = doc.tobytes()
            def run():
                return image_stream.extract(dict(publication=number, status='ready', reasons=[]),
                                            ('file', number+'.pdf', data), Path(folder), False, None)
            reader = image_stream.pdf.TextReader(False)
            reader.fast_drawing = reader.reuse_caption_ocr = True
            figures = image_stream.pdf.figure_module()
            extract_figures = figures.extract_figures
            def retry(*args, **kwargs):
                return [] if args[4].dpi == 220 else extract_figures(*args, **kwargs)
            with patch.object(image_stream, 'reader', reader), \
                    patch.object(reader, 'read', wraps=reader.read) as read, \
                    patch.object(figures, 'extract_figures', side_effect=retry) as calls:
                result = run()
                self.assertEqual(result['status'], 'ready', result)
                self.assertEqual(read.call_count, 3)
                self.assertEqual(calls.call_count, 2)
                self.assertEqual(run()['pdfManifest'], result['pdfManifest'])
                self.assertEqual(calls.call_count, 2)

    def test_direct_and_cache_bounds(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            with patch.dict(os.environ, HISTORY_IMAGE_CACHE_MODE='direct'):
                self.assertIsNone(cache_module.cache_directory(root / 'source.zip', root, 'test'))
            with patch.dict(os.environ, HISTORY_IMAGE_CACHE_MODE='auto', HISTORY_IMAGE_CACHE_DIR=str(root / 'ssd')):
                self.assertIsNone(cache_module.cache_directory(root / 'source.zip', root, 'test'))
            prefetched = threading.Event()
            def pairs():
                for index in range(5):
                    if index == 2:
                        prefetched.set()
                    yield {'publication': f'CN123456{index}B'}, ('archive', 'name', b'1234')
            batches = cache_module.staged_batches(pairs(), root, 9, 500, reserve=0)
            first = next(batches)
            self.assertTrue(prefetched.wait(5))
            self.assertEqual(len(first), 2)
            self.assertEqual([len(batch) for batch in batches], [2, 1])
            with self.assertRaises(ValueError):
                cache_module.acknowledge(first, '["CN9999999B"]')
            self.assertTrue(first[0][1][2].is_file())
            with self.assertRaises(OSError):
                next(cache_module.staged_batches(pairs(), root, 9, 500, reserve=10**18))

    def test_archive_order_and_resume(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / 'input'
            source.mkdir()
            numbers = ['CN1577323B', 'CN1577321B', 'CN1577322B']
            for number in numbers:
                with pymupdf.open() as doc:
                    doc.new_page().insert_text((40, 40), number)
                    page = doc.new_page()
                    page.insert_text((40, 40), '说明书附图', fontname='china-s')
                    page.draw_rect(pymupdf.Rect(100, 100, 300, 300))
                    doc.save(root / (number + '.pdf'))
            with zipfile.ZipFile(source / 'a.zip', 'w', zipfile.ZIP_DEFLATED) as archive:
                for n in numbers[:2]:
                    archive.write(root / (n + '.pdf'), 'nested/' + n + '.pdf')
            with tarfile.open(source / 'b.tar.gz', 'w:gz') as archive:
                for n in numbers[1:]:
                    archive.add(root / (n + '.pdf'), arcname=n + '.pdf')
            config = dict(stage='images', ocr=False, pdfPath=str(source), noDrawingNumbers=[], limit=0)
            settings = root / 'config.json'
            settings.write_text(json.dumps(config), encoding='utf-8')
            rows = [dict(publication=n, kind='B', application='', date='2008-01-01',
                         grantDate='', title='test') for n in numbers]
            rows[2]['keepPng'] = True
            (root / 'database-records.jsonl').write_text(
                ''.join(json.dumps(r)+'\n' for r in rows), encoding='utf-8')
            prepare = [sys.executable, '-B', MODULE / 'prepare.py', '--config', settings,
                       '--output', root, '--image-plan']
            with patch.dict(os.environ, HISTORY_IMAGE_FORMAT='jpg', HISTORY_IMAGE_PNG='fast'):
                subprocess.run(prepare+['--keys'], check=True)
            subprocess.run(prepare, check=True)
            def run(offset):
                return subprocess.run([sys.executable, '-B', MODULE / 'image_stream.py', root, str(offset)],
                                      capture_output=True, encoding='utf-8', errors='replace')
            result = run(0)
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
            records = [json.loads(line) for line in result.stdout.splitlines()]
            self.assertEqual([r['publication'] for r in records], numbers)
            self.assertEqual([r['status'] for r in records], ['ready','blocked','ready'])
            self.assertFalse((root / 'unpacked').exists())
            self.assertTrue(list((root / 'image-index').glob('*.gzi')))
            manifest_index = next((root / 'image-index').glob('*.jsonl'))
            positions = [json.loads(line) for line in manifest_index.read_text(encoding='utf-8').splitlines()]
            self.assertGreater(positions[-1][2], 0)
            indexed_at = manifest_index.stat().st_mtime_ns
            manifest = json.loads(Path(records[0]['pdfManifest']).read_text(encoding='utf-8'))
            self.assertEqual(manifest['dpi'], 220)
            self.assertEqual(manifest['jpeg_quality'], 95)
            for image in manifest['images']:
                self.assertTrue(image['file_name'].endswith('.jpg'))
                jpg = Path(records[0]['pdfManifest']).parent / image['file_name']
                self.assertTrue(jpg.read_bytes().startswith(b'\xff\xd8\xff'))
            kept = json.loads(Path(records[2]['pdfManifest']).read_text(encoding='utf-8'))
            self.assertEqual(kept.get('png_encoding'), 'adaptive-v1')
            self.assertTrue(all(i['file_name'].endswith('.png') for i in kept['images']))
            self.assertFalse(manifest['include_body_figures'])
            self.assertEqual(json.loads(run(2).stdout)['publication'], numbers[2])
            self.assertEqual(manifest_index.stat().st_mtime_ns, indexed_at)
            # Older jobs only have records.jsonl and the original source fingerprint.
            manifest_index.rename(root / 'old-manifest.jsonl')
            self.assertEqual(json.loads(run(2).stdout)['publication'], numbers[2])
            self.assertTrue(manifest_index.exists())
            cache = root / 'ssd'
            env = dict(os.environ, HISTORY_IMAGE_CACHE_MODE='cache', HISTORY_IMAGE_CACHE_DIR=str(cache),
                       HISTORY_IMAGE_MEMORY_MB='0')
            def cached(offset, ack):
                return subprocess.run([sys.executable, '-B', MODULE / 'image_stream.py', root,
                                       str(offset), '--cache-protocol'],
                                      input=ack, env=env, capture_output=True, encoding='utf-8',
                                      errors='replace', timeout=90)
            stopped = cached(0, '')
            self.assertNotEqual(stopped.returncode, 0)
            self.assertEqual({f.stem for f in cache.rglob('*.pdf')}, {numbers[0], numbers[2]})
            completed = cached(0, json.dumps([numbers[0]]) + '\n')
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
            events = [json.loads(line) for line in completed.stdout.splitlines()]
            self.assertTrue(events[0]['cacheStart'])
            self.assertTrue(events[-1]['_cacheEnd'])
            self.assertEqual([r['publication'] for r in events[1:]], numbers)
            self.assertEqual([f.stem for f in cache.rglob('*.pdf')], [numbers[2]])
            resumed = cached(2, json.dumps([numbers[2]]) + '\n')
            self.assertEqual(resumed.returncode, 0, resumed.stdout + resumed.stderr)
            self.assertFalse(list(cache.rglob('*.pdf')))
            self.assertTrue((source / 'a.zip').exists())
            self.assertTrue((source / 'b.tar.gz').exists())
            # No JPEG setting in a legacy plan, even if the current default has changed.
            plan_file = root / 'image-source.json'
            plan = json.loads(plan_file.read_text(encoding='utf-8'))
            plan.pop('jpeg_quality')
            plan_file.write_text(json.dumps(plan), encoding='utf-8')
            legacy = run(0)
            self.assertEqual(legacy.returncode, 0, legacy.stdout + legacy.stderr)
            png = json.loads(Path(records[0]['pdfManifest']).read_text(encoding='utf-8'))
            self.assertTrue(all(i['file_name'].endswith('.png') for i in png['images']))
            (source / 'new.pdf').write_bytes(b'changed')
            self.assertNotEqual(run(2).returncode, 0)
