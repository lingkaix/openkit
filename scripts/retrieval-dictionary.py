#!/usr/bin/env python3
"""Supply the one pinned IPADIC archive before Cargo can run its build script."""
import argparse
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import tarfile
import urllib.parse
import urllib.request

URL = 'https://Lindera.dev/mecab-ipadic-2.7.0-20250920.tar.gz'
SHA256 = 'a7ba9f645ffe7094e56ae1c4a81d100df8fbb1e28bbe1792622e9728e162db3d'
CACHE_VERSION = '5.3.0-fmt2'
DOWNLOAD_TIMEOUT_SECONDS = 30
MAX_ARCHIVE_BYTES = 32 * 1024 * 1024


def download(url: str, destination: Path) -> None:
    """Download the pinned archive with bounded timeout and size into a stage path."""
    parsed = urllib.parse.urlparse(url)
    is_loopback_http = parsed.scheme == 'http' and parsed.hostname in {
        '127.0.0.1',
        'localhost',
        '::1',
    }
    if parsed.scheme != 'https' and not is_loopback_http:
        raise ValueError('Retrieval Kernel: IPADIC download URL must use https or loopback http')
    request = urllib.request.Request(url, headers={'User-Agent': 'openkit-retrieval-dictionary/1'})
    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler({}))
        if is_loopback_http
        else urllib.request.build_opener()
    )
    total = 0
    with opener.open(request, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:
        with destination.open('wb') as output:
            while True:
                chunk = response.read(64 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_ARCHIVE_BYTES:
                    raise ValueError('Retrieval Kernel: IPADIC download exceeded size limit')
                output.write(chunk)


def supply(cache: Path, supplied: Path | None, url: str, notice: Path | None) -> None:
    """Reuse a verified cached archive offline or populate and verify it on a cache miss."""
    archive = cache / CACHE_VERSION / URL.rsplit('/', 1)[1]
    archive.parent.mkdir(parents=True, exist_ok=True)
    with (cache / '.supply.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if archive.is_symlink():
            raise ValueError('Retrieval Kernel: cached IPADIC archive cannot be a symlink')
        if archive.exists():
            verify(archive)
        else:
            temporary = archive.with_suffix(f'.{os.getpid()}.stage')
            try:
                if supplied is not None:
                    verify(supplied)
                    shutil.copyfile(supplied, temporary)
                else:
                    download(url, temporary)
                verify(temporary)
                temporary.replace(archive)
            except BaseException:
                temporary.unlink(missing_ok=True)
                raise
    verify(archive)
    if notice:
        with tarfile.open(archive, 'r:gz') as bundle:
            names = [item for item in bundle.getmembers()
                     if item.name.rsplit('/', 1)[-1] == 'COPYING' and item.isfile()]
            if len(names) != 1 or names[0].size > 64 * 1024:
                raise ValueError('Retrieval Kernel: pinned dictionary COPYING notice unavailable')
            source = bundle.extractfile(names[0])
            if source is None:
                raise ValueError('Retrieval Kernel: dictionary notice unreadable')
            notice.parent.mkdir(parents=True, exist_ok=True)
            notice.write_bytes(source.read())
    print(f'IPADIC {CACHE_VERSION}: verified {SHA256}')


def verify(archive: Path) -> None:
    """Reject changed supply before the Lindera build script can observe it."""
    with archive.open('rb') as source:
        actual = hashlib.file_digest(source, 'sha256').hexdigest()
    if actual != SHA256:
        raise ValueError('Retrieval Kernel: IPADIC archive SHA-256 mismatch')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=Path, required=True)
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--url', default=URL)
    parser.add_argument('--notice', type=Path)
    args = parser.parse_args()
    supply(args.cache, args.archive, args.url, args.notice)
