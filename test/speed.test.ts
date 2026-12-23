import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groundSpeed } from '../src/core/flightPlan.ts';

/** 1 Hz recording: cruise 10 m/s, a descent at 20 m/s, a 60 s pause, then 8 m/s; one 400 m GPS jump. */
function ride() {
    const t: number[] = [], d: number[] = [];
    let D = 0;
    for (let i = 0; i < 600; i++) {
        const v = i < 300 ? 10 : i < 420 ? 20 : i < 480 ? 0 : 8;
        if (i) D += v;
        t.push(i * 1000);
        d.push(D + (i === 100 ? 400 : 0));
    }
    return groundSpeed(Float64Array.from(d), Float64Array.from(t));
}

test('speed: cruise, descent and pause come out right', () => {
    const s = ride();
    assert.ok(Math.abs(s[50] - 10) < 0.5);
    assert.ok(Math.abs(s[360] - 20) < 0.5);
    assert.ok(s[450] < 0.5);
    assert.ok(Math.abs(s[550] - 8) < 0.5);
});

test('speed: a GPS jump does not show up as a top speed', () => {
    const s = ride();
    assert.ok(Math.abs(s[100] - 10) < 1, `at the jump: ${s[100]}`);
    assert.ok(Math.max(...s) < 20.5, `top speed is the descent, not the glitch: ${Math.max(...s)}`);
});

test('speed: gaps in the recording count as pauses', () => {
    const t = [0, 1000, 2000, 120000, 121000, 122000].map(Number);
    const d = [0, 5, 10, 2000, 2005, 2010];
    const s = groundSpeed(Float64Array.from(d), Float64Array.from(t));
    assert.ok(Math.max(...s) < 6, `a 2 km jump over a two-minute gap is no speed: ${Math.max(...s)}`);
});

test('speed: times only on some points, or all alike', async () => {
    const { buildFlightPlan } = await import('../src/core/flightPlan.ts');
    const T0 = Date.parse('2026-07-14T08:00:00Z');
    const track = (time: (i: number) => number | null) =>
        Array.from({ length: 1500 }, (_, i) => ({ lon: 6 + i * 0.0001, lat: 45, ele: 700, time: time(i) }));
    // First and last point without a time, as some devices write them: speed is still there.
    const gaps = buildFlightPlan(track(i => (i === 0 || i === 1499 ? null : T0 + i * 1000)));
    const s = gaps.statsAt(gaps.duration / 2).speed;
    assert.ok(s !== null && Math.abs(s - 7.9) < 1, `about 7.9 m/s: ${s}`);
    // Every point stamped with the same time: no speed at all rather than "0 km/h".
    const same = buildFlightPlan(track(() => T0));
    assert.equal(same.statsAt(same.duration / 2).speed, null);
    assert.equal(same.statsAt(same.duration / 2).moving, null);
});

test('top speed: on an out-and-back the spot is on the fast way down, and a sign appears there', async () => {
    const { buildFlightPlan } = await import('../src/core/flightPlan.ts');
    const { placeLabelsOnTrack } = await import('../src/hud/hud.ts');
    const T0 = Date.parse('2026-07-14T08:00:00Z');
    // Up a road at 3 m/s, then down the same road at 14 m/s.
    const up = Array.from({ length: 800 }, (_, i) => ({ lon: 6 + i * 0.0001, lat: 45 }));
    const pts: Array<{ lon: number; lat: number; time: number }> = [];
    let t = T0;
    for (const [i, p] of up.entries()) { if (i) t += (0.0001 * 78700) / 3 * 1000; pts.push({ ...p, time: t }); }
    for (const p of up.slice(0, -1).reverse()) { t += (0.0001 * 78700) / 14 * 1000; pts.push({ ...p, time: t }); }
    const plan = buildFlightPlan(pts, { duration: 30 });
    const top = plan.topSpeed!;
    assert.ok(Math.abs(top.speed - 14) < 0.5, `top speed ${top.speed}`);
    assert.ok(top.s > plan.length / 2, 'on the way down');
    const end = plan.statsAt(plan.duration);
    assert.ok(Math.abs((end.maxSpeed ?? 0) - top.speed) < 1e-9, 'the panel shows the same top speed as the sign');
    const track = { lon: [] as number[], lat: [] as number[], s: [] as number[] };
    for (let k = 0; k <= 200; k++) {
        const s = (k / 200) * plan.length;
        const i = Math.min(pts.length - 1, Math.round((k / 200) * (pts.length - 1)));
        track.lon.push(pts[i].lon); track.lat.push(pts[i].lat); track.s.push(s);
    }
    const [sign] = placeLabelsOnTrack([{ lon: top.lon, lat: top.lat, along: top.s, name: 'Top speed', kind: 'speed' }], track);
    assert.ok(Math.abs(sign.s - top.s) <= plan.length / 200 + 1, 'the sign waits for the way down');
    const [plain] = placeLabelsOnTrack([{ lon: top.lon, lat: top.lat, name: 'Plain', kind: 'speed' }], track);
    assert.ok(plain.s < plan.length / 2, 'without `along` the first pass would count');
});

test('speed: a glider at 200 km/h keeps its speed in flight mode', async () => {
    const { buildFlightPlan } = await import('../src/core/flightPlan.ts');
    const T0 = Date.parse('2026-07-14T12:00:00Z');
    // 55.6 m/s = 200 km/h, 1 Hz, along a parallel
    const pts = Array.from({ length: 600 }, (_, i) => ({ lon: 7 + (i * 55.6) / 77300, lat: 46, ele: 2000, time: T0 + i * 1000 }));
    const air = buildFlightPlan(pts, { duration: 20, altitude: 'gps' });
    const road = buildFlightPlan(pts, { duration: 20 });
    assert.ok(Math.abs(air.topSpeed!.speed * 3.6 - 200) < 5, `flight: ${air.topSpeed!.speed * 3.6} km/h`);
    assert.ok(road.topSpeed!.speed * 3.6 <= 150.5, 'on the ground the cap against glitches stays');
});
