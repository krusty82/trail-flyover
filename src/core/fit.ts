import type { TrackPoint } from './geo.ts';

/** Seconds between the Unix epoch and the FIT epoch (1989-12-31T00:00:00Z). */
const FIT_EPOCH = 631065600;
const DEG = 180 / 2 ** 31;

interface Def { global: number; le: boolean; size: number; fields: Map<number, { at: number; size: number }> }

export const isFit = (b: Uint8Array) => b.length >= 12 && b[8] === 46 && b[9] === 70 && b[10] === 73 && b[11] === 84; // ".FIT"

/** Minimal FIT reader: the positions of the `record` messages. CRCs are not checked. */
export function parseFit(bytes: Uint8Array): TrackPoint[] {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const points: TrackPoint[] = [];
    let start = 0;
    // A file may consist of several chained FIT files.
    while (isFit(bytes.subarray(start))) {
        const header = bytes[start];
        const end = start + header + view.getUint32(start + 4, true);
        const defs: Def[] = [];
        let last = 0; // last full timestamp, for compressed headers
        let i = start + header;
        const stop = Math.min(end, bytes.length); // a truncated file keeps what is there
        while (i < stop) {
            const h = bytes[i++];
            if (!(h & 0x80) && h & 0x40) {
                if (i + 5 > stop) break;
                const le = bytes[i + 1] === 0;
                const def: Def = { global: view.getUint16(i + 2, le), le, size: 0, fields: new Map() };
                let n = bytes[i + 4];
                i += 5;
                for (; n > 0 && i + 3 <= stop; n--, i += 3) {
                    def.fields.set(bytes[i], { at: def.size, size: bytes[i + 1] });
                    def.size += bytes[i + 1];
                }
                if (h & 0x20) { // developer fields: only their length matters
                    let d = bytes[i++];
                    for (; d > 0 && i + 3 <= stop; d--, i += 3) def.size += bytes[i + 1];
                }
                defs[h & 0x0f] = def;
                continue;
            }
            const compressed = (h & 0x80) !== 0;
            const def = defs[compressed ? (h >> 5) & 3 : h & 0x0f];
            if (!def || i + def.size > stop) break;
            const read = (num: number, size: 2 | 4, signed = false): number | null => {
                const f = def.fields.get(num);
                if (!f || f.size !== size) return null;
                const at = i + f.at;
                if (size === 2) { const v = view.getUint16(at, def.le); return v === 0xffff ? null : v; }
                const v = signed ? view.getInt32(at, def.le) : view.getUint32(at, def.le);
                return v === (signed ? 0x7fffffff : 0xffffffff) ? null : v;
            };
            let time = read(253, 4);
            if (time != null) last = time;
            else if (compressed && last) time = last = last + (((h & 0x1f) - (last & 0x1f)) & 0x1f);
            if (def.global === 20) {
                const lat = read(0, 4, true), lon = read(1, 4, true);
                if (lat != null && lon != null) {
                    const alt = read(78, 4) ?? read(2, 2); // enhanced_altitude, else altitude
                    points.push({
                        lat: lat * DEG,
                        lon: lon * DEG,
                        ele: alt != null ? alt / 5 - 500 : null,
                        time: time != null ? (time + FIT_EPOCH) * 1000 : null,
                    });
                }
            }
            i += def.size;
        }
        start = end + 2; // CRC
    }
    return points;
}
