/**
 * The trail as a line in the air: a MapLibre custom layer that draws the track at its own heights
 * (a flight from the GPX) instead of on the ground. MapLibre's `line` layers always lie on the
 * terrain, so this draws the line itself with WebGL.
 *
 * - `renderingMode: '3d'` shares the depth buffer with the terrain: a mountain in front of the
 *   flight path hides it, as it should.
 * - The line is a ribbon facing the screen with a fixed width in pixels, mitred joins and soft
 *   edges, drawn three times: the faint whole route, a dark casing and the trail colour.
 * - The trail is revealed up to a distance along the track (`setProgress`), cut exactly at the tip.
 * - Positions are stored relative to the track's first point and the matrix is shifted there in
 *   double precision, so the line does not jitter when the camera is close.
 */
import type * as MapLibre from 'maplibre-gl';

export interface Trail3DData {
    lon: ArrayLike<number>;
    lat: ArrayLike<number>;
    /** Height of each point in metres as drawn, i.e. already exaggerated like the terrain. */
    alt: ArrayLike<number>;
    /** Distance along the track (m), as `FlightPlan.distanceAt`. */
    s: ArrayLike<number>;
}

export interface Trail3DStyle {
    trail: string;
    casing: string;
    ghost: string;
    /** Opacity of the faint whole route; 0 hides it. */
    ghostOpacity: number;
    /** Line widths in CSS pixels. */
    width: number;
    casingWidth: number;
    ghostWidth: number;
}

const VERT = `
attribute vec3 aPos;
attribute vec3 aPrev;
attribute vec3 aNext;
attribute float aSide;
attribute float aDist;
uniform mat4 uMatrix;
uniform vec2 uViewport;
uniform float uWidth;
varying float vDist;
varying float vSide;
vec2 screen(vec4 c) { return c.xy / c.w * uViewport * 0.5; }
void main() {
    vec4 c = uMatrix * vec4(aPos, 1.0);
    vDist = aDist;
    vSide = aSide;
    // Behind the camera there is no screen direction to widen along; the GPU clips the rest.
    if (c.w <= 0.0) { gl_Position = c; return; }
    vec4 cp = uMatrix * vec4(aPrev, 1.0);
    vec4 cn = uMatrix * vec4(aNext, 1.0);
    vec2 s = screen(c);
    // A neighbour behind the camera gives no direction: use the other side.
    vec2 d1 = cp.w > 0.0 ? s - screen(cp) : vec2(0.0);
    vec2 d2 = cn.w > 0.0 ? screen(cn) - s : vec2(0.0);
    if (dot(d1, d1) < 1e-8) d1 = d2;
    if (dot(d2, d2) < 1e-8) d2 = d1;
    vec2 n = vec2(0.0, 1.0);
    float len = 1.0;
    if (dot(d1, d1) > 1e-8) {
        vec2 t1 = normalize(d1), t2 = normalize(d2);
        vec2 n1 = vec2(-t1.y, t1.x), n2 = vec2(-t2.y, t2.x);
        vec2 m = n1 + n2;
        if (dot(m, m) < 1e-6) { n = n1; } else {
            n = normalize(m);
            len = 1.0 / max(dot(n, n1), 0.5); // mitre, limited to twice the width at sharp turns
        }
    }
    c.xy += n * len * uWidth * 0.5 * aSide / (uViewport * 0.5) * c.w;
    gl_Position = c;
}`;

const FRAG = `
precision highp float;
uniform vec4 uColor;
uniform float uProgress;
uniform float uFeather;
varying float vDist;
varying float vSide;
void main() {
    if (vDist > uProgress) discard;
    float a = uColor.a * (1.0 - smoothstep(1.0 - uFeather, 1.0, abs(vSide)));
    gl_FragColor = vec4(uColor.rgb * a, a);
}`;

/** #rrggbb / #rgb / rgb() / rgba() to straight RGBA in 0..1. */
export function parseColor(css: string): [number, number, number, number] {
    const h = css.trim();
    if (h.startsWith('#')) {
        const x = h.length === 4 ? h.slice(1).split('').map(c => c + c).join('') : h.slice(1, 7);
        const a = h.length === 9 ? parseInt(h.slice(7, 9), 16) / 255 : 1;
        return [parseInt(x.slice(0, 2), 16) / 255, parseInt(x.slice(2, 4), 16) / 255, parseInt(x.slice(4, 6), 16) / 255, a];
    }
    const m = h.match(/rgba?\(([^)]+)\)/);
    if (m) {
        const v = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
        return [v[0] / 255, v[1] / 255, v[2] / 255, v.length > 3 ? v[3] : 1];
    }
    return [1, 1, 1, 1];
}

/** 4×4 column-major multiply, a · b, in double precision. */
function mul(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
    const o = new Float64Array(16);
    for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
            let v = 0;
            for (let k = 0; k < 4; k++) v += a[k * 4 + r] * b[c * 4 + k];
            o[c * 4 + r] = v;
        }
    }
    return o;
}

export class Trail3DLayer implements MapLibre.CustomLayerInterface {
    readonly type = 'custom' as const;
    readonly renderingMode = '3d' as const;
    /** Distance along the track the trail is drawn to. */
    progress = 0;
    private gl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
    private program: WebGLProgram | null = null;
    private vbo: WebGLBuffer | null = null;
    private ibo: WebGLBuffer | null = null;
    private count = 0;
    private origin: [number, number, number] = [0, 0, 0];
    /** The last matrix, shifted to `origin`: also projects the tip for the overlay. */
    private matrix: Float64Array | null = null;
    private viewport: [number, number] = [1, 1];
    private vertices: Float32Array = new Float32Array(0);
    private indices: Uint32Array = new Uint32Array(0);
    private map: MapLibre.Map | null = null;
    readonly id: string;
    private readonly ml: typeof MapLibre;
    private style: Trail3DStyle;

    constructor(id: string, ml: typeof MapLibre, data: Trail3DData, style: Trail3DStyle) {
        this.id = id;
        this.ml = ml;
        this.style = style;
        this.setData(data);
    }

    /** Builds the ribbon: two vertices per point (left, right), two triangles per segment. */
    setData(d: Trail3DData) {
        const n = d.lon.length;
        const merc = (i: number) => this.ml.MercatorCoordinate.fromLngLat([d.lon[i], d.lat[i]], d.alt[i]);
        const o = n ? merc(0) : { x: 0, y: 0, z: 0 };
        this.origin = [o.x, o.y, o.z ?? 0];
        const P = new Float64Array(n * 3);
        for (let i = 0; i < n; i++) {
            const m = merc(i);
            P[i * 3] = m.x - this.origin[0];
            P[i * 3 + 1] = m.y - this.origin[1];
            P[i * 3 + 2] = (m.z ?? 0) - this.origin[2];
        }
        // per vertex: pos 3, prev 3, next 3, side 1, dist 1 = 11 floats
        const V = new Float32Array(n * 2 * 11);
        for (let i = 0; i < n; i++) {
            const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
            for (let k = 0; k < 2; k++) {
                const o2 = (i * 2 + k) * 11;
                for (let j = 0; j < 3; j++) {
                    V[o2 + j] = P[i * 3 + j];
                    V[o2 + 3 + j] = P[a * 3 + j];
                    V[o2 + 6 + j] = P[b * 3 + j];
                }
                V[o2 + 9] = k ? 1 : -1;
                V[o2 + 10] = d.s[i];
            }
        }
        const I = new Uint32Array(Math.max(0, n - 1) * 6);
        for (let i = 0; i < n - 1; i++) {
            const v = i * 2;
            I.set([v, v + 1, v + 2, v + 1, v + 3, v + 2], i * 6);
        }
        this.vertices = V;
        this.indices = I;
        if (this.gl) this.upload();
    }

    setStyle(style: Trail3DStyle) {
        this.style = style;
        this.map?.triggerRepaint();
    }

    setProgress(s: number) {
        this.progress = s;
    }

    onAdd(map: MapLibre.Map, gl: WebGLRenderingContext | WebGL2RenderingContext) {
        this.map = map;
        this.gl = gl;
        const sh = (type: number, src: string) => {
            const x = gl.createShader(type)!;
            gl.shaderSource(x, src);
            gl.compileShader(x);
            if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(`trail3d shader: ${gl.getShaderInfoLog(x)}`);
            return x;
        };
        const p = gl.createProgram()!;
        gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
        gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FRAG));
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`trail3d program: ${gl.getProgramInfoLog(p)}`);
        this.program = p;
        this.vbo = gl.createBuffer();
        this.ibo = gl.createBuffer();
        // 32-bit indices: core in WebGL2, an extension in WebGL1.
        if (!(typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext)) gl.getExtension('OES_element_index_uint');
        this.upload();
    }

    private upload() {
        const gl = this.gl!;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
        gl.bufferData(gl.ARRAY_BUFFER, this.vertices, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.indices, gl.STATIC_DRAW);
        this.count = this.indices.length;
    }

    onRemove(_map: MapLibre.Map, gl: WebGLRenderingContext | WebGL2RenderingContext) {
        if (this.program) gl.deleteProgram(this.program);
        if (this.vbo) gl.deleteBuffer(this.vbo);
        if (this.ibo) gl.deleteBuffer(this.ibo);
        this.program = this.vbo = this.ibo = null;
        this.gl = null;
        this.map = null;
        this.matrix = null;
    }

    render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: MapLibre.CustomRenderMethodInput) {
        const p = this.program;
        if (!p || !this.count) return;
        const T = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, this.origin[0], this.origin[1], this.origin[2], 1]);
        this.matrix = mul(args.defaultProjectionData.mainMatrix as ArrayLike<number>, T);
        this.viewport = [gl.drawingBufferWidth, gl.drawingBufferHeight];
        const pr = this.map?.getPixelRatio() ?? 1;

        gl.useProgram(p);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
        const F = 4, stride = 11 * F;
        const attr = (name: string, size: number, offset: number) => {
            const loc = gl.getAttribLocation(p, name);
            if (loc < 0) return;
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset * F);
        };
        attr('aPos', 3, 0);
        attr('aPrev', 3, 3);
        attr('aNext', 3, 6);
        attr('aSide', 1, 9);
        attr('aDist', 1, 10);
        gl.uniformMatrix4fv(gl.getUniformLocation(p, 'uMatrix'), false, Float32Array.from(this.matrix));
        gl.uniform2f(gl.getUniformLocation(p, 'uViewport'), this.viewport[0], this.viewport[1]);

        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // premultiplied, as MapLibre draws
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(false);
        gl.disable(gl.CULL_FACE);
        // Pull the ribbon a little towards the camera: where the flight touches the ground it stays visible.
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(-2, -2);

        const draw = (color: string, opacity: number, width: number, progress: number) => {
            if (opacity <= 0 || width <= 0) return;
            const c = parseColor(color);
            const w = width * pr;
            gl.uniform4f(gl.getUniformLocation(p, 'uColor'), c[0], c[1], c[2], c[3] * opacity);
            gl.uniform1f(gl.getUniformLocation(p, 'uWidth'), w + 1.5);
            gl.uniform1f(gl.getUniformLocation(p, 'uFeather'), Math.min(1, 3 / (w + 1.5)));
            gl.uniform1f(gl.getUniformLocation(p, 'uProgress'), progress);
            gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_INT, 0);
        };
        const st = this.style;
        draw(st.ghost, st.ghostOpacity, st.ghostWidth, 1e30);
        if (this.progress > 0) {
            draw(st.casing, 1, st.casingWidth, this.progress);
            draw(st.trail, 1, st.width, this.progress);
        }
        gl.disable(gl.POLYGON_OFFSET_FILL);
    }

    /**
     * Where a point at a height (m, exaggerated) is in the picture, as fractions of its width and
     * height (0..1 from the top left), with the matrix of the last frame drawn; null when nothing
     * was drawn yet or the point is behind the camera.
     */
    project(lon: number, lat: number, alt: number): { x: number; y: number } | null {
        const M = this.matrix;
        if (!M) return null;
        const m = this.ml.MercatorCoordinate.fromLngLat([lon, lat], alt);
        const x = m.x - this.origin[0], y = m.y - this.origin[1], z = (m.z ?? 0) - this.origin[2];
        const cx = M[0] * x + M[4] * y + M[8] * z + M[12];
        const cy = M[1] * x + M[5] * y + M[9] * z + M[13];
        const cw = M[3] * x + M[7] * y + M[11] * z + M[15];
        if (cw <= 1e-9) return null;
        return { x: (cx / cw + 1) / 2, y: (1 - cy / cw) / 2 };
    }
}
