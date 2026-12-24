import type { ParsedGpx } from './gpx.ts';
import { parseGpx } from './gpx.ts';
import { isFit, parseFit } from './fit.ts';
import { isIgc, parseIgc } from './igc.ts';

/** GPX, FIT or IGC, recognised by content (not by file name). */
export function parseTrack(data: ArrayBuffer | Uint8Array): ParsedGpx & { flight?: boolean } {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (isFit(bytes)) return { name: null, points: parseFit(bytes), waypoints: [] };
    const text = new TextDecoder().decode(bytes);
    if (isIgc(text)) return { name: null, points: parseIgc(text), waypoints: [], flight: true };
    return parseGpx(text);
}
