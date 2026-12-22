import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

import pymupdf

MODULE = Path(__file__).resolve().parents[1]


class ImageStreamTest(unittest.TestCase):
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
            (source / 'new.pdf').write_bytes(b'changed')
            self.assertNotEqual(run(2).returncode, 0)
