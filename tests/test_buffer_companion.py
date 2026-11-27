import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.request import Request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'companion'))
from host import FriendlyError, Host, add_youtube_cookies, safe_error, yt_dlp
from media_index import Segment, mp4_segments, webm_segments


class MockDownload:
    class CookieJar:
        def clear(self): pass
    cookiejar = CookieJar()
    def close(self): pass


class FakeHost(Host):
    def _range(self, _ydl, _fmt, _offset, length):
        return io.BytesIO(b'x' * length)


class CacheTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='yt-cache-unit-')
        self.host = FakeHost(self.temp.name)
        self.id = 'a' * 32
        directory = self.host.run / self.id
        directory.mkdir()
        tracks = {}
        for name in ('video', 'audio'):
            tracks[name] = {'kind': name, 'fmt': {}, 'files': {}, 'segments': [
                Segment(0, 10, 0, 600_000), Segment(10, 20, 600_000, 600_000),
                Segment(20, 30, 1_200_000, 600_000)]}
        self.host.sessions[self.id] = {'directory': directory, 'ydl': MockDownload(),
                                       'tracks': tracks, 'seconds': 1}
        self.base = {'session': self.id, 'seconds': 1, 'ahead': 20, 'maxBytes': 1_000_000}

    def tearDown(self):
        self.host.close()
        self.temp.cleanup()

    def test_disk_cap_window_and_pruning(self):
        first = {**self.base, 'track': 'video', 'id': 0}
        second = {**self.base, 'track': 'audio', 'id': 0}
        self.assertTrue(self.host.fetch(first)['cached'])
        self.assertTrue(self.host.fetch(second)['full'])
        self.assertEqual(self.host.used, 600_000)
        with self.assertRaises(ValueError):
            self.host.fetch({**self.base, 'track': 'audio', 'id': 2})
        self.assertEqual(self.host.prune({**self.base, 'seconds': 10})['bytes'], 0)
        self.assertTrue(self.host.fetch({**second, 'id': 1, 'seconds': 10})['cached'])
        self.assertLessEqual(self.host.used, self.base['maxBytes'])

    def test_read_chunk_and_drop(self):
        command = {**self.base, 'track': 'audio', 'id': 0}
        self.host.fetch(command)
        result = self.host.read({**command, 'offset': 0})
        self.assertEqual(result['size'], 600_000)
        self.assertFalse(result['done'])
        self.host.drop(self.id)
        self.assertEqual(self.host.used, 0)
        self.assertFalse((self.host.run / self.id).exists())

    def test_rejects_bad_indexes(self):
        with self.assertRaises(ValueError):
            mp4_segments(b'invalid', 0)
        with self.assertRaises(ValueError):
            webm_segments(b'invalid', b'invalid', 20, 10)

    def test_other_active_host_is_not_deleted(self):
        other = FakeHost(self.temp.name)
        try:
            self.assertTrue(self.host.run.exists())
            self.assertTrue(other.run.exists())
        finally:
            other.close()

    def test_crashed_host_is_cleaned_on_startup(self):
        code = ('import os,sys; sys.path.insert(0,sys.argv[1]); from host import Host; '
                'h=Host(sys.argv[2]); (h.run/"orphan.bin").write_bytes(b"123"); os._exit(0)')
        subprocess.run([sys.executable, '-c', code, str(ROOT/'companion'), self.temp.name], check=True)
        self.assertTrue(list(Path(self.temp.name).glob('run-*/orphan.bin')))
        other = FakeHost(self.temp.name)
        try:
            self.assertFalse(list(Path(self.temp.name).glob('run-*/orphan.bin')))
            self.assertTrue(self.host.run.exists())
        finally:
            other.close()


class SignInAndNetworkTests(unittest.TestCase):
    def setUp(self):
        self.ydl = yt_dlp.YoutubeDL({'quiet': True, 'cachedir': False})

    def tearDown(self):
        self.ydl.cookiejar.clear()
        self.ydl.close()

    def test_signin_cookies_stay_in_memory_and_only_match_youtube_https(self):
        add_youtube_cookies(self.ydl, [{
            'name': 'SAPISID', 'value': 'synthetic-value', 'domain': '.youtube.com',
            'path': '/', 'hostOnly': False, 'session': True,
        }])
        self.assertIsNone(self.ydl.params.get('cookiefile'))
        self.assertFalse(self.ydl.params.get('cachedir'))
        youtube = Request('https://www.youtube.com/watch')
        insecure = Request('http://www.youtube.com/watch')
        other = Request('https://www.example.com/')
        media = Request('https://r1.googlevideo.com/')
        for request in (youtube, insecure, other, media):
            self.ydl.cookiejar.add_cookie_header(request)
        self.assertIn('synthetic-value', youtube.get_header('Cookie', ''))
        for request in (insecure, other, media):
            self.assertIsNone(request.get_header('Cookie'))

    def test_invalid_cookie_domains_and_header_injection_are_rejected(self):
        for overrides in ({'domain': '.example.com'}, {'value': 'x\r\nInjected: y'}, {'name': 'unknown'}):
            cookie = {'name': 'SAPISID', 'value': 'synthetic', 'domain': '.youtube.com', 'path': '/'}
            cookie.update(overrides)
            with self.assertRaises(FriendlyError):
                add_youtube_cookies(self.ydl, [cookie])

    def test_error_messages_do_not_return_provider_secrets(self):
        error = RuntimeError('failed with https://example.test/?token=synthetic-secret')
        self.assertNotIn('synthetic-secret', safe_error(error))
        self.assertIn('membership', safe_error(RuntimeError('members-only video')))

    def test_range_waits_for_available_at_and_limits_wait(self):
        result = Mock(status=206, headers={'Content-Range': 'bytes 0-9/100'})
        downloader = Mock()
        downloader.urlopen.return_value = result
        fmt = {'url': 'https://r1.googlevideo.com/video', 'available_at': 105}
        with patch('host.time.time', return_value=100), patch('host.time.sleep') as sleep:
            self.assertIs(Host._range(downloader, fmt, 0, 10), result)
            sleep.assert_called_once_with(5.5)
        with patch('host.time.time', return_value=50), patch('host.time.sleep') as sleep:
            with self.assertRaisesRegex(FriendlyError, 'not available yet'):
                Host._range(downloader, fmt, 0, 10)
            sleep.assert_not_called()


if __name__ == '__main__':
    unittest.main()
