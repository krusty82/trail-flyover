import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFlightPlan, zoomPanPath, CAMERA_PRESETS, type PresetId } from '../src/core/flightPlan.ts';
import { angleDiff, type TrackPoint } from '../src/core/geo.ts';
import { FPS, frames, yawStats, assertSmooth, projector } from './helpers/camera.ts';
import { SOCA_VALLEY, TOLMIN_KOPER } from './helpers/tracks.ts';

const real = { points: SOCA_VALLEY };
/** Real recordings (see helpers/tracks.ts): a 46 km ride down a winding valley and the whole 121 km to the sea. */
const FIXTURES = [
    { name: '46 km Soča valley', gpx: real, km: 46.0, ascent: [350, 900] },
    // Julian Alps → Adriatic: long, narrow north–south track (73 × 22 km), sea-level finish, 1 Hz recording with long stops.
    { name: '121 km Tolmin–Koper', gpx: { points: TOLMIN_KOPER }, km: 120.7, ascent: [900, 1900] },
];
for (const fx of FIXTURES) {
    test(`${fx.name}: camera turns smoothly (no jerks, bounded yaw rate)`, () => {
        for (const duration of [20, 30, 60]) {
            const plan = buildFlightPlan(fx.gpx.points, { duration });
            const { maxRate, maxAcc } = yawStats(plan);
            assert.ok(maxRate <= 33, `${duration}s: yaw rate ${maxRate.toFixed(1)} °/s`);
            // A keyframe camera with smoothstep headings peaks at several hundred °/s² on such tracks.
            assert.ok(maxAcc < 40, `${duration}s: yaw acceleration ${maxAcc.toFixed(0)} °/s²`);
        }
    });

    test(`${fx.name}: camera position has no kinks or jumps (all presets)`, () => {
        for (const preset of Object.keys(CAMERA_PRESETS) as PresetId[]) {
            for (const duration of [20, 45]) {
                assertSmooth(buildFlightPlan(fx.gpx.points, { duration, preset, northUp: preset === 'topdown' }), `${preset} ${duration}s`);
            }
        }
    });

    test(`${fx.name}: trail tip starts after intro, ends at finish, never goes backwards, no speed jumps`, () => {
        const plan = buildFlightPlan(fx.gpx.points, { duration: 25 });
        const L = plan.track.s[plan.track.s.length - 1];
        assert.equal(plan.distanceAt(0), 0);
        assert.equal(plan.distanceAt(plan.meta.intro * 0.99), 0);
        assert.ok(Math.abs(plan.distanceAt(plan.duration) - L) < 1e-6);
        let prev = 0, prevV = 0, maxDv = 0;
        for (let i = 1; i <= plan.duration * FPS; i++) {
            const s = plan.distanceAt(i / FPS);
            assert.ok(s >= prev - 1e-9);
            const v = (s - prev) * FPS;
            maxDv = Math.max(maxDv, Math.abs(v - prevV));
            prev = s; prevV = v;
        }
        // Velocity changes by at most ~3 % of the cruise speed per frame (smooth ramps).
        assert.ok(maxDv < plan.meta.followSpeed * 0.03, `max Δv/frame ${maxDv.toFixed(1)} m/s`);
        const end = plan.tipAt(plan.duration);
        const last = fx.gpx.points[fx.gpx.points.length - 1];
        assert.ok(Math.abs(end.lon - last.lon) < 1e-6 && Math.abs(end.lat - last.lat) < 1e-6);
    });

    test(`${fx.name}: deterministic — same input gives identical poses (preview == export)`, () => {
        const a = buildFlightPlan(fx.gpx.points, { duration: 20 });
        const b = buildFlightPlan(fx.gpx.points, { duration: 20 });
        for (const t of [0, 1.234, 7.5, 19.99]) assert.deepEqual(a.poseAt(t), b.poseAt(t));
    });

    test(`${fx.name}: final stats match the recording (distance, ascent, elapsed time)`, () => {
        const plan = buildFlightPlan(fx.gpx.points, { duration: 20 });
        const s = plan.statsAt(plan.duration);
        // Small differences to apps that sum raw points come from GPS jitter during stops.
        assert.ok(Math.abs(s.distance / 1000 - fx.km) < fx.km * 0.012, `distance ${(s.distance / 1000).toFixed(2)} km`);
        const recorded = (fx.gpx.points.at(-1)!.time! - fx.gpx.points[0].time!) / 1000;
        assert.ok(Math.abs(s.elapsed! - recorded) < 10, `elapsed ${s.elapsed} vs ${recorded}`);
        assert.ok(s.ascent > fx.ascent[0] && s.ascent < fx.ascent[1], `ascent ${s.ascent}`);
        assert.equal(plan.statsAt(0).distance, 0);
    });

    test(`${fx.name}: 2D top-down north-up — no rotation, no tilt, still smooth`, () => {
        const plan = buildFlightPlan(fx.gpx.points, { duration: 30, preset: 'topdown', northUp: true, exaggeration: 0 });
        for (const p of frames(plan)) {
            assert.ok(Math.abs(angleDiff(0, p.bearing)) < 1e-9, `bearing ${p.bearing}`);
            assert.equal(p.pitch, 0);
        }
        assertSmooth(plan, '2D');
    });
}

test('auto duration grows with track length and stays within 12–60 s', () => {
    const short = buildFlightPlan([{ lon: 14, lat: 49 }, { lon: 14.001, lat: 49 }]);
    assert.ok(short.duration >= 12 && short.duration < 12.1, `${short.duration}`);
    assert.ok(Math.abs(buildFlightPlan(real.points).duration - (12 + 46.0 * 0.4)) < 0.1);
    assert.equal(buildFlightPlan(FIXTURES[1].gpx.points).duration, 60);
});

test('camera stays above a steep synthetic ridge between camera and trail', () => {
    // Flat track at 500 m, ridge of 2000 m running parallel 1–2 km to the side.
    const pts: TrackPoint[] = [];
    for (let i = 0; i <= 200; i++) pts.push({ lon: 14 + i * 0.0006, lat: 49, ele: 500 });
    const ridge = (_lon: number, lat: number) => (lat < 48.99 && lat > 48.975 ? 2000 : 500);
    const plan = buildFlightPlan(pts, { duration: 15, terrain: ridge, exaggeration: 1.5, preset: 'low' });
    for (const p of frames(plan)) {
        const g = ridge(p.camera.lon, p.camera.lat) * 1.5;
        assert.ok(p.camera.alt > g + 40, `camera ${p.camera.alt.toFixed(0)} m vs ground ${g} m`);
    }
});

test('GPS jitter during a long stop does not spin the camera', () => {
    const pts: TrackPoint[] = [];
    let seed = 1;
    const rnd = () => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647 - 0.5;
    };
    for (let i = 0; i < 300; i++) pts.push({ lon: 14 + i * 0.0001, lat: 49 });
    for (let i = 0; i < 400; i++) pts.push({ lon: 14.03 + rnd() * 0.0003, lat: 49 + rnd() * 0.0003 });
    for (let i = 0; i < 300; i++) pts.push({ lon: 14.03 + i * 0.0001, lat: 49 + i * 0.00005 });
    const plan = buildFlightPlan(pts, { duration: 12 });
    const { maxRate, maxAcc } = yawStats(plan);
    assert.ok(maxRate <= 33 && maxAcc < 80, `rate ${maxRate.toFixed(1)}, acc ${maxAcc.toFixed(0)}`);
});

test('handles tiny tracks and rejects unusable input', () => {
    const tiny = buildFlightPlan([{ lon: 14, lat: 49 }, { lon: 14.004, lat: 49 }], {});
    for (const t of [0, tiny.duration / 2, tiny.duration]) {
        const p = tiny.poseAt(t);
        assert.ok([p.camera.lon, p.camera.lat, p.camera.alt, p.target.alt].every(Number.isFinite));
    }
    assert.throws(() => buildFlightPlan([{ lon: 14, lat: 49 }]));
    assert.throws(() => buildFlightPlan([{ lon: 14, lat: 49 }, { lon: 14, lat: 49 }]));
});

test('intro and outro overview shots contain the whole track (all aspect ratios)', () => {
    for (const [fx, aspect, preset] of FIXTURES.flatMap(f => [9 / 16, 4 / 5, 16 / 9].flatMap(a => (['drone', 'topdown'] as const).map(p => [f, a, p] as const)))) {
        const ex = preset === 'topdown' ? 0 : 1.4;
        const plan = buildFlightPlan(fx.gpx.points, { duration: 30, aspect, exaggeration: ex, preset, northUp: preset === 'topdown' });
        for (const t of [0, plan.duration]) {
            const project = projector(plan.poseAt(t), aspect);
            const { lon, lat, ele } = plan.track;
            for (let i = 0; i < lon.length; i += 20) {
                const p = project(lon[i], lat[i], ele[i] * ex);
                assert.ok(p.zc > 0, 'point behind camera');
                assert.ok(Math.abs(p.x) <= 0.9 && p.y <= 0.8 && p.y >= -0.7,
                    `${fx.name} ${preset} aspect ${aspect.toFixed(2)} t=${t}: point ${i} at (${p.x.toFixed(2)}, ${p.y.toFixed(2)})`);
            }
        }
    }
});

test('zoomPanPath: hits both ends exactly, pans while zoomed out', () => {
    for (const [w0, w1, u1] of [[50000, 5000, 60000], [5000, 40000, 20000], [3000, 3000, 10000], [8000, 2000, 0]]) {
        const f = zoomPanPath(w0, w1, u1);
        const a = f(0), b = f(1);
        assert.ok(Math.abs(a.u) < 1e-9 && Math.abs(a.w - 1) < 1e-9);
        assert.ok(Math.abs(b.u - 1) < 1e-6 && Math.abs(b.w - w1 / w0) < 1e-6, `${w0}->${w1}: ${JSON.stringify(b)}`);
        for (let e = 0; e < 1; e += 0.05) assert.ok(f(e + 0.05).u >= f(e).u - 1e-9, 'pan is monotonic');
    }
    // Zooming in from far away: most of the pan is done in the first half, while still far.
    const intro = zoomPanPath(50000, 5000, 60000);
    assert.ok(intro(0.5).u > 0.6, `u(0.5) = ${intro(0.5).u.toFixed(2)}`);
});

test('tipPosition: the trail tip sits in the middle of the free band during the follow flight', () => {
    // A tall bottom panel (stats + elevation profile) like a 9:16 story app.
    const margins = { top: 0.16, bottom: 0.4 };
    const want = 1 - 2 * (margins.top + 0.5 * (1 - margins.top - margins.bottom)); // NDC, + up
    const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
    for (const preset of ['drone', 'low', 'overview', 'topdown'] as const) {
        for (const aspect of [9 / 16, 16 / 9]) {
            const ex = preset === 'topdown' ? 0 : 1.4;
            const tipY = (tipPosition?: number) => {
                const plan = buildFlightPlan(SOCA_VALLEY, { duration: 30, aspect, exaggeration: ex, preset, margins, tipPosition });
                const ys: number[] = [];
                const { intro, moving } = plan.meta;
                for (let t = intro + 1; t < intro + moving - 1; t += 0.25) {
                    const tip = plan.tipAt(t);
                    const p = projector(plan.poseAt(t), aspect)(tip.lon, tip.lat, tip.ele * ex);
                    assert.ok(p.zc > 0 && Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1, `${preset}: tip left the frame at t=${t.toFixed(2)}`);
                    ys.push(p.y);
                }
                return median(ys);
            };
            const centred = tipY(0.5);
            assert.ok(Math.abs(centred - want) < 0.12, `${preset} ${aspect.toFixed(2)}: tip at ${centred.toFixed(2)}, want ${want.toFixed(2)}`);
            // Without the option nothing changes: the preset look-ahead keeps the tip below the middle.
            assert.ok(tipY() < centred - 0.1, `${preset}: default should stay lower`);
        }
    }
});

test('flat north-up follow camera keeps the tip near the middle of a short loop (2 km wide view)', () => {
    // ~4 km loop with zigzags that ends close to its start, the case of a short hike in a story app.
    const pts: TrackPoint[] = [];
    const lat0 = 49.8, lon0 = 13.8, mLat = 1 / 111320, mLon = 1 / (111320 * Math.cos(lat0 * Math.PI / 180));
    for (let i = 0; i <= 400; i++) {
        const a = (i / 400) * 2 * Math.PI * 0.95;
        const r = 600 + 120 * Math.sin(a * 7);
        pts.push({ lat: lat0 + r * Math.sin(a) * mLat, lon: lon0 + r * 1.4 * Math.cos(a) * mLon });
    }
    const aspect = 9 / 16, margins = { top: 0.18, bottom: 0.33 };
    const range = 2000 / (2 * Math.tan((36.87 * Math.PI) / 360) * aspect);
    const want = 1 - 2 * (margins.top + 0.5 * (1 - margins.top - margins.bottom));
    for (const tipPosition of [undefined, 0.5]) {
        const plan = buildFlightPlan(pts, { duration: 20, aspect, exaggeration: 0, preset: 'topdown', pitch: 0, northUp: true, range, margins, tipPosition });
        const { intro, moving } = plan.meta;
        let maxX = 0, sumY = 0, k = 0;
        for (let t = intro + 0.5; t < intro + moving - 0.5; t += 0.25) {
            const tip = plan.tipAt(t);
            const p = projector(plan.poseAt(t), aspect)(tip.lon, tip.lat, 0);
            maxX = Math.max(maxX, Math.abs(p.x));
            sumY += p.y; k++;
        }
        assert.ok(maxX < 0.35, `tipPosition ${tipPosition}: tip drifts to x = ${maxX.toFixed(2)}`);
        if (tipPosition !== undefined) assert.ok(Math.abs(sumY / k - want) < 0.12, `mean tip height ${(sumY / k).toFixed(2)}, want ${want.toFixed(2)}`);
    }
});

test('margins.right: overviews and the follow camera keep clear of a stats column on the right (16:9)', () => {
    const aspect = 16 / 9, margins = { top: 0.14, bottom: 0.08, left: 0.04, right: 0.34 };
    const xmin = -(1 - 2 * margins.left), xmax = 1 - 2 * margins.right;
    const centre = margins.left - margins.right;
    for (const preset of ['drone', 'topdown'] as const) {
        const ex = preset === 'topdown' ? 0 : 1.4;
        const plan = buildFlightPlan(SOCA_VALLEY, { duration: 30, aspect, exaggeration: ex, preset, northUp: preset === 'topdown', margins });
        // Whole-route shots at both ends stay left of the column.
        for (const t of [0, plan.duration]) {
            const project = projector(plan.poseAt(t), aspect);
            const { lon, lat, ele } = plan.track;
            for (let i = 0; i < lon.length; i += 20) {
                const p = project(lon[i], lat[i], ele[i] * ex);
                assert.ok(p.x >= xmin - 0.02 && p.x <= xmax + 0.02, `${preset} t=${t}: point ${i} at x=${p.x.toFixed(2)}`);
            }
        }
        // During the flight the tip sits in the middle of what is free, not under the column.
        const xs: number[] = [];
        const { intro, moving } = plan.meta;
        for (let t = intro + 1; t < intro + moving - 1; t += 0.25) {
            const tip = plan.tipAt(t);
            const p = projector(plan.poseAt(t), aspect)(tip.lon, tip.lat, tip.ele * ex);
            assert.ok(p.x <= xmax, `${preset}: tip under the column at t=${t.toFixed(2)} (x=${p.x.toFixed(2)})`);
            xs.push(p.x);
        }
        const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
        assert.ok(Math.abs(mean - centre) < 0.12, `${preset}: mean tip x ${mean.toFixed(2)}, want ${centre.toFixed(2)}`);
    }
});

test('endHold: the whole route stays on screen at the end, the video gets longer by it', () => {
    const pts = Array.from({ length: 300 }, (_, i) => ({ lon: 14 + i * 0.0005, lat: 49 + Math.sin(i / 40) * 0.002, ele: 500 }));
    const a = buildFlightPlan(pts, { duration: 20 });
    const b = buildFlightPlan(pts, { duration: 20, endHold: 3 });
    assert.ok(Math.abs(b.duration - a.duration - 3) < 1e-6);
    assert.equal(b.meta.endHold, 3);
    // The camera comes to rest smoothly at the start of the hold, then stands still.
    const m = (p: ReturnType<typeof b.poseAt>, q: ReturnType<typeof b.poseAt>) =>
        Math.hypot((p.camera.lon - q.camera.lon) * 73000, (p.camera.lat - q.camera.lat) * 111000, p.camera.alt - q.camera.alt);
    assert.ok(m(b.poseAt(b.duration - 2), b.poseAt(b.duration)) < 1, 'still for the last 2 s');
    assert.ok(m(b.poseAt(b.duration - 3.2), b.poseAt(b.duration)) > m(b.poseAt(b.duration - 2), b.poseAt(b.duration)), 'moving before');
    assert.equal(b.distanceAt(b.duration - 2), b.distanceAt(b.duration), 'trail complete');
});

test('headingOffset: the camera looks at the trail from the side', () => {
    const pts = Array.from({ length: 300 }, (_, i) => ({ lon: 14 + i * 0.0005, lat: 49, ele: 500 })); // due east
    const mid = (o: number) => { const p = buildFlightPlan(pts, { duration: 20, headingOffset: o }); return p.poseAt(10).bearing; };
    const behind = mid(0), right = mid(90);
    const diff = ((right - behind + 540) % 360) - 180;
    assert.ok(Math.abs(diff - 90) < 3, `turned by ${diff}°`);
});

test('terrain clearance: the trail tip stays in sight in a winding gorge', () => {
    // Walls 900 m high about 600 m either side of a winding valley floor at 400 m.
    const LAT = 46, LON = 7, D = Math.PI / 180, R = 6371000;
    const mx = 1 / (R * D * Math.cos(LAT * D)), my = 1 / (R * D);
    const path = (u: number): [number, number] => [u * 8000, Math.sin(u * Math.PI * 5) * 900];
    const walls: Array<[number, number]> = [];
    for (let k = 0; k <= 80; k++) { const [x, y] = path(k / 80); walls.push([x, y - 600], [x, y + 600]); }
    const terrain = (lon: number, lat: number) => {
        const x = (lon - LON) / mx, y = (lat - LAT) / my;
        let h = 0;
        for (const [wx, wy] of walls) h = Math.max(h, 900 * Math.exp(-((x - wx) ** 2 + (y - wy) ** 2) / 280 ** 2));
        return 400 + h;
    };
    const pts = Array.from({ length: 600 }, (_, i) => { const [x, y] = path(i / 599); return { lon: LON + x * mx, lat: LAT + y * my, ele: 400 }; });
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot((pts[i].lon - pts[i - 1].lon) / mx, (pts[i].lat - pts[i - 1].lat) / my));
    for (const preset of ['drone', 'low'] as const) {
        const plan = buildFlightPlan(pts, { duration: 30, terrain, preset, aspect: 9 / 16 });
        let hidden = 0, total = 0;
        for (let t = plan.meta.intro; t <= plan.duration - plan.meta.outro; t += 1 / 10) {
            const p = plan.poseAt(t), s = plan.distanceAt(t);
            const tip = pts[Math.max(0, cum.findIndex(c => c >= s))];
            const tz = terrain(tip.lon, tip.lat) + 2;
            let blocked = false;
            for (let k = 1; k < 40 && !blocked; k++) {
                const f = k / 40;
                blocked = terrain(p.camera.lon + (tip.lon - p.camera.lon) * f, p.camera.lat + (tip.lat - p.camera.lat) * f) > p.camera.alt + (tz - p.camera.alt) * f + 1;
            }
            total++;
            if (blocked) hidden++;
        }
        assert.ok(hidden / total < 0.05, `${preset}: tip hidden in ${((100 * hidden) / total).toFixed(1)} % of the frames`);
    }
});

test("altitude 'gps': the trail follows the GPX heights, never below the terrain", () => {
    // A paraglider: starts on a 1500 m ridge, flies out over a valley at 800 m, sinks to 1000 m.
    const pts = Array.from({ length: 400 }, (_, i) => ({ lon: 7 + i * 0.0004, lat: 46, ele: 1600 - i * 1.5 }));
    const terrain = (lon: number) => (lon < 7.02 ? 1500 : 800 + 400 * Math.max(0, (lon - 7.1) * 20));
    const ground = buildFlightPlan(pts, { duration: 20, terrain });
    const air = buildFlightPlan(pts, { duration: 20, terrain, altitude: 'gps' });
    assert.equal(ground.meta.altitude, 'ground');
    assert.equal(air.meta.altitude, 'gps');
    const at = (p: typeof air, lon: number) => {
        let k = 0;
        for (let i = 0; i < p.track.lon.length; i++) if (Math.abs(p.track.lon[i] - lon) < Math.abs(p.track.lon[k] - lon)) k = i;
        return p.track.alt[k];
    };
    // Over the valley the flight is far above the ground; the ground trail lies on the terrain.
    assert.ok(Math.abs(at(ground, 7.05) - 800) < 5, `ground: ${at(ground, 7.05)}`);
    assert.ok(Math.abs(at(air, 7.05) - (1600 - 125 * 1.5)) < 30, `air: ${at(air, 7.05)}`);
    // Where the GPS heights would be inside the hill, the trail stays on top of it.
    for (let i = 0; i < air.track.alt.length; i++) {
        assert.ok(air.track.alt[i] >= terrain(air.track.lon[i]) - 1e-6, 'never below the terrain');
    }
    // The tip the camera aims at is in the air too.
    assert.ok(air.tipAt(air.meta.intro + 5).ele > ground.tipAt(ground.meta.intro + 5).ele + 200);
});

test("altitude 'gps' without heights in the GPX stays on the ground", () => {
    const pts = Array.from({ length: 200 }, (_, i) => ({ lon: 7 + i * 0.0004, lat: 46 }));
    const plan = buildFlightPlan(pts, { duration: 20, terrain: () => 900, altitude: 'gps' });
    assert.equal(plan.meta.altitude, 'ground');
    assert.ok(plan.track.alt.every(h => Math.abs(h - 900) < 1e-6));
});
