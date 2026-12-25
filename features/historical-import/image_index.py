"""Persistent archive positions, separate from the committed record count."""
import contextlib
import hashlib
import json
import tarfile
from pathlib import Path


@contextlib.contextmanager
def tar_reader(path, index, building=False):
    with path.open('rb') as raw, contextlib.ExitStack() as stack:
        magic = raw.read(6)
        raw.seek(0)
        if magic.startswith(b'\x1f\x8b'):
            try:
                import indexed_gzip
            except ImportError as exc:
                raise ValueError('请在 PDF 环境安装 indexed_gzip 后继续') from exc
            stream = stack.enter_context(indexed_gzip.IndexedGzipFile(
                fileobj=raw, spacing=32 * 1024**2, buffer_size=1024**2))
            if not building:
                with index.open('rb') as src:
                    stream.import_index(fileobj=src)
            yield stream
            if building:
                while stream.read(1024**2):
                    pass
                part = index.with_suffix('.part')
                with part.open('wb') as dest:
                    stream.export_index(fileobj=dest)
                part.replace(index)
        elif magic.startswith((b'BZh', b'\xfd7zXZ')):
            # Other compression formats are still supported by the legacy reader.
            yield None
        else:
            yield raw


def positions(source, output, signature, pdf, progress):
    root = output / 'image-index'
    root.mkdir(exist_ok=True)
    manifest = root / (signature + '.jsonl')
    if manifest.exists():
        with manifest.open(encoding='utf-8') as src:
            for line in src:
                path, name, offset = json.loads(line)
                if '..' in Path(path).parts or not Path(path).is_relative_to(source):
                    raise ValueError('附图索引路径超出来源范围')
                yield path, name, offset
        return
    part = manifest.with_suffix('.part')
    with part.open('w', encoding='utf-8') as dest:
        for path in sorted(source.rglob('*')) if source.is_dir() else [source]:
            if not path.is_file() or not path.name.lower().endswith(('.pdf', '.zip', '.tar', '.tar.gz', '.tgz')):
                continue
            def save(name, offset=None):
                entry = (str(path), name, offset)
                print(json.dumps(entry, ensure_ascii=False), file=dest)
                return entry
            if path.name.lower().endswith(('.tar', '.tar.gz', '.tgz')):
                idx = index_path(root, signature, path)
                with tar_reader(path, idx, building=True) as stream:
                    if stream is not None:
                        progress(f'正在建立 {path.name} 的附图定位索引…')
                        last = 0
                        with tarfile.open(fileobj=stream, mode='r|', bufsize=1024**2) as archive:
                            for member in archive:
                                if member.offset - last >= 1024**3:
                                    last = member.offset
                                    progress(f'{path.name} 已索引 {last / 1024**3:.1f} GiB 解压数据…')
                                if member.isfile() and member.name.lower().endswith('.pdf'):
                                    yield save(member.name, member.offset)
                        continue
            for _, name in pdf.pdf_names(path, 9999):
                yield save(name)
    part.replace(manifest)


def index_path(root, signature, path):
    key = hashlib.sha256((signature + str(path)).encode()).hexdigest()
    return root / (key + '.gzi')


def selected_entries(source, output, signature, pdf, targets, progress):
    if not targets:
        return
    first = {}
    for i, (path, name, offset) in enumerate(positions(source, output, signature, pdf, progress), 1):
        if pdf.patent_number(name) in targets:
            first.setdefault(path, offset)
        if i % 10000 == 0:
            progress(f'已核对 {i} 个 PDF 的索引位置…')
    for path, offset in first.items():
        path = Path(path)
        if not path.resolve().is_relative_to(source.resolve()):
            raise ValueError('附图来源路径异常')
        if offset is None:
            yield from pdf.prepared_pdf_entries(path, 9999, 100 * 1024**2, None, targets)
        else:
            idx = index_path(output / 'image-index', signature, path)
            with tar_reader(path, idx) as stream:
                stream.seek(offset)
                with tarfile.open(fileobj=stream, mode='r|', bufsize=1024**2) as archive:
                    yield from pdf.selected_tar_entries(archive, path, targets, 100 * 1024**2)
