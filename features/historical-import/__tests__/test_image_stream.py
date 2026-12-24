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
            (root / 'database-records.jsonl').write_text(
                ''.join(json.dumps(r)+'\n' for r in rows), encoding='utf-8')
            prepare = [sys.executable, '-B', MODULE / 'prepare.py', '--config', settings,
                       '--output', root, '--image-plan']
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
            manifest = json.loads(Path(records[0]['pdfManifest']).read_text(encoding='utf-8'))
            self.assertEqual(manifest['dpi'], 220)
            self.assertFalse(manifest['include_body_figures'])
            self.assertEqual(json.loads(run(2).stdout)['publication'], numbers[2])
            cache = root / 'ssd'
            env = dict(os.environ, HISTORY_IMAGE_CACHE_MODE='cache', HISTORY_IMAGE_CACHE_DIR=str(cache))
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
            (source / 'new.pdf').write_bytes(b'changed')
            self.assertNotEqual(run(2).returncode, 0)
