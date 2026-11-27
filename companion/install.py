"""Install the Firefox native messaging companion for the current Windows user."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import uuid

SOURCE = Path(__file__).resolve().parent
ADDON_ID = '{21d7775e-3b5a-4ed3-b43f-958e131d143d}'
HOST_NAME = 'youtube_cinema_buffer'
VERSION = '1.3.1'


def verify(source):
    required = ['runtime/python.exe', 'node.exe', 'host.py', 'media_index.py',
                'vendor/yt_dlp/__init__.py', 'vendor/yt_dlp_ejs/__init__.py']
    for name in required:
        if not (source / name).is_file():
            raise RuntimeError('The companion package is incomplete: ' + name)
    code = ("import sys;from pathlib import Path;p=Path(sys.argv[1]);"
            "sys.path.insert(0,str(p/'vendor'));import yt_dlp,yt_dlp_ejs;"
            "print(yt_dlp.version.__version__)")
    subprocess.run([str(source/'runtime'/'python.exe'), '-c', code, str(source)], check=True,
                   stdin=subprocess.DEVNULL, timeout=30)
    subprocess.run([str(source/'node.exe'), '--version'], check=True, stdin=subprocess.DEVNULL, timeout=30)


def main():
    if sys.platform != 'win32':
        raise RuntimeError('This companion installer supports 64-bit Windows only')
    verify(SOURCE)
    if '--verify-only' in sys.argv:
        print('Companion runtime verified.')
        return
    import winreg
    base = (Path(os.environ['LOCALAPPDATA']) / 'YouTubeCinemaMode').resolve()
    base.mkdir(parents=True, exist_ok=True)
    destination = base / ('companion-' + VERSION + '-' + uuid.uuid4().hex[:8])
    if destination.parent != base or destination.exists():
        raise RuntimeError('Invalid companion installation directory')
    try:
        shutil.copytree(SOURCE, destination, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
        launcher = destination / 'host.bat'
        launcher.write_text('@echo off\r\n'
                            'set "YTC_NODE=%~dp0node.exe"\r\n'
                            '"%~dp0runtime\\python.exe" -u "%~dp0host.py"\r\n', encoding='utf-8')
        manifest = destination / (HOST_NAME + '.json')
        manifest.write_text(json.dumps({'name': HOST_NAME, 'description': 'YouTube Cinema Mode cache companion',
                                        'path': str(launcher), 'type': 'stdio',
                                        'allowed_extensions': [ADDON_ID]}, indent=2), encoding='utf-8')
        verify(destination)
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r'Software\Mozilla\NativeMessagingHosts' + '\\' + HOST_NAME) as key:
            winreg.SetValueEx(key, '', 0, winreg.REG_SZ, str(manifest))
        print('Cache companion installed for this Windows user.')
        print('Location:', destination)
    except Exception:
        if destination.parent == base and destination.name.startswith('companion-' + VERSION + '-'):
            shutil.rmtree(destination, ignore_errors=True)
        raise


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('Installation failed:', error, file=sys.stderr)
        sys.exit(1)
