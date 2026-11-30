"""Parse DASH MP4 and WebM cue indexes without downloading entire tracks."""
from dataclasses import dataclass
import struct


@dataclass(frozen=True)
class Segment:
    start: float
    end: float
    offset: int
    length: int


def mp4_segments(data: bytes, index_offset: int) -> list[Segment]:
    if len(data) < 32 or data[4:8] != b'sidx':
        raise ValueError('Missing MP4 sidx index')
    box_size = int.from_bytes(data[:4], 'big')
    if box_size != len(data):
        raise ValueError('Incomplete MP4 index')
    version = data[8]
    timescale = int.from_bytes(data[16:20], 'big')
    if not timescale or version not in (0, 1):
        raise ValueError('Unsupported MP4 index')
    if version == 0:
        earliest, first_offset = struct.unpack_from('>II', data, 20)
        cursor = 28
    else:
        earliest, first_offset = struct.unpack_from('>QQ', data, 20)
        cursor = 36
    if cursor + 4 > len(data):
        raise ValueError('Incomplete MP4 index')
    count = int.from_bytes(data[cursor+2:cursor+4], 'big')
    cursor += 4
    if not count or cursor + 12 * count > len(data):
        raise ValueError('Invalid MP4 index size')
    offset = index_offset + box_size + first_offset
    time = earliest
    segments = []
    for _ in range(count):
        ref, duration, _sap = struct.unpack_from('>III', data, cursor)
        cursor += 12
        if ref & 0x80000000 or not duration or not (ref & 0x7fffffff):
            raise ValueError('Unsupported MP4 reference')
        length = ref & 0x7fffffff
        segments.append(Segment(time/timescale, (time+duration)/timescale, offset, length))
        time += duration
        offset += length
    return segments


def _vint(data: bytes, position: int, identifier=False):
    if position >= len(data) or not data[position]:
        raise ValueError('Invalid WebM variable integer')
    first = data[position]
    width = next((n for n in range(1, 9) if first & (1 << (8-n))), 0)
    if not width or position + width > len(data):
        raise ValueError('Incomplete WebM variable integer')
    value = first if identifier else first & ((1 << (8-width))-1)
    for b in data[position+1:position+width]:
        value = (value << 8) | b
    return value, position+width


def _element_spans(data: bytes, start: int, limit: int):
    while start < limit:
        ident, size_start = _vint(data, start, True)
        length, payload = _vint(data, size_start)
        end = payload + length
        if end > limit:
            raise ValueError('Incomplete WebM element')
        yield ident, start, payload, end
        start = end


def _elements(data: bytes):
    for ident, _, payload, end in _element_spans(data, 0, len(data)):
        yield ident, data[payload:end]


def webm_init_without_colour(init: bytes) -> bytes | None:
    """Recreate the initialization where YouTube pads over the WebM Colour element."""
    try:
        ident, _, _, end = next(_element_spans(init, 0, len(init)))
        if ident != 0x1a45dfa3:
            return None
        segment, size_start = _vint(init, end, True)
        if segment != 0x18538067:
            return None
        _, payload = _vint(init, size_start)
        end = len(init)  # The Segment includes media outside the initialization range.
        # Tracks > TrackEntry > Video > Colour
        for element in (0x1654ae6b, 0xae, 0xe0, 0x55b0):
            _, start, payload, end = next(
                span for span in _element_spans(init, payload, end) if span[0] == element)
    except (ValueError, StopIteration):
        return None
    if end - start < 9:
        return None
    # An EBML Void with an eight-byte size absorbs the original remaining bytes.
    size = (1 << 56) | (end - start - 9)
    return init[:start] + b'\xec' + size.to_bytes(8, 'big') + init[start + 9:]


def webm_segments(init: bytes, index: bytes, file_size: int, duration: float) -> list[Segment]:
    marker = init.find(b'\x18\x53\x80\x67')
    if marker < 0:
        raise ValueError('Missing WebM segment')
    _, base = _vint(init, marker+4)
    if init.count(b'\x2a\xd7\xb1'):
        pos = init.find(b'\x2a\xd7\xb1')+3
        length, pos = _vint(init, pos)
        if not length or length > 8 or pos+length > len(init):
            raise ValueError('Invalid WebM time scale')
        scale = int.from_bytes(init[pos:pos+length], 'big') / 1_000_000_000
    else:
        scale = 0.001
    cues = list(_elements(index))
    if len(cues) != 1 or cues[0][0] != 0x1c53bb6b:
        raise ValueError('Missing WebM cues')
    refs = []
    for ident, point in _elements(cues[0][1]):
        if ident != 0xbb:
            continue
        time = offset = None
        for key, value in _elements(point):
            if key == 0xb3:
                time = int.from_bytes(value, 'big') * scale
            elif key == 0xb7:
                for subkey, subvalue in _elements(value):
                    if subkey == 0xf1:
                        offset = base + int.from_bytes(subvalue, 'big')
        if time is None or offset is None or offset < 0 or offset >= file_size:
            raise ValueError('Invalid WebM cue')
        refs.append((time, offset))
    if not refs:
        raise ValueError('Empty WebM cues')
    segments = []
    for i, (time, offset) in enumerate(refs):
        next_time, next_offset = refs[i+1] if i+1<len(refs) else (duration,file_size)
        if next_time <= time or next_offset <= offset:
            raise ValueError('Unordered WebM cues')
        segments.append(Segment(time, next_time, offset, next_offset-offset))
    return segments
