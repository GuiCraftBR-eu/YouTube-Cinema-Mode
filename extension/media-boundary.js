(() => {
  'use strict';

  // SourceBuffer can be idle while its parser is still waiting for the rest
  // of a media segment. Track container headers without retaining media data.
  class MediaBoundary {
    constructor(mime) {
      this.container = mime.includes('/mp4') ? 'mp4' : mime.includes('/webm') ? 'webm' : null;
      this.reset();
    }

    reset() {
      this.header = [];
      this.remaining = 0;
      this.type = null;
      this.waitingForData = false;
      this.valid = this.container !== null;
      this.mediaSegments = 0;
    }

    get complete() {
      return this.valid && this.header.length === 0 && this.remaining === 0 && !this.waitingForData;
    }

    push(bytes) {
      let position = 0;
      while (this.valid && position < bytes.length) {
        if (this.remaining > 0) {
          const count = Math.min(this.remaining, bytes.length - position);
          this.remaining -= count;
          position += count;
          if (this.remaining === 0) this.finish();
          continue;
        }
        this.header.push(bytes[position++]);
        const box = this.container === 'mp4' ? this.mp4Header() : this.webmHeader();
        if (!box) continue;
        this.header = [];
        this.type = box.type;
        this.remaining = box.length;
        if (box.type === 'moof') this.waitingForData = true;
        if (this.remaining === 0) this.finish();
      }
    }

    finish() {
      if (this.type === 'mdat') {
        this.waitingForData = false;
        this.mediaSegments++;
      } else if (this.type === 0x1f43b675) {
        this.mediaSegments++;
      }
      this.type = null;
    }

    mp4Header() {
      if (this.header.length < 8) return null;
      const h = this.header;
      let size = h[0] * 16777216 + h[1] * 65536 + h[2] * 256 + h[3];
      const headerSize = size === 1 ? 16 : 8;
      if (h.length < headerSize) return null;
      if (size === 1) {
        size = 0;
        for (let i = 8; i < 16; i++) size = size * 256 + h[i];
      }
      if (!Number.isSafeInteger(size) || size < headerSize) {
        this.valid = false;
        return null;
      }
      return { type: String.fromCharCode(...h.slice(4, 8)), length: size - headerSize };
    }

    webmHeader() {
      const h = this.header;
      const width = byte => {
        for (let i = 1; i <= 8; i++) if (byte & (1 << (8 - i))) return i;
        return 0;
      };
      const idSize = width(h[0]);
      if (!idSize || idSize > 4) { this.valid = false; return null; }
      if (h.length <= idSize) return null;
      const sizeWidth = width(h[idSize]);
      if (!sizeWidth) { this.valid = false; return null; }
      if (h.length < idSize + sizeWidth) return null;
      let id = 0;
      for (let i = 0; i < idSize; i++) id = id * 256 + h[i];
      let size = h[idSize] & ((1 << (8 - sizeWidth)) - 1);
      let unknown = size === (1 << (8 - sizeWidth)) - 1;
      for (let i = 1; i < sizeWidth; i++) {
        size = size * 256 + h[idSize + i];
        unknown = unknown && h[idSize + i] === 255;
      }
      // The Segment element is a container, usually with an unknown size.
      if (id === 0x18538067) return { type: id, length: 0 };
      if (unknown || !Number.isSafeInteger(size)) { this.valid = false; return null; }
      return { type: id, length: size };
    }
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = MediaBoundary;
  else globalThis.YTCinemaMediaBoundary = MediaBoundary;
})();
