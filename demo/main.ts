import * as maplibregl from 'maplibre-gl';
import {
    TrailFlyover, parseTrack, BASEMAPS, LABEL_REACH, fetchPlaceLabels, fetchVectorPlaceLabels, PlaceLabelsError, CAMERA_PRESETS,
    formatDistance, drawDefaultHud,
    type TrackPoint, type FlyoverLabel, type PresetId, type VideoFormat, type HudFrame, type FlightStop,
} from '../src/index.ts';

const OUTPUTS = {
    story: { width: 1080, height: 1920 },
    feed: { width: 1080, height: 1350 },
    wide: { width: 1920, height: 1080 },
} as const;
type Aspect = keyof typeof OUTPUTS;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
/** Controls that only the onlinetopomap page has; the plain demo page works without them. */
const opt = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;
const stage = $('stage');

const state = {
    aspect: 'feed' as Aspect,
    mode: '3d' as '3d' | '2d',
    camera: 'follow' as 'follow' | 'static',
    /** Multiplier of the default per-kind distance a place may be from the track. */
    reach: 1,
    snow: false,
    snowline: 1000,
    basemap: 'otm-2x',
    /** Highest tile zoom to request; 0 = the basemap's own maximum. */
    maxzoom: 0,
    /** One tile zoom level on screen in tilted views (MapLibre tile LOD). */
    oneLevel: true,
    preset: 'drone' as PresetId,
    duration: 0,
    exaggeration: 1,
    labelsOn: true,
    profile: true,
    stops: false,
    ghost: true,
    /** Intro and outro in seconds; null = chosen by the planner. */
    intro: null as number | null,
    outro: null as number | null,
    /** Speed cell in the panel (needs times in the GPX). */
    speed: 'off' as 'off' | 'current' | 'max',
    /** Title and subtitle typed by the user; null = from the GPX (name, date of the ride). */
    title: null as string | null,
    subtitleText: null as string | null,
    points: [] as TrackPoint[],
    name: '',
    subtitle: '',
    /** Named waypoints from the GPX itself — always available, no network. */
    waypoints: [] as FlyoverLabel[],
    waypointsOn: true,
    /** Towns and peaks (place-name tiles) and, separately, passes and sights (detailed tiles). */
    places: [] as FlyoverLabel[],
    pois: [] as FlyoverLabel[],
    passesOn: true,
    sightsOn: true,
    /** A sign where the track is fastest (needs times in the GPX; from SPEED_SIGN_MIN). */
    speedSign: true,
    topSpeedLabel: null as FlyoverLabel | null,
    /** Camera: turn around the trail (deg, 0 = from behind), tilt and distance; 'auto' = preset. */
    lookFrom: 0,
    /** Preferred compass direction the camera looks towards (0 = north, camera in the south); null = just follow the track. */
    prefHeading: null as number | null,
    /** Max. deviation from prefHeading in degrees. */
    maxTurn: 60,
    tilt: 'auto' as 'auto' | 'steep' | 'flat',
    distance: 1,
    /** Seconds the whole route stays at the end. */
    endHold: 2,
    /** A flight: the trail at the heights of the GPX instead of on the ground. */
    flight: false,
    gpxUrl: '' as string,
};

let fly: TrailFlyover | null = null;
let abort: AbortController | null = null;

// ---------------------------------------------------------------- UI helpers

function status(msg: string, progress?: number) {
    $('status').textContent = msg;
    if (progress !== undefined) $('progress').style.width = `${Math.round(progress * 100)}%`;
}

function setPressed(groupId: string, value: string) {
    for (const b of $(groupId).querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === value));
}

/** During export/prefetch every control is locked (the player rejects changes then); only Cancel works. */
let exporting = false;
/** Labels that arrived during an export: the player takes no changes then, they follow right after. */
let labelsPending = false;

function setBusy(b: boolean) {
    exporting = b;
    for (const el of document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('aside select, aside input, aside button, .bar button, .bar input')) {
        el.disabled = el.id === 'cancel' ? !b : b;
    }
    if (!b && labelsPending) {
        labelsPending = false;
        void applyLabels();
    }
}

/** Shows the current signs; during an export they wait until it is done (a running export takes no changes). */
async function applyLabels() {
    if (exporting) { labelsPending = true; return; }
    await apply({ labels: composeLabels() });
}

/** Applies an option change; problems (missing API key, export running) go to the status line. */
async function apply(patch: Parameters<TrailFlyover['update']>[0]) {
    try {
        await fly?.update(patch);
        renderMeta();
        // A new flight has a new pace: the speed sign's lead (seconds before the spot) moves with it.
        if (fly && 'flight' in patch) await refreshSpeedSign(fly);
    } catch (err) {
        status(`Error: ${(err as Error).message}`);
    }
}

function snowOptions() {
    return state.snow ? { snowline: state.snowline || null } : false;
}

/** Demo stops: three places, a quarter, a half and three quarters of the way, 3 s each. */
function demoStops(): FlightStop[] {
    if (!state.stops) return [];
    // Track length from the raw points (the plan may not exist yet when the player is created).
    let total = 0;
    for (let i = 1; i < state.points.length; i++) {
        const a = state.points[i - 1], b = state.points[i];
        total += Math.hypot((b.lon - a.lon) * 111320 * Math.cos((a.lat * Math.PI) / 180), (b.lat - a.lat) * 111320);
    }
    return [0.25, 0.5, 0.75].map((f, i) => ({ distance: total * f, duration: 3, data: `Stop ${i + 1} of 3` }));
}

function flightOptions() {
    return {
        preset: state.preset, duration: state.duration || undefined, camera: state.camera, stops: demoStops(),
        intro: state.intro ?? undefined, outro: state.outro ?? undefined, endHold: state.endHold,
        headingOffset: state.lookFrom, rangeScale: state.distance, pitch: tiltPitch(),
        altitude: state.flight ? 'gps' as const : 'ground' as const,
        ...(state.prefHeading !== null ? { preferHeading: state.prefHeading, maxTurn: state.maxTurn } : {}),
    };
}

/**
 * The demo's overlay: the built-in panel plus a card while the flight stands at a stop. An app
 * would draw its photo here; `f.stop` says which stop it is and how far through it we are.
 */
function demoHud(ctx: CanvasRenderingContext2D, f: HudFrame) {
    drawDefaultHud(ctx, f);
    drawBrand(ctx, f);
    const stop = f.stop;
    if (!stop) return;
    // Fade in over the first 0.5 s and out over the last 0.5 s of the stop.
    const alpha = Math.min(1, stop.elapsed / 0.5, stop.remaining / 0.5);
    const s = f.scale, w = Math.min(f.width - 120 * s, 720 * s), h = 300 * s;
    const x = (f.width - w) / 2, y = f.height * 0.36 - h / 2 + (1 - alpha) * 16 * s;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 30 * s;
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 22 * s);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#e9ecf1';
    ctx.beginPath();
    ctx.roundRect(x + 18 * s, y + 18 * s, w - 36 * s, h - 96 * s, 12 * s);
    ctx.fill();
    ctx.fillStyle = '#8a93a3';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `500 ${Math.round(26 * s)}px system-ui, sans-serif`;
    ctx.fillText('your photo here', f.width / 2, y + 18 * s + (h - 96 * s) / 2);
    ctx.fillStyle = '#14171c';
    ctx.textAlign = 'left';
    ctx.font = `700 ${Math.round(30 * s)}px system-ui, sans-serif`;
    ctx.fillText(String(stop.stop.data), x + 24 * s, y + h - 40 * s);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#5b6474';
    ctx.font = `500 ${Math.round(26 * s)}px system-ui, sans-serif`;
    ctx.fillText(formatDistance(stop.stop.distance), x + w - 24 * s, y + h - 40 * s);
    ctx.restore();
}

// ---------------------------------------------------------------- branding and title

const BRAND = ['OnlineTopoMap.com', 'powered by Top-O-Map.com'];
/** The font the built-in panel uses for the subtitle, to measure it the same way. */
const FONT_HUD = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
/** Same origin on purpose: an image from another server would block the video export (tainted canvas). */
const BRAND_LOGO = '/favicon-96.png';
const logo = new Image();
logo.onload = () => fly?.setMeta({});
logo.src = BRAND_LOGO;

/** Logo and site name, top right, below the title. In the preview and in every export. */
function drawBrand(ctx: CanvasRenderingContext2D, f: HudFrame) {
    const s = f.scale, right = f.width - 44 * s, font = 'px Inter, system-ui, sans-serif';
    ctx.save();
    // Next to the subtitle when there is room, otherwise below it (a long subtitle would run into the logo).
    ctx.font = `500 ${Math.round(24 * s)}px ${FONT_HUD}`;
    const subEnd = 44 * s + Math.min(ctx.measureText(f.subtitle || '').width, f.width - 88 * s);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.shadowColor = 'rgba(0,0,0,.5)';
    ctx.shadowBlur = 8 * s;
    ctx.font = `600 ${Math.round(34 * s)}${font}`;
    let w = ctx.measureText(BRAND[0]).width;
    ctx.font = `500 ${Math.round(23 * s)}${font}`;
    w = Math.max(w, ctx.measureText(BRAND[1]).width);
    const x = right - w;
    const top = !f.subtitle || subEnd < x - 110 * s ? 96 * s : 140 * s;
    ctx.fillStyle = 'rgba(255,255,255,.8)';
    ctx.fillText(BRAND[1], x, top + 41 * s);
    ctx.font = `600 ${Math.round(34 * s)}${font}`;
    ctx.fillStyle = 'rgba(255,255,255,.95)';
    ctx.fillText(BRAND[0], x, top);
    if (logo.complete && logo.naturalWidth) {
        ctx.fillStyle = '#fff'; // the icon is transparent inside
        ctx.beginPath();
        ctx.arc(x - 49 * s, top + 32 * s, 33 * s, 0, 2 * Math.PI);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.drawImage(logo, x - 84 * s, top - 3 * s, 70 * s, 70 * s);
    }
    ctx.restore();
}

/** Title and subtitle as shown: the user's text, otherwise the GPX name and the date of the ride. */
function videoMeta() {
    return { title: state.title ?? state.name, subtitle: state.subtitleText ?? state.subtitle };
}

/** Camera tilt from the preset's: "steep" looks more from above (past hills), "flat" towards the horizon. */
function tiltPitch() {
    if (state.tilt === 'auto' || state.mode === '2d') return undefined;
    const p = CAMERA_PRESETS[state.preset]?.pitch ?? 60;
    return state.tilt === 'steep' ? Math.max(25, p - 18) : Math.min(78, p + 10);
}

/** Below this top speed (km/h) there is no sign: a walk or a city ride needs none. */
const SPEED_SIGN_MIN = 20;

/** Everything shown as a sign, by the switches of the page. */
function composeLabels(): FlyoverLabel[] {
    const own = state.waypointsOn ? state.waypoints : [];
    // A pass or sight the user already has as a waypoint is shown once, with the user's name.
    const ownSpot = (l: FlyoverLabel) => own.some(w => Math.hypot((w.lon - l.lon) * 111320 * Math.cos((l.lat * Math.PI) / 180), (w.lat - l.lat) * 111320) < 150);
    return [
        ...own,
        ...(state.labelsOn ? state.places : []),
        ...state.pois.filter(l => (l.kind === 'pass' ? state.passesOn : state.sightsOn) && !ownSpot(l)),
        ...(state.speedSign && state.topSpeedLabel ? [state.topSpeedLabel] : []),
    ];
}

function labelReach() {
    return Object.fromEntries(Object.entries(LABEL_REACH).map(([kind, m]) => [kind, m * state.reach]));
}

function renderMeta() {
    const plan = fly?.flightPlan;
    if (!plan) return;
    const m = plan.meta;
    const rows: Array<[string, string, string?]> = [
        ['Track length', formatDistance(plan.length)],
        ['Video', `${plan.duration.toFixed(1)} s (intro ${m.intro.toFixed(1)} s, outro ${m.outro.toFixed(1)} s, end ${m.endHold.toFixed(1)} s${plan.stops.length ? `, ${plan.stops.length} stops` : ''})`],
        ['Camera', `${m.camera === 'static' ? 'static, ' : ''}${(m.range / 1000).toFixed(1)} km from the target, pitch ${Math.round(m.pitch)}°`],
        ['Speed', `${Math.round(m.followSpeed * 3.6).toLocaleString('en-US')} km/h over the ground`],
        ['Place names', `${fly!.labelCount} on the route`],
        ['Output', `${fly!.output.width}×${fly!.output.height}`],
        ['Smoothness', '— (press play)', 'fps'],
    ];
    // Built as elements with textContent: nothing here is ever parsed as HTML.
    $('meta').replaceChildren(...rows.flatMap(([k, v, id]) => {
        const key = document.createElement('span');
        key.textContent = k;
        const value = document.createElement('span');
        value.textContent = v;
        if (id) value.id = id;
        return [key, value];
    }));
}

// ---------------------------------------------------------------- frame pacing meter

const pacing = { last: 0, deltas: [] as number[] };
function recordFrame() {
    const now = performance.now();
    if (pacing.last) pacing.deltas.push(now - pacing.last);
    pacing.last = now;
}
function reportPacing() {
    const d = pacing.deltas.slice(5); // skip warm-up
    if (d.length < 10) return;
    const sorted = [...d].sort((a, b) => a - b);
    const avg = d.reduce((a, b) => a + b, 0) / d.length;
    const p95 = sorted[Math.floor(d.length * 0.95)];
    const long = d.filter(x => x > 25).length;
    const text = `${(1000 / avg).toFixed(0)} fps · p95 ${p95.toFixed(1)} ms · long frames ${long}/${d.length}`;
    const el = document.getElementById('fps');
    if (el) el.textContent = text;
    (window as unknown as { __pacing: unknown }).__pacing = { avgFps: 1000 / avg, p95, long, frames: d.length };
}

// ---------------------------------------------------------------- player lifecycle

function tileLodOpt() {
    return state.oneLevel ? { maxZoomLevelsOnScreen: 1, tileCountMaxMinRatio: 5 } : undefined;
}

function basemapOpt() {
    const b = BASEMAPS[state.basemap];
    return state.maxzoom ? { ...b, maxzoom: Math.min(state.maxzoom, b.maxzoom) } : state.basemap;
}

async function createPlayer() {
    abort?.abort();
    fly?.destroy();
    stage.replaceChildren();
    status('Preparing…', 0);
    const player = new TrailFlyover(stage, {
        maplibregl,
        output: OUTPUTS[state.aspect],
        basemap: basemapOpt(),
        apiKeys: { topomap: TOPOMAP_KEY },
        tileLod: tileLodOpt(),
        exaggeration: state.exaggeration,
        flight: flightOptions(),
        labels: composeLabels(),
        labelReach: labelReach(),
        elevationProfile: state.profile,
        speed: state.speed === 'off' ? null : state.speed,
        hud: demoHud,
        ghostTrail: state.ghost,
        mode: state.mode,
        snow: snowOptions(),
        maxTileCacheSize: Number(new URLSearchParams(location.search).get('cache')) || undefined,
    });
    fly = player;
    (window as unknown as { __fly: TrailFlyover }).__fly = player;
    player.on('time', t => {
        const d = player.duration;
        $('time').textContent = `${t.toFixed(1)} / ${d.toFixed(1)} s`;
        ($('scrub') as HTMLInputElement).value = String(d ? Math.round((t / d) * 1000) : 0);
        if (player.isPlaying) recordFrame();
    });
    player.on('state', s => {
        $('play').textContent = s === 'playing' ? '⏸ Pause' : '▶ Play';
        if (s === 'playing') { pacing.last = 0; pacing.deltas = []; }
        if (s === 'paused' || s === 'ended') reportPacing();
    });
    player.on('status', s => status(s));
    await player.load(state.points, videoMeta());
    if (player !== fly) return; // replaced by a newer player while loading (aspect switched, new GPX)
    renderMeta();
    showFlightHint();
    await refreshSpeedSign(player);
    const hint = opt('speedHint');
    if (hint) hint.textContent = player.flightPlan?.statsAt(0).speed == null ? 'This track has no times, so no speed can be shown.' : '';
    status('Ready. Tip: “Preload tiles” before playing = no holes in the map.', 0);
}

async function loadTrack(data: ArrayBuffer, fallbackName: string) {
    const gpx = parseTrack(data);
    if (gpx.points.length < 2) throw new Error('No track found in this file.');
    state.points = gpx.points;
    state.waypoints = gpx.waypoints.map(w => ({ ...w, kind: 'waypoint' }));
    state.name = gpx.name ?? fallbackName;
    const t0 = gpx.points.find(p => p.time)?.time;
    state.subtitle = t0 ? new Date(t0).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
    $('trackInfo').textContent = `${state.name} · ${gpx.points.length.toLocaleString('en-US')} points`;
    // A new track brings its own name and date.
    state.title = state.subtitleText = null;
    const ti = opt<HTMLInputElement>('videoTitle'), su = opt<HTMLInputElement>('videoSubtitle');
    if (ti) ti.value = state.name;
    if (su) su.value = state.subtitle;

    state.places = [];
    state.pois = [];
    state.topSpeedLabel = null;
    await createPlayer();
    if (state.labelsOn) void loadLabels();
    void loadPois();
}

let labelRun = 0;
async function loadLabels() {
    const run = ++labelRun; // a newer track or request wins; late answers for an old track are dropped
    try {
        status('Looking up place names…');
        // Precomputed labels next to the GPX (e.g. tolmin.places.json), otherwise OpenStreetMap/Overpass.
        const local = state.gpxUrl ? await fetch(state.gpxUrl.replace(/\.(gpx|fit|igc)$/i, '.places.json')).catch(() => null) : null;
        const places: FlyoverLabel[] = local?.ok ? await local.json() : await fetchPlaceLabels(state.points);
        if (run !== labelRun) return;
        state.places = places;
        await applyLabels();
        status(`Place names: ${fly?.labelCount ?? 0} on the route (of ${composeLabels().length} around it)`);
    } catch (err) {
        if (run === labelRun) status(`Place names could not be loaded (${(err as Error).message}).`);
    }
}

let poiRun = 0;
/**
 * Passes and sights close to the track. Sights are in the detailed tiles (zoom 14) only; for a track
 * too long for those, passes alone come from the place-name zoom.
 */
async function loadPois() {
    const run = ++poiRun;
    const near = { kinds: [] as string[], peaks: false, maxOffTrack: 300 };
    let pois: FlyoverLabel[] = [];
    try {
        try {
            pois = await fetchVectorPlaceLabels(state.points, { ...near, zoom: 14, passes: true, sights: true, maxTiles: 400 });
        } catch (err) {
            if (err instanceof PlaceLabelsError) pois = err.labels;
            else if (/even at zoom/.test((err as Error).message)) pois = await fetchVectorPlaceLabels(state.points, { ...near, zoom: 12, passes: true });
            else throw err;
        }
    } catch (err) {
        if (err instanceof PlaceLabelsError) pois = err.labels;
        else return; // passes and sights are a bonus; the video works without them
    }
    if (run !== poiRun) return;
    state.pois = pois;
    await applyLabels();
}

/** Under the flight switch: what it does, or why it does nothing for this track. */
function showFlightHint() {
    const hint = opt('flightHint');
    if (!hint) return;
    const grounded = state.flight && fly?.flightPlan?.meta.altitude === 'ground';
    hint.textContent = grounded && state.mode === '2d'
        ? 'The 2D map has no terrain, so the track lies flat. Switch to 3D terrain to see it in the air.'
        : grounded
            ? 'This track has no heights, so it stays on the ground.'
            : 'For paragliding, gliding or drone flights. The track floats at the recorded height, with a dashed line down to the ground.';
}

/** Height of the trail at the top-speed spot (flight). */
function topSpeedAlt(player: TrailFlyover) {
    const plan = player.flightPlan;
    if (!plan?.topSpeed) return undefined;
    const { s, alt } = plan.track;
    let i = 0;
    while (i < s.length - 1 && s[i] < plan.topSpeed.s) i++;
    return alt[i];
}

/** Recomputes the speed sign for the player's current plan and shows it if it changed. */
async function refreshSpeedSign(player: TrailFlyover) {
    const before = state.topSpeedLabel;
    updateSpeedSign(player);
    const after = state.topSpeedLabel;
    if (state.speedSign && (before?.name !== after?.name || before?.along !== after?.along || before?.alt !== after?.alt) && player === fly) {
        await player.update({ labels: composeLabels() });
    }
}

/** The sign at the fastest spot, from the plan (it filters GPS glitches). */
function updateSpeedSign(player: TrailFlyover) {
    const top = player.flightPlan?.topSpeed;
    const kmh = top ? Math.round(top.speed * 3.6) : 0;
    state.topSpeedLabel = top && kmh >= SPEED_SIGN_MIN
        // About 2.5 s before the trail gets there: the sign is in the picture ahead of the trail and
        // the trail runs into it (placed exactly at the tip, it slides out at the bottom at once).
        ? {
            lon: top.lon, lat: top.lat, along: Math.max(0, top.s - (player.flightPlan?.meta.followSpeed ?? 0) * 2.5),
            name: `Top speed ${kmh} km/h`, kind: 'speed', color: '#e5484d',
            // On a flight the sign is at the height of the trail, where it happened.
            alt: player.flightPlan?.meta.altitude === 'gps' ? topSpeedAlt(player) : undefined,
        }
        : null;
}

// ---------------------------------------------------------------- export

async function saveBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.textContent = `⬇ ${filename} (${(blob.size / 1e6).toFixed(1)} MB)`;
    $('downloads').prepend(a);
    // Dev server (scripts/devserver.py) can store results next to the project.
    if (new URLSearchParams(location.search).has('save')) {
        await fetch(`/save/${encodeURIComponent(filename)}`, { method: 'PUT', body: blob });
    }
}

function slug() {
    const name = videoMeta().title || 'flyover';
    return name.replace(/ä/gi, 'ae').replace(/ö/gi, 'oe').replace(/ü/gi, 'ue').replace(/ß/g, 'ss')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'flyover';
}

async function runExport(kind: VideoFormat | 'png') {
    if (!fly) return;
    abort = new AbortController();
    setBusy(true);
    const started = performance.now();
    try {
        if (kind === 'png') {
            status('Rendering the image…');
            await saveBlob(await fly.exportImage(), `${slug()}-${state.aspect}.png`);
            status('Image done.', 1);
        } else {
            const video = await fly.exportVideo({
                format: kind,
                signal: abort.signal,
                onProgress: f => status(`Rendering the video… ${Math.round(f * 100)} %`, f),
            });
            await saveBlob(video.blob, `${slug()}-${state.aspect}.${video.extension}`);
            const secs = ((performance.now() - started) / 1000).toFixed(0);
            status(`Video done in ${secs} s (${video.codec.toUpperCase()}).`, 1);
            (window as unknown as { __lastExport: unknown }).__lastExport = { size: video.blob.size, codec: video.codec, secs };
        }
    } catch (err) {
        status((err as Error).name === 'AbortError' ? 'Cancelled.' : `Error: ${(err as Error).message}`, 0);
        console.error(err);
    } finally {
        setBusy(false);
        abort = null;
    }
}

// ---------------------------------------------------------------- wiring

/** Key for the Top-O-Map tile server. It is visible in the browser anyway: restrict it to your domains on the server. */
const TOPOMAP_KEY = 'LnVlv0cDl9gyaVskfFiBhh6jtPEKC91Q';
const DEMO_BASEMAPS = ['otm-2x', 'otm', 'otm-tom2x', 'otm-relief'];
const bmSelect = $('basemap') as HTMLSelectElement;
for (const id of DEMO_BASEMAPS) bmSelect.add(new Option(BASEMAPS[id].label, id));
bmSelect.value = state.basemap;
const showBasemapHint = () => {
    const b = BASEMAPS[state.basemap];
    const sharing = {
        open: 'Sharing the video: open licence, the credit in the video is enough.',
        personal: 'Sharing the video: fine for personal, non-commercial posts (the credit is in the video).',
        no: '⚠️ The provider’s terms do not allow exporting the map and sharing it outside the app.',
    }[b.sharing ?? 'personal'];
    $('basemapHint').textContent = `${b.coverage ? `Coverage: ${b.coverage}. ` : ''}${sharing}`;
};
showBasemapHint();

bmSelect.onchange = async () => {
    state.basemap = bmSelect.value;
    showBasemapHint();
    await apply({ basemap: basemapOpt() });
};
const oneLevelBox = opt<HTMLInputElement>('oneLevel');
if (oneLevelBox) oneLevelBox.onchange = async e => {
    state.oneLevel = (e.target as HTMLInputElement).checked;
    await apply({ tileLod: tileLodOpt() });
};
const maxzoomSel = opt<HTMLSelectElement>('maxzoom');
if (maxzoomSel) maxzoomSel.onchange = async e => {
    state.maxzoom = Number((e.target as HTMLSelectElement).value);
    await apply({ basemap: basemapOpt() });
};

$('aspect').onclick = async e => {
    const v = (e.target as HTMLElement).closest('button')?.dataset.v as Aspect | undefined;
    if (!v || v === state.aspect) return;
    state.aspect = v;
    setPressed('aspect', v);
    await createPlayer();
};
$('mode').onclick = async e => {
    const v = (e.target as HTMLElement).closest('button')?.dataset.v as '3d' | '2d' | undefined;
    if (!v || v === state.mode) return;
    state.mode = v;
    setPressed('mode', v);
    dimPreset();
    // The tilt setting applies to the 3D camera only.
    await apply({ mode: v, flight: flightOptions() });
    showFlightHint();
};
/** Camera style presets only apply to a flying 3D camera. */
function dimPreset() {
    ($('preset') as HTMLElement).style.opacity = state.mode === '2d' || state.camera === 'static' ? '0.4' : '1';
}
$('camera').onclick = async e => {
    const v = (e.target as HTMLElement).closest('button')?.dataset.v as 'follow' | 'static' | undefined;
    if (!v || v === state.camera) return;
    state.camera = v;
    setPressed('camera', v);
    dimPreset();
    await apply({ flight: flightOptions() });
};
($('reach') as HTMLInputElement).oninput = e => {
    state.reach = Number((e.target as HTMLInputElement).value) / 100;
    $('reachLabel').textContent = `villages within ${Math.round(LABEL_REACH.village * state.reach)} m`;
};
($('reach') as HTMLInputElement).onchange = async () => {
    await apply({ labelReach: labelReach() });
    status(`Place names: ${fly?.labelCount ?? 0} on the route (of ${composeLabels().length} around it)`);
};
($('snow') as HTMLInputElement).onchange = async e => {
    state.snow = (e.target as HTMLInputElement).checked;
    $('snowBox').hidden = !state.snow;
    await apply({ snow: snowOptions() });
};
($('snowline') as HTMLInputElement).oninput = e => {
    state.snowline = Number((e.target as HTMLInputElement).value);
    $('snowlineLabel').textContent = state.snowline ? `${state.snowline} m a.s.l.` : 'everywhere';
};
($('snowline') as HTMLInputElement).onchange = async () => {
    await apply({ snow: snowOptions() });
};
($('sample') as HTMLSelectElement).onchange = e => loadSample((e.target as HTMLSelectElement).value);
$('preset').onclick = async e => {
    const v = (e.target as HTMLElement).closest('button')?.dataset.v as PresetId | undefined;
    if (!v) return;
    state.preset = v;
    setPressed('preset', v);
    await apply({ flight: flightOptions() });
};
($('duration') as HTMLInputElement).oninput = e => {
    state.duration = Number((e.target as HTMLInputElement).value);
    $('durLabel').textContent = state.duration ? `${state.duration} s` : 'auto';
};
($('duration') as HTMLInputElement).onchange = async () => {
    await apply({ flight: flightOptions() });
};
($('exaggeration') as HTMLInputElement).oninput = e => {
    state.exaggeration = Number((e.target as HTMLInputElement).value);
    $('exLabel').textContent = `${state.exaggeration.toFixed(1)}×`;
};
($('exaggeration') as HTMLInputElement).onchange = async () => {
    await apply({ exaggeration: state.exaggeration });
};
($('labels') as HTMLInputElement).onchange = async e => {
    state.labelsOn = (e.target as HTMLInputElement).checked;
    if (state.labelsOn && !state.places.length) await loadLabels();
    else await apply({ labels: composeLabels() });
};
($('profile') as HTMLInputElement).onchange = async e => {
    state.profile = (e.target as HTMLInputElement).checked;
    await apply({ elevationProfile: state.profile });
};
($('stops') as HTMLInputElement).onchange = async e => {
    state.stops = (e.target as HTMLInputElement).checked;
    await apply({ flight: flightOptions() });
};
($('ghost') as HTMLInputElement).onchange = async e => {
    state.ghost = (e.target as HTMLInputElement).checked;
    await apply({ ghostTrail: state.ghost });
};

const titleInput = opt<HTMLInputElement>('videoTitle');
if (titleInput) titleInput.oninput = () => { state.title = titleInput.value.trim(); fly?.setMeta(videoMeta()); };
const subtitleInput = opt<HTMLInputElement>('videoSubtitle');
if (subtitleInput) subtitleInput.oninput = () => { state.subtitleText = subtitleInput.value.trim(); fly?.setMeta(videoMeta()); };
for (const [id, key] of [['intro', 'intro'], ['outro', 'outro']] as const) {
    const sel = opt<HTMLSelectElement>(id);
    if (sel) sel.onchange = async () => {
        state[key] = sel.value === '' ? null : Number(sel.value);
        await apply({ flight: flightOptions() });
    };
}
const onBox = (id: string, fn: (on: boolean) => void) => {
    const el = opt<HTMLInputElement>(id);
    if (el) el.onchange = async () => { fn(el.checked); await apply({ labels: composeLabels() }); };
};
onBox('waypoints', on => { state.waypointsOn = on; });
onBox('passes', on => { state.passesOn = on; });
onBox('sights', on => { state.sightsOn = on; });
onBox('speedSign', on => { state.speedSign = on; });
const flightSel = (id: string, fn: (v: string) => void) => {
    const el = opt<HTMLInputElement | HTMLSelectElement>(id);
    if (el) el.onchange = async () => { fn(el.value); await apply({ flight: flightOptions() }); };
};
flightSel('lookFrom', v => { state.lookFrom = Number(v); });
// Slider: -45 = off (follow the track), 0 = N, 45 = NE, … 315 = NW (compass degrees the camera looks towards).
flightSel('prefHeading', v => { const n = Number(v); state.prefHeading = Number.isFinite(n) && n >= 0 ? n % 360 : null; });
flightSel('maxTurn', v => { state.maxTurn = Number(v); });
flightSel('tilt', v => { state.tilt = v as typeof state.tilt; });
flightSel('distance', v => { state.distance = Number(v); });
flightSel('endHold', v => { state.endHold = Number(v); });
const flightBox = opt<HTMLInputElement>('flight');
if (flightBox) flightBox.onchange = async () => {
    state.flight = flightBox.checked;
    await apply({ flight: flightOptions() });
    showFlightHint();
};

const lookLabel = opt('lookFromLabel'), lookInput = opt<HTMLInputElement>('lookFrom');
if (lookInput && lookLabel) lookInput.addEventListener('input', () => {
    const v = Number(lookInput.value);
    lookLabel.textContent = v === 0 ? 'from behind' : `${Math.abs(v)}° from the ${v > 0 ? 'right' : 'left'}`;
});

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const prefLabel = opt('prefHeadingLabel'), prefInput = opt<HTMLInputElement>('prefHeading');
if (prefInput && prefLabel) prefInput.addEventListener('input', () => {
    const n = Number(prefInput.value);
    if (!(n >= 0)) { prefLabel.textContent = 'follows the track'; return; }
    const i = Math.round(n / 45) % 8;
    prefLabel.textContent = `${COMPASS[i]} (from ${COMPASS[(i + 4) % 8]})`;
});
const turnLabel = opt('maxTurnLabel'), turnInput = opt<HTMLInputElement>('maxTurn');
if (turnInput && turnLabel) turnInput.addEventListener('input', () => {
    turnLabel.textContent = `±${Number(turnInput.value)}°`;
});

const speedSel = opt<HTMLSelectElement>('speed');
if (speedSel) speedSel.onchange = async () => {
    state.speed = speedSel.value as typeof state.speed;
    await apply({ speed: state.speed === 'off' ? null : state.speed });
};

$('play').onclick = () => fly?.toggle();
($('scrub') as HTMLInputElement).oninput = e => {
    if (!fly) return;
    fly.pause();
    fly.seek((Number((e.target as HTMLInputElement).value) / 1000) * fly.duration);
};
$('openGpx').onclick = () => $('gpx').click();
($('gpx') as HTMLInputElement).onchange = async e => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    state.gpxUrl = '';
    await loadTrack(await f.arrayBuffer(), f.name.replace(/\.(gpx|fit|igc)$/i, '')).catch(err => status(`Error: ${err.message}`));
};
$('prefetch').onclick = async () => {
    if (!fly) return;
    abort = new AbortController();
    setBusy(true);
    try {
        await fly.prefetch(f => status(`Preloading tiles… ${Math.round(f * 100)} %`, f), abort.signal);
        status('Tiles loaded — playback will run from the cache.', 1);
    } catch (err) {
        status((err as Error).name === 'AbortError' ? 'Cancelled.' : `Error: ${(err as Error).message}`);
    } finally {
        setBusy(false);
    }
};
$('exportMp4').onclick = () => runExport('mp4');
$('exportWebm').onclick = () => runExport('webm');
$('exportPng').onclick = () => runExport('png');
$('cancel').onclick = () => abort?.abort();
addEventListener('keydown', e => {
    // On a focused control the space bar operates that control, not the player.
    const t = e.target as HTMLElement;
    if (e.code === 'Space' && !t.closest?.('input, textarea, select, button, summary, a')) { e.preventDefault(); fly?.toggle(); }
});

// Default track (?gpx=… or the sample selector)
/**
 * Only files from this demo's own server: `?gpx=` must not make the page fetch from elsewhere
 * (a link could otherwise load someone else's file and its place names into the demo).
 */
function sameOriginPath(value: string | null): string | null {
    if (!value) return null;
    try {
        const u = new URL(value, location.href);
        return u.origin === location.origin && /\.(gpx|fit|igc)$/i.test(u.pathname) ? u.pathname.replace(/^\//, '') : null;
    } catch {
        return null;
    }
}

function loadSample(url: string) {
    return fetch(url)
        .then(r => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${url}: HTTP ${r.status}`))))
        .then(t => { state.gpxUrl = url; return loadTrack(t, 'Track'); })
        .catch(err => status(`Error: ${err.message}`));
}
const requested = new URLSearchParams(location.search).get('gpx');
const gpxParam = sameOriginPath(requested) ?? 'AlpedHuez.gpx';
if (requested && !sameOriginPath(requested)) status('The ?gpx= parameter only accepts .gpx, .fit and .igc files from this server.');
($('sample') as HTMLSelectElement).value = gpxParam;
void loadSample(gpxParam);
