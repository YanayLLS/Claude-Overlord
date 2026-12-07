const test = require('node:test');
const assert = require('node:assert');
const { zoomAt, clampPan } = require('./image-zoom.js');

test('zoomAt keeps the point under the cursor where it is', () => {
  const v = zoomAt({ s: 1, x: 0, y: 0 }, 2, 100, -40);
  assert.deepStrictEqual(v, { s: 2, x: -100, y: 40 });
  assert.deepStrictEqual(zoomAt(v, 1, 100, -40), { s: 1, x: 0, y: 0 });
});

test('clampPan stops the picture at its edges', () => {
  const box = { w: 400, h: 200, W: 600, H: 600 };
  assert.deepStrictEqual(clampPan({ s: 2, x: 999, y: 50 }, box), { s: 2, x: 100, y: 0 });
  assert.deepStrictEqual(clampPan({ s: 2, x: -999, y: 0 }, box), { s: 2, x: -100, y: 0 });
});
