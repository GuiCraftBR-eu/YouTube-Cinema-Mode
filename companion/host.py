"""Firefox native messaging host for the temporary YouTube media cache."""
from __future__ import annotations

import base64
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import re
import shutil
import struct
import sys
import tempfile
import threading
import time
import uuid
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
for dependency_dir in (HERE / 'vendor', HERE.parent / 'research' / '.buffer-deps'):
    if dependency_dir.exists():
        sys.path.insert(0, str(dependency_dir))
        break
import yt_dlp
from yt_dlp.networking.common import Request
from yt_dlp.networking.exceptions import HTTPError
from media_index import mp4_segments, webm_init_without_colour, webm_segments

HOST_VERSION = '1'
MAX_MESSAGE = 512 * 1024
MAX_CHUNK = 192 * 1024
MAX_CACHE = 20_000_000_000
MAX_AHEAD = 3 * 60 * 60
MAX_SEGMENT = 32 * 1024 * 1024
VIDEO_ID = re.compile(r'^[A-Za-z0-9_-]{11}$')
SESSION_ID = re.compile(r'^[a-f0-9]{32}$')
FORMAT_ID = re.compile(r'^\d{1,5}$')
COOKIE_NAME = re.compile(r'^[A-Za-z0-9_\-]{1,128}$')
SIGNIN_COOKIES = frozenset({
    'SAPISID', 'APISID', 'HSID', 'SSID', 'SID', 'SIDCC', 'LOGIN_INFO',
    '__Secure-1PAPISID', '__Secure-3PAPISID', '__Secure-1PSID', '__Secure-3PSID',
    '__Secure-1PSIDTS', '__Secure-3PSIDTS', '__Secure-1PSIDCC', '__Secure-3PSIDCC',
    'VISITOR_INFO1_LIVE', 'VISITOR_PRIVACY_METADATA', 'PREF', 'CONSENT', 'SOCS', 'YSC'
})
MAX_AVAILABILITY_WAIT = 30


class FriendlyError(ValueError):
    pass


class QuietLogger:
    def debug(self, _message): pass
    def warning(self, _message): pass
    def error(self, _message): pass


def add_youtube_cookies(ydl, cookies):
    """Load explicitly authorized YouTube cookies into an in-memory jar only."""
    if not isinstance(cookies, list) or len(cookies) > 100:
        raise FriendlyError('Invalid YouTube sign-in data')
    if len(json.dumps(cookies, ensure_ascii=True)) > 250000:
        raise FriendlyError('YouTube sign-in data is too large')
    for item in cookies:
        if not isinstance(item, dict):
            raise FriendlyError('Invalid YouTube sign-in data')
        name, value, domain = item.get('name'), item.get('value'), item.get('domain')
        path = item.get('path', '/')
        if (not isinstance(name, str) or not COOKIE_NAME.fullmatch(name) or name not in SIGNIN_COOKIES or
            not isinstance(value, str) or len(value) > 8192 or any(c in value for c in '\r\n;') or
            not isinstance(domain, str) or domain.lstrip('.') not in ('youtube.com', 'www.youtube.com') or
            not isinstance(path, str) or not path.startswith('/') or len(path) > 2048 or
            any(c in path for c in '\r\n;')):
            raise FriendlyError('Invalid YouTube sign-in data')
        session = bool(item.get('session', False))
        expiry = item.get('expirationDate')
        if not session and expiry is not None:
            try:
                expiry = int(expiry)
            except (TypeError, ValueError, OverflowError):
                raise FriendlyError('Invalid YouTube sign-in data') from None
        else:
            expiry = None
        cookie = http.cookiejar.Cookie(
            version=0, name=name, value=value, port=None, port_specified=False,
            domain=domain, domain_specified=not bool(item.get('hostOnly', False)),
            domain_initial_dot=domain.startswith('.'), path=path, path_specified=True,
            secure=True, expires=expiry, discard=expiry is None, comment=None,
            comment_url=None, rest={'HttpOnly': None} if item.get('httpOnly') else {}, rfc2109=False)
        ydl.cookiejar.set_cookie(cookie)


def safe_error(error):
    """Describe common failures without exposing URLs, cookies, or tokens."""
    if isinstance(error, FriendlyError):
        return str(error)[:160]
    text = str(error).lower()
    if any(phrase in text for phrase in ('members-only', 'join this channel', 'members only')):
        return 'This video requires an account with channel membership. Enable signed-in access.'
    if any(phrase in text for phrase in ('sign in to confirm', 'sign in to access', 'login required', 'age-restricted')):
        return 'YouTube requires a signed-in account for this video. Enable signed-in access.'
    if getattr(error, 'status', None) == 403:
        return 'YouTube rejected this media request. Try again or enable signed-in access.'
    if getattr(error, 'status', None) == 429:
        return 'YouTube temporarily limited requests. Please try again later.'
    if isinstance(error, (OSError, TimeoutError)):
        return 'The cache helper could not access the network or temporary storage.'
    return 'The cache helper could not complete the request.'


def _lock(file):
    file.seek(0)
    if os.name == 'nt':
        import msvcrt
        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


def _unlock(file):
    file.seek(0)
    if os.name == 'nt':
        import msvcrt
        msvcrt.locking(file.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl
        fcntl.flock(file.fileno(), fcntl.LOCK_UN)


def _temp_root():
    override = os.environ.get('YTC_CACHE_ROOT')
    return Path(override) if override else Path(os.environ.get('LOCALAPPDATA', tempfile.gettempdir())) / 'YouTubeCinemaMode' / 'cache'


class Host:
    def __init__(self, root=None):
        self.root = (Path(root) if root else _temp_root()).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self._remove_orphans()
        self.run = self.root / ('run-' + uuid.uuid4().hex)
        self.run.mkdir()
        self.lease = (self.run / '.lock').open('w+b')
        self.lease.write(b'1')
        self.lease.flush()
        _lock(self.lease)
        self.sessions = {}
        self.used = 0
        self.stop_reaper = threading.Event()
        self.reaper = threading.Thread(target=self._reap, daemon=True)
        self.reaper.start()

    def _reap(self):
        while not self.stop_reaper.wait(30):
            self._remove_orphans()

    def _remove_orphans(self):
        for item in self.root.iterdir():
            if not item.name.startswith('run-') or item.is_symlink() or not item.is_dir():
                continue
            marker = item / '.lock'
            if not marker.exists():
                if time.time() - item.stat().st_mtime > 60:
                    shutil.rmtree(item, ignore_errors=True)
                continue
            lease = None
            try:
                lease = marker.open('r+b')
                _lock(lease)
                _unlock(lease)
                lease.close()
                lease = None
                shutil.rmtree(item, ignore_errors=True)
            except (OSError, PermissionError):
                pass
            finally:
                if lease:
                    lease.close()

    def close(self):
        self.stop_reaper.set()
        self.reaper.join(timeout=2)
        for session in list(self.sessions):
            self.drop(session)
        try:
            _unlock(self.lease)
        finally:
            self.lease.close()
        shutil.rmtree(self.run, ignore_errors=True)

    @staticmethod
    def limits(data):
        seconds = float(data.get('seconds', 0))
        ahead = float(data.get('ahead', 0))
        limit = int(data.get('maxBytes', 0))
        if not (0 <= seconds < 100_000_000 and 1 <= ahead <= MAX_AHEAD and 1_000_000 <= limit <= MAX_CACHE):
            raise FriendlyError('Invalid playback or cache limits')
        return seconds, ahead, limit

    @staticmethod
    def _range(ydl, fmt, offset, length):
        if not (0 <= offset and 0 < length <= MAX_SEGMENT):
            raise FriendlyError('Invalid byte range')
        url = fmt.get('url', '')
        parsed = urlsplit(url)
        if parsed.scheme != 'https' or not parsed.hostname or not parsed.hostname.endswith('.googlevideo.com'):
            raise FriendlyError('Unsupported media source')
        available_at = fmt.get('available_at')
        if isinstance(available_at, (int, float)):
            delay = available_at - time.time()
            if delay > MAX_AVAILABILITY_WAIT:
                raise FriendlyError('This media is not available yet. Please try again shortly.')
            if delay > 0:
                time.sleep(delay + 0.5)
        headers = dict(fmt.get('http_headers') or {})
        headers['Range'] = f'bytes={offset}-{offset+length-1}'
        response = ydl.urlopen(Request(url, headers=headers))
        expected = f'bytes {offset}-{offset+length-1}/'
        content_range = response.headers.get('Content-Range') or ''
        if response.status != 206 or not content_range.startswith(expected):
            response.close()
            raise FriendlyError('The server did not return the requested media range')
        total = content_range.rsplit('/', 1)[-1]
        if total.isdigit() and int(total) >= offset + length:
            fmt['filesize'] = int(total)
        return response

    def _small_range(self, ydl, fmt, offset, length):
        if length > 1024 * 1024:
            raise FriendlyError('Media index is too large')
        with self._range(ydl, fmt, offset, length) as response:
            body = response.read(length + 1)
        if len(body) != length:
            raise FriendlyError('Incomplete media index')
        return body

    def _track(self, ydl, info, description, kind, duration):
        requested = str(description.get('format', ''))
        checksum = str(description.get('initHash', ''))
        candidates = description.get('candidates')
        if not FORMAT_ID.fullmatch(requested) or not re.fullmatch(r'[a-f0-9]{64}', checksum):
            raise FriendlyError('Missing player format information')
        if not isinstance(candidates, list) or len(candidates) > 16:
            raise FriendlyError('Invalid player format information')
        formats = [f for f in info.get('formats', []) if str(f.get('format_id', '')).split('-')[0] == requested
                   and f.get('protocol') == 'https' and not f.get('has_drm')]
        request_error = None
        matched_version = False
        for fmt in formats:
            if kind == 'video' and fmt.get('vcodec') in (None, 'none'):
                continue
            if kind == 'audio' and fmt.get('acodec') in (None, 'none'):
                continue
            url = fmt.get('url', '')
            lmt = parse_qs(urlsplit(url).query).get('lmt', [''])[0]
            candidate = next((c for c in candidates if str(c.get('lmt', '')) == lmt), None)
            if not candidate:
                continue
            matched_version = True
            try:
                init_offset = int(candidate['initStart'])
                init_length = int(candidate['initEnd']) - init_offset + 1
                index_offset = int(candidate['indexStart'])
                index_length = int(candidate['indexEnd']) - index_offset + 1
                if init_offset != 0 or not (0 < init_length <= 65536 and 0 < index_length <= 1048576):
                    continue
                init = self._small_range(ydl, fmt, init_offset, init_length)
                expected_hash = str(candidate.get('initHash', checksum))
                actual_hash = hashlib.sha256(init).hexdigest()
                is_webm = init.startswith(b'\x1a\x45\xdf\xa3')
                playback_init = webm_init_without_colour(init) if is_webm and kind == 'video' else None
                playback_hash = hashlib.sha256(playback_init).hexdigest() if playback_init else None
                matches = re.fullmatch(r'[a-f0-9]{64}', expected_hash) and expected_hash in (actual_hash, playback_hash)
                if not matches and 'initHash' not in candidate:
                    # Versions through 1.3.2 hashed every audio variant with
                    # the first candidate's header length. Verify that prefix
                    # while retaining this track's complete initialization hash.
                    legacy_length = int(candidates[0]['initEnd']) + 1
                    matches = 0 < legacy_length <= init_length and hashlib.sha256(init[:legacy_length]).hexdigest() == checksum
                if not matches:
                    continue
                index = self._small_range(ydl, fmt, index_offset, index_length)
                if is_webm:
                    segments = webm_segments(init, index, int(fmt['filesize']), duration)
                elif len(init) > 8 and init[4:8] == b'ftyp':
                    segments = mp4_segments(index, index_offset)
                else:
                    continue
                return {'fmt': fmt, 'segments': segments, 'files': {}, 'kind': kind,
                        'format': requested, 'initHash': actual_hash, 'playbackInitHash': playback_hash, 'lmt': lmt}
            except HTTPError as error:
                request_error = error
                continue
            except FriendlyError as error:
                request_error = error
                continue
            except (ValueError, KeyError, OSError):
                continue
        if request_error is not None:
            raise request_error
        if formats and not matched_version:
            raise FriendlyError(f'YouTube returned a different {kind} track version. Try changing quality.')
        raise FriendlyError(f'No matching {kind} track is available')

    @staticmethod
    def _all_tracks(session):
        return session.get('cachedTracks', session['tracks']).values()

    @staticmethod
    def _cached_track(session, description, kind):
        for track in Host._all_tracks(session):
            if track['kind'] != kind or track.get('format') != str(description.get('format', '')):
                continue
            for candidate in description.get('candidates', []):
                checksum = candidate.get('initHash', description.get('initHash'))
                if (str(candidate.get('lmt', '')) == track.get('lmt') and checksum and
                        checksum in (track.get('initHash'), track.get('playbackInitHash'))):
                    return track
        return None

    def open(self, data):
        ident = str(data.get('session', ''))
        video_id = str(data.get('videoId', ''))
        if not SESSION_ID.fullmatch(ident) or not VIDEO_ID.fullmatch(video_id):
            raise FriendlyError('Invalid session or video')
        self.limits(data)
        existing = self.sessions.get(ident)
        if existing and existing.get('videoId') != video_id:
            raise FriendlyError('Cache session belongs to another video')
        node = os.environ.get('YTC_NODE') or shutil.which('node')
        node_local = HERE / 'node.exe'
        if node_local.exists():
            node = str(node_local)
        options = {'quiet': True, 'no_warnings': True, 'noplaylist': True, 'cachedir': False, 'socket_timeout': 15,
                   'logger': QuietLogger()}
        if node:
            options['js_runtimes'] = {'node': {'path': node}}
        ydl = existing['ydl'] if existing else yt_dlp.YoutubeDL(options)
        try:
            cookies = data.pop('cookies', [])
            try:
                add_youtube_cookies(ydl, cookies)
            finally:
                if isinstance(cookies, list):
                    for cookie in cookies:
                        if isinstance(cookie, dict):
                            cookie.pop('value', None)
                    cookies.clear()
            selected = {}
            cache = dict(existing.get('cachedTracks', {})) if existing else {}
            duration = existing['duration'] if existing else 0
            info = None
            for kind in ('video', 'audio'):
                description = data.get(kind) or {}
                track = self._cached_track(existing, description, kind) if existing else None
                if track is None:
                    if info is None:
                        info = ydl.extract_info('https://www.youtube.com/watch?v=' + video_id, download=False)
                        duration = float(info.get('duration') or 0)
                        if not (0 < duration < 100_000_000) or info.get('is_live') or info.get('live_status') == 'is_live':
                            raise FriendlyError('Only finished videos are supported')
                    track = self._track(ydl, info, description, kind, duration)
                cache_key = ':'.join((kind, track['format'], track['lmt'], track['initHash']))
                track['cacheKey'] = hashlib.sha256(cache_key.encode()).hexdigest()[:16]
                cache[cache_key] = track
                selected[kind] = track
            if existing:
                existing.update(tracks=selected, cachedTracks=cache, duration=duration, seconds=float(data['seconds']))
            else:
                directory = self.run / ident
                directory.mkdir()
                self.sessions[ident] = {'directory': directory, 'ydl': ydl, 'tracks': selected,
                    'cachedTracks': cache, 'videoId': video_id, 'duration': duration, 'seconds': float(data['seconds'])}
            return {'session': ident, 'duration': duration}
        except Exception:
            if not existing:
                ydl.cookiejar.clear()
                ydl.close()
            raise

    def drop(self, ident):
        session = self.sessions.pop(ident, None)
        if not session:
            return
        for track in self._all_tracks(session):
            self.used -= sum(item['size'] for item in track['files'].values())
        session['ydl'].cookiejar.clear()
        session['ydl'].close()
        shutil.rmtree(session['directory'], ignore_errors=True)
        self.used = max(0, self.used)

    def prune(self, data):
        session = self._session(data)
        seconds, _ahead, _limit = self.limits(data)
        session['seconds'] = seconds
        for track in self._all_tracks(session):
            for index, item in list(track['files'].items()):
                if track['segments'][index].end <= seconds:
                    self._delete(track, index)
        return {'bytes': self.used}

    def _delete(self, track, index):
        item = track['files'].pop(index)
        try:
            item['path'].unlink(missing_ok=True)
        finally:
            self.used -= item['size']

    def _session(self, data):
        session = self.sessions.get(str(data.get('session', '')))
        if not session:
            raise FriendlyError('Cache session is closed')
        return session

    def _trim(self, limit):
        candidates = []
        for session in self.sessions.values():
            for track in self._all_tracks(session):
                for index in track['files']:
                    segment = track['segments'][index]
                    candidates.append((segment.end-session['seconds'], track, index))
        for _, track, index in sorted(candidates, key=lambda x: x[0], reverse=True):
            if self.used <= limit:
                break
            self._delete(track, index)

    def plan(self, data):
        session = self._session(data)
        seconds, ahead, limit = self.limits(data)
        self.prune(data)
        self._trim(limit)
        tracks = {}
        for name, track in session['tracks'].items():
            tracks[name] = [{'id': i, 'start': s.start, 'end': s.end, 'size': s.length,
                             'cached': i in track['files']}
                            for i, s in enumerate(track['segments'])
                            if s.end > seconds and s.end <= seconds + ahead][:500]
        return {'tracks': tracks, 'bytes': self.used, 'limit': limit}

    def fetch(self, data):
        session = self._session(data)
        seconds, ahead, limit = self.limits(data)
        self.prune(data)
        self._trim(limit)
        name = data.get('track')
        if name not in ('video', 'audio'):
            raise FriendlyError('Invalid track')
        track = session['tracks'][name]
        index = int(data.get('id', -1))
        if index < 0 or index >= len(track['segments']):
            raise FriendlyError('Invalid segment')
        segment = track['segments'][index]
        if segment.end <= seconds or segment.end > seconds + ahead:
            raise FriendlyError('Segment is outside the requested window')
        if index in track['files']:
            return {'bytes': self.used, 'cached': True}
        if segment.length > MAX_SEGMENT or self.used + segment.length > limit:
            return {'bytes': self.used, 'full': True}
        path = session['directory'] / f'{name}-{track.get("cacheKey", "default")}-{index}.bin'
        partial = path.with_suffix('.part')
        received = 0
        try:
            with self._range(session['ydl'], track['fmt'], segment.offset, segment.length) as response, partial.open('xb') as output:
                while received < segment.length:
                    block = response.read(min(128*1024, segment.length-received))
                    if not block:
                        raise FriendlyError('Incomplete media segment')
                    output.write(block)
                    received += len(block)
                if response.read(1):
                    raise FriendlyError('Unexpected extra media data')
            partial.replace(path)
        except Exception:
            partial.unlink(missing_ok=True)
            raise
        track['files'][index] = {'path': path, 'size': received}
        self.used += received
        return {'bytes': self.used, 'cached': True}

    def read(self, data):
        session = self._session(data)
        name = data.get('track')
        if name not in ('video', 'audio'):
            raise FriendlyError('Invalid track')
        item = session['tracks'][name]['files'].get(int(data.get('id', -1)))
        offset = int(data.get('offset', -1))
        if not item or offset < 0 or offset >= item['size']:
            raise FriendlyError('Media segment is unavailable')
        with item['path'].open('rb') as source:
            source.seek(offset)
            chunk = source.read(min(MAX_CHUNK, item['size']-offset))
        return {'data': base64.b64encode(chunk).decode('ascii'), 'offset': offset,
                'size': item['size'], 'done': offset+len(chunk) == item['size']}

    def dispatch(self, data):
        action = data.get('action')
        if action == 'hello': return {'version': HOST_VERSION}
        if action == 'open': return self.open(data)
        if action == 'plan': return self.plan(data)
        if action == 'fetch': return self.fetch(data)
        if action == 'read': return self.read(data)
        if action == 'drop':
            self.drop(str(data.get('session', '')))
            return {}
        raise FriendlyError('Unknown request')


def main():
    host = Host()
    try:
        stream_in, stream_out = sys.stdin.buffer, sys.stdout.buffer
        while True:
            header = stream_in.read(4)
            if not header:
                break
            if len(header) != 4:
                break
            size = struct.unpack('=I', header)[0]
            if size > MAX_MESSAGE:
                break
            body = stream_in.read(size)
            if len(body) != size:
                break
            request_id = None
            try:
                request = json.loads(body)
                body = None
                request_id = request.get('requestId')
                result = {'requestId': request_id, 'ok': True, 'result': host.dispatch(request)}
            except Exception as error:
                # Never return URLs, cookies, or provider error details to the page.
                message = safe_error(error)
                result = {'requestId': request_id, 'ok': False, 'error': message[:160]}
            encoded = json.dumps(result, separators=(',', ':')).encode('utf-8')
            stream_out.write(struct.pack('=I', len(encoded)) + encoded)
            stream_out.flush()
    finally:
        host.close()


if __name__ == '__main__':
    main()
