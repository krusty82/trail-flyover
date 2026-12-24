import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTrack } from '../src/core/track.ts';

test('IGC: coordinates, altitude, midnight', () => {
    const igc = 'AXXX001\r\nHFDTEDATE:231226,01\r\nB2359594947000N00956000EA0050000550\r\nB0000014947600S00956000WV0050000000\r\n';
    const { points } = parseTrack(new TextEncoder().encode(igc));
    assert.equal(points.length, 2);
    assert.ok(Math.abs(points[0].lat - (49 + 47 / 60)) < 1e-9);
    assert.equal(points[0].ele, 550);
    assert.equal(points[1].ele, 500);
    assert.ok(points[1].lat < 0 && points[1].lon < 0);
    assert.equal(points[1].time! - points[0].time!, 2000);
});

test('FIT: record message and compressed timestamp', () => {
    const def = [0x40, 0, 0, 20, 0, 4, 253, 4, 0x86, 0, 4, 0x85, 1, 4, 0x85, 2, 2, 0x84];
    const def2 = [0x41, 0, 0, 20, 0, 2, 0, 4, 0x85, 1, 4, 0x85];
    const u32 = (v: number) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
    const pos = [...u32(2 ** 29), ...u32(2 ** 28)]; // 45°, 22.5°
    const body = [...def, 0, ...u32(1000), ...pos, 0xc5, 0x0d, ...def2, 0x80 | (1 << 5) | 10, ...pos];
    const fit = new Uint8Array([12, 16, 0, 0, ...u32(body.length), 46, 70, 73, 84, ...body, 0, 0]);
    const { points } = parseTrack(fit);
    assert.equal(points.length, 2);
    assert.deepEqual([points[0].lat, points[0].lon, points[0].ele], [45, 22.5, 205]);
    assert.equal(points[1].time! - points[0].time!, 2000);
});
