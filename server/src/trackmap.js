import { sql } from './db.js';

/*
 * Şarkı haritaları: { bpm, beats: [sn], step, energy: [0..1], bass: [0..1], coverage }.
 * Eklenti şarkının çoğu dinlendiğinde gönderir. Yeni harita eskisinden belirgin şekilde daha az kapsamlıysa
 * (ör. şarkının ortasından başlanmış) eskisi korunur. Okumalar kısa süre bellekte tutulur.
 */

const DURATION_TOLERANCE_SEC = 6;
const COVERAGE_SLACK = 0.05;
const TTL = { hit: 10 * 60_000, miss: 30_000 };
const CACHE_MAX = 200;

const cache = new Map(); // trackKey -> { value, expires }
const keyOf = (t) => `${t.artist}\u0000${t.title}`;

export async function saveTrackMap({ track, coverage, ...map }) {
    const data = { ...map, coverage, duration: track.duration };
    await sql`
        INSERT INTO track_maps (artist, title, duration_sec, coverage, data, updated_at)
        VALUES (${track.artist}, ${track.title}, ${Math.round(track.duration)}, ${coverage}, ${sql.json(data)}, now())
        ON CONFLICT (artist, title) DO UPDATE
        SET duration_sec = EXCLUDED.duration_sec, coverage = EXCLUDED.coverage, data = EXCLUDED.data, updated_at = now()
        WHERE EXCLUDED.coverage >= track_maps.coverage - ${COVERAGE_SLACK}
    `;
    cache.delete(keyOf(track));
}

/** Çalan şarkının haritası ya da null. Süresi tutmayan (başka bir sürüm) harita verilmez. */
export async function getTrackMap(track) {
    const key = keyOf(track);
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;

    const [row] = await sql`SELECT duration_sec, data FROM track_maps WHERE artist = ${track.artist} AND title = ${track.title}`;
    const sameVersion = row && (!track.duration || !row.duration_sec || Math.abs(row.duration_sec - track.duration) <= DURATION_TOLERANCE_SEC);
    const value = sameVersion ? row.data : null;
    cache.set(key, { value, expires: Date.now() + (value ? TTL.hit : TTL.miss) });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return value;
}
