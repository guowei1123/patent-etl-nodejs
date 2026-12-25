"""Bounded SSD staging for historical image imports. Only the reader opens archives."""
import hashlib
import json
import os
import re
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def is_hdd(source):
    if os.name != 'nt' or len(source.drive) != 2 or not source.drive[0].isascii() or not source.drive[0].isalpha():
        return False
    # Do not guess that an unclassified disk is mechanical.
    script = (f'$disk=Get-Partition -DriveLetter {source.drive[0]} | Get-Disk; '
              'Get-PhysicalDisk | Where-Object { $_.DeviceId -eq $disk.Number } | '
              'ForEach-Object { $_.MediaType.ToString() }')
    try:
        result = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                                capture_output=True, timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)
        return result.returncode == 0 and result.stdout.strip() == b'HDD'
    except (OSError, subprocess.TimeoutExpired):
        return False


def cache_directory(source, output, fingerprint):
    mode = os.getenv('HISTORY_IMAGE_CACHE_MODE', 'auto').strip().lower()
    if mode not in ('auto', 'direct', 'cache'):
        raise ValueError('附图缓存模式无效')
    if mode == 'direct':
        return None
    source = source.resolve()
    if mode == 'auto' and (os.name != 'nt' or source.suffix.lower() == '.pdf'):
        return None
    root = Path(os.getenv('HISTORY_IMAGE_CACHE_DIR') or r'D:\PatentImageCache').resolve()
    if mode == 'auto' and (root.drive == source.drive or not is_hdd(source)):
        return None
    if root.is_relative_to(source):
        raise ValueError('缓存目录不能放在来源目录内')
    task = hashlib.sha256(str(output.resolve()).encode()).hexdigest()[:24]
    folder = root / task / fingerprint
    folder.mkdir(parents=True, exist_ok=True)
    if folder.resolve() != folder:
        raise ValueError('缓存路径异常')
    return folder


def available_memory():
    if os.name == 'nt':
        import ctypes
        status = (ctypes.c_ulonglong * 8)(64)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return status[2]
    elif hasattr(os, 'sysconf'):
        try:
            return os.sysconf('SC_AVPHYS_PAGES') * os.sysconf('SC_PAGE_SIZE')
        except (ValueError, OSError):
            pass
    return None


def staged_batches(pairs, folder, limit, count, reserve=1024**3, memory_limit=0, submit=None):
    """One reader prepares the next slot while workers consume the current slot."""
    carry = None

    def fill():
        nonlocal carry
        batch = []
        jobs = []
        memory = 0
        size = 0
        while len(batch) < count:
            pair = carry if carry is not None else next(pairs, None)
            carry = None
            if pair is None:
                break
            record, entry = pair
            if entry is not None and entry[2] is not None:
                origin, name, data = entry
                if len(data) > limit:
                    raise ValueError('单件 PDF 超过缓存上限')
                if size + len(data) > limit:
                    carry = pair
                    break
                # Never derive a filesystem path from an archive member name.
                number = record['publication']
                if not re.fullmatch(r'CN[0-9]{7,12}[ABCUSY][0-9]?', number):
                    raise ValueError('公开号格式异常')
                path = folder / (number + '.pdf')
                temp = path.with_suffix('.part')
                if path.is_symlink() or temp.is_symlink():
                    raise ValueError('缓存文件路径异常')
                size += len(data)
                if (memory + len(data) <= memory_limit and len(data) <= 2 * 1024**2
                        and not path.exists() and (available_memory() or 0) >= 2 * 1024**3):
                    memory += len(data)
                else:
                    if shutil.disk_usage(folder).free < reserve + len(data):
                        raise OSError(28, '缓存空间不足')
                    if temp.exists():
                        temp.unlink()
                    with temp.open('xb') as stream:
                        stream.write(data)
                    temp.replace(path)
                    entry = origin, name, path
            if submit:
                jobs.append(submit(record, entry))
            batch.append((record, entry))
        return (batch, jobs) if submit and batch else batch

    with ThreadPoolExecutor(max_workers=1) as reader:
        future = reader.submit(fill)
        while batch := future.result():
            future = reader.submit(fill)
            yield batch


def acknowledge(batch, line):
    if not line:
        raise ValueError('没有收到提交确认，保留缓存')
    sent = {record['publication'] for record, _ in batch}
    reply = json.loads(line)
    if not isinstance(reply, list) or not set(reply).issubset(sent):
        raise ValueError('提交确认与缓存不匹配')
    success = set(reply)
    for record, entry in batch:
        if record['publication'] in success and entry and isinstance(entry[2], Path):
            entry[2].unlink(missing_ok=True)
