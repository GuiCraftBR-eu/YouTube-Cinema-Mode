"""Package the Windows cache companion and its verified local runtimes."""
from pathlib import Path
import hashlib
import shutil
import subprocess
import uuid
import zipfile

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / 'research' / '.buffer-lab'
STAGE = LAB / ('companion-package-' + uuid.uuid4().hex[:8])
OUTPUT = ROOT / 'dist' / 'YouTube-Cinema-Mode-Cache-Companion-1.3.4-Windows.zip'
PYTHON_SHA256 = '8d4d3590c10449d78aa4375f534e6d5f3027d67fdc362dd1a882279db6f90fdf'
NODE_SHA256 = 'bb819d6eb8f5bfda294bbc83a7e4ec6539da67c4233d54b0d655b9248b15e29d'


def verified(path, digest):
    actual = hashlib.sha256(path.read_bytes()).hexdigest()
    if actual != digest:
        raise RuntimeError(f'Runtime checksum did not match: {path.name}')


def main():
    verified(LAB / 'python-embed.zip', PYTHON_SHA256)
    verified(LAB / 'node-win-x64.zip', NODE_SHA256)
    STAGE.mkdir()
    runtime = STAGE / 'runtime'
    runtime.mkdir()
    with zipfile.ZipFile(LAB / 'python-embed.zip') as archive:
        for item in archive.infolist():
            target = (runtime / item.filename).resolve()
            if not target.is_relative_to(runtime.resolve()):
                raise RuntimeError('Unsafe Python archive path')
            archive.extract(item, runtime)
    with zipfile.ZipFile(LAB / 'node-win-x64.zip') as archive:
        for name, dest in [('node-v22.20.0-win-x64/node.exe', 'node.exe'),
                           ('node-v22.20.0-win-x64/LICENSE', 'NODE-LICENSE.txt')]:
            (STAGE / dest).write_bytes(archive.read(name))
    vendor = STAGE / 'vendor'
    vendor.mkdir()
    dependencies = ROOT / 'research' / '.buffer-deps'
    for name in ['yt_dlp', 'yt_dlp_ejs', 'yt_dlp-2026.11.23.dist-info', 'yt_dlp_ejs-0.8.0.dist-info']:
        shutil.copytree(dependencies / name, vendor / name, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    for name in ['host.py', 'media_index.py', 'install.py']:
        shutil.copy2(ROOT / 'companion' / name, STAGE / name)
    (STAGE / 'Install Cache Companion.bat').write_text('@echo off\r\n'
        '"%~dp0runtime\\python.exe" "%~dp0install.py"\r\n'
        'if errorlevel 1 (echo Installation failed. & pause & exit /b 1)\r\n'
        'echo You can close this window.\r\npause\r\n', encoding='utf-8')
    (STAGE / 'README.txt').write_text('YouTube Cinema Mode cache companion for Windows.\n'
        'Extract this archive and run Install Cache Companion.bat once for your Windows user.\n'
        'The companion stores temporary video pieces under LocalAppData/YouTubeCinemaMode/cache.\n'
        'Open the extension toolbar popup to configure and enable buffering.\n'
        'Signed-in video support requires the separate opt-in in that popup.\n'
        'Selected YouTube cookies stay in memory and are never written to a cookie file.\n'
        'It supports Firefox extension {21d7775e-3b5a-4ed3-b43f-958e131d143d}.\n'
        'Only finished videos with matching supported formats can be cached.\n', encoding='utf-8')
    subprocess.run([str(runtime / 'python.exe'), str(STAGE / 'install.py'), '--verify-only'], check=True)
    OUTPUT.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(OUTPUT, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for path in sorted(STAGE.rglob('*')):
            if path.is_file() and '__pycache__' not in path.parts and path.suffix != '.pyc':
                archive.write(path, path.relative_to(STAGE).as_posix())
    with zipfile.ZipFile(OUTPUT) as archive:
        if archive.testzip():
            raise RuntimeError('Companion archive failed integrity check')
    (LAB / 'latest-stage.txt').write_text(str(STAGE), encoding='utf-8')
    print(f'Built {OUTPUT}')


if __name__ == '__main__':
    main()
