import type { TrackPoint } from './geo.ts';

const B = /^B(\d\d)(\d\d)(\d\d)(\d\d)(\d{5})([NS])(\d{3})(\d{5})([EW])([AV])(-\d{4}|\d{5})(-\d{4}|\d{5})/;

export const isIgc = (text: string) => /^A\w{3}/.test(text) && /^(HFDTE|B\d{6})/m.test(text);

/** IGC flight log: B records, date from the HFDTE header. GNSS altitude, else pressure altitude. */
export function parseIgc(text: string): TrackPoint[] {
    const d = /^HFDTE(?:DATE:)?(\d\d)(\d\d)(\d\d)/m.exec(text);
    let day = d ? Date.UTC((Number(d[3]) < 80 ? 2000 : 1900) + Number(d[3]), Number(d[2]) - 1, Number(d[1])) : null;
    let previous = 0;
    const points: TrackPoint[] = [];
    for (const line of text.split(/\r?\n/)) {
        const m = B.exec(line);
        if (!m) continue;
        const seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        // Flight across midnight UTC (not just a few seconds of jitter).
        if (day != null && previous - seconds > 43200) day += 86400000;
        previous = seconds;
        // Minutes come as MMmmm (thousandths).
        const lat = (Number(m[4]) + Number(m[5]) / 60000) * (m[6] === 'S' ? -1 : 1);
        const lon = (Number(m[7]) + Number(m[8]) / 60000) * (m[9] === 'W' ? -1 : 1);
        const pressure = Number(m[11]), gnss = Number(m[12]);
        // 'V' = no 3D fix: the GNSS altitude is unusable.
        const ele = m[10] === 'A' && gnss !== 0 ? gnss : pressure !== 0 ? pressure : null;
        points.push({ lat, lon, ele, time: day != null ? day + seconds * 1000 : null });
    }
    return points;
}
