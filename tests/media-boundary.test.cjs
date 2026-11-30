const assert = require('node:assert/strict');
const MediaBoundary = require('../extension/media-boundary.js');

function box(type, payload = []) {
  const data = Buffer.alloc(8 + payload.length);
  data.writeUInt32BE(data.length);
  data.write(type, 4);
  data.set(payload, 8);
  return data;
}

const mp4 = new MediaBoundary('video/mp4');
const fragment = Buffer.concat([box('moof'), box('mdat', [1, 2, 3, 4])]);
mp4.push(fragment.subarray(0, 10));
assert.equal(mp4.complete, false, 'A partial box must block cache insertion');
mp4.push(fragment.subarray(10, 18));
assert.equal(mp4.complete, false, 'Partial media data must block cache insertion');
mp4.push(fragment.subarray(18));
assert.equal(mp4.complete, true);
assert.equal(mp4.mediaSegments, 1);

const betweenBoxes = new MediaBoundary('video/mp4');
betweenBoxes.push(box('moof'));
assert.equal(betweenBoxes.complete, false, 'A complete moof still needs its mdat');
betweenBoxes.push(box('mdat', [1]));
assert.equal(betweenBoxes.complete, true);

const webm = new MediaBoundary('audio/webm');
webm.push(Buffer.from([0x18, 0x53, 0x80, 0x67, 0xff]));
const cluster = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x84, 1, 2, 3, 4]);
webm.push(cluster.subarray(0, 6));
assert.equal(webm.complete, false);
webm.push(cluster.subarray(6));
assert.equal(webm.complete, true);
assert.equal(webm.mediaSegments, 1);

const unknownCluster = new MediaBoundary('audio/webm');
unknownCluster.push(Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0xff]));
assert.equal(unknownCluster.complete, false, 'An unknown cluster size cannot prove a safe boundary');
console.log('Partial MP4 and WebM segment boundary checks passed.');
