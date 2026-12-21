/**
 * Çalan şarkının ritmini YT Music'in <video> elementinden çıkarır.
 *
 * - video.captureStream() sesin bir kopyasını verir: çalınan sese dokunmaz, ses seviyesinden/sessizden etkilenmez.
 *   Şarkı değişince akışa yeni bir ses kanalı eklenir ve eskisi susar; analiz her zaman en yeni kanala bağlanır.
 * - Her ~10 ms'de spektrumdan "onset" gücü (spectral flux), ses yüksekliği ve bas/tiz dengesi ölçülür.
 * - Tempo, son 10 sn'lik onset zarfının öz-ilintisinden; faz, o tempodaki vuruş ızgarasının zarfla en iyi
 *   örtüştüğü kaymadan bulunur. Zamanlar şarkı saniyesi (video.currentTime) cinsindendir, böylece site
 *   vuruşları kendi şarkı saatinden hesaplayabilir ve ağ gecikmesi vuruşları kaydırmaz.
 * - Şarkı çalarken bütün şarkının vuruş ve enerji haritası birikir; şarkının çoğu dinlendiyse sunucuya
 *   sadece bu özellikler gider (ses hiçbir yere gitmez).
 */
(() => {
    const FRAME_MS = 10;
    const BIN_SEC = 0.01;
    const WINDOW_SEC = 10;
    const MIN_WINDOW_SEC = 5;
    const ESTIMATE_MS = 500;
    const SEND_MS = 2000;
    const MIN_BPM = 60;
    const MAX_BPM = 160;
    const PRIOR_BPM = 120;
    const PRIOR_OCTAVES = 1;
    const SAME_TEMPO = 0.03;
    const TEMPO_SMOOTHING = 0.2;
    const SWITCH_AFTER = 3;
    const MIN_CONFIDENCE = 0.08;
    const FFT_SIZE = 2048;
    const LOW_HZ = 150;
    const HIGH_HZ = 4000;
    const QUIET_DB = -45;
    const LOUD_DB = -8;
    const ENERGY_STEP = 0.1;
    const LIVE_FRAMES = 20;
    const MAP_STEP = 0.5;
    const MAP_MIN_COVERAGE = 0.8;
    const MAP_MIN_BEATS = 16;
    const SEEK_TOLERANCE = 0.25;

    const round = (n, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;
    const clamp01 = (n) => Math.min(1, Math.max(0, n));

    function median(values) {
        const sorted = [...values].sort((a, b) => a - b);
        return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    }

    /** Onset zarfını (şarkı zamanı, güç) eşit aralıklı bir diziye çevirir; boş kalan kutular öncekini alır. */
    function resample(samples, start, end) {
        const n = Math.max(0, Math.floor((end - start) / BIN_SEC));
        const env = new Float32Array(n);
        const filled = new Uint8Array(n);
        for (const s of samples) {
            const i = Math.floor((s.t - start) / BIN_SEC);
            if (i < 0 || i >= n) continue;
            env[i] = Math.max(env[i], s.flux);
            filled[i] = 1;
        }
        for (let i = 1; i < n; i++) if (!filled[i]) env[i] = env[i - 1];
        // yerel ortalamayı çıkar, sadece yükselişleri bırak: davul vuruşları öne çıkar
        const out = new Float32Array(n);
        const half = 10;
        for (let i = 0; i < n; i++) {
            let sum = 0;
            let count = 0;
            for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) {
                sum += env[j];
                count++;
            }
            out[i] = Math.max(0, env[i] - sum / count);
        }
        return out;
    }

    /**
     * Zarftan tempo (BPM) ve güveni. Bir gecikmenin puanı kendisinin, 2 ve 4 katının öz-ilintisidir: pop
     * şarkılarındaki yoğun 8'lik/16'lık nabızda 2/3 ya da 3/2 katlar da tepe verir; gerçek vuruş katlarıyla
     * birlikte güçlü olandır. (YT Music'te denendi: Starboy 93, Shape of You 96, Señorita 117,
     * Let Me Love You 100, Cheap Thrills 90; sadece ilinti kullanınca ilki ve sonuncusu yanlış çıkıyordu.)
     */
    function estimateTempo(env) {
        const lagMin = Math.floor(60 / MAX_BPM / BIN_SEC);
        const lagMax = Math.ceil(60 / MIN_BPM / BIN_SEC);
        if (env.length < lagMax * 4 + 2) return null;
        const cache = new Map();
        const acf = (lag) => {
            if (cache.has(lag)) return cache.get(lag);
            let sum = 0;
            for (let i = 0; i + lag < env.length; i++) sum += env[i] * env[i + lag];
            const value = sum / (env.length - lag);
            cache.set(lag, value);
            return value;
        };
        const peak = (lag) => Math.max(acf(lag - 1), acf(lag), acf(lag + 1));
        const zero = acf(0);
        if (zero <= 0) return null;
        const scores = [];
        for (let lag = lagMin - 1; lag <= lagMax + 1; lag++) scores[lag] = acf(lag);
        let best = -1;
        let bestScore = -Infinity;
        for (let lag = lagMin; lag <= lagMax; lag++) {
            const bpm = 60 / (lag * BIN_SEC);
            const prior = Math.exp(-0.5 * (Math.log2(bpm / PRIOR_BPM) / PRIOR_OCTAVES) ** 2);
            const score = ((peak(lag) + peak(2 * lag) + peak(4 * lag)) / 3) * prior;
            if (score > bestScore) {
                bestScore = score;
                best = lag;
            }
        }
        // komşu kutularla parabol: kesirli gecikme
        const [a, b, c] = [scores[best - 1], scores[best], scores[best + 1]];
        const denom = a - 2 * b + c;
        const shift = denom !== 0 ? clamp01((a - c) / (2 * denom) + 0.5) - 0.5 : 0;
        const lag = best + shift;
        return { bpm: 60 / (lag * BIN_SEC), confidence: b / zero };
    }

    /** Verilen tempoda vuruş ızgarasının zarfla en iyi örtüştüğü kayma: son vuruşun indeksi (kesirli). */
    function estimatePhase(env, bpm) {
        const period = 60 / bpm / BIN_SEC;
        let bestPhase = 0;
        let bestScore = -Infinity;
        for (let phase = 0; phase < period; phase++) {
            let score = 0;
            for (let x = phase; x < env.length; x += period) {
                const i = Math.round(x);
                score += Math.max(env[i - 1] ?? 0, env[i] ?? 0, env[i + 1] ?? 0);
            }
            if (score > bestScore) {
                bestScore = score;
                bestPhase = phase;
            }
        }
        const last = bestPhase + Math.floor((env.length - 1 - bestPhase) / period) * period;
        return last;
    }

    function createRhythm({ send, isAd }) {
        let video = null;
        let ctx = null;
        let analyser = null;
        let stream = null;
        let streamVideo = null;
        let source = null;
        let sourceTrackId = null;
        let unsupported = false;
        let freq = null;
        let wave = null;
        let prev = null;

        let track = null;
        let samples = [];
        let lastSong = 0;
        let lastWall = 0;
        let lastEstimate = 0;
        let lastSend = 0;
        let tempo = null; // { bpm, beat, confidence }
        let candidate = null; // { bpm, count }
        let bucket = { energy: 0, bass: 0, treble: 0, n: 0, start: 0 };
        let live = [];
        let map = null;

        function newMap() {
            return { energy: [], bass: [], counts: [], beats: [], bpms: [], lastBeat: -Infinity };
        }

        function ensureGraph() {
            if (unsupported || !video) return false;
            try {
                if (!ctx) {
                    ctx = new AudioContext();
                    analyser = ctx.createAnalyser();
                    analyser.fftSize = FFT_SIZE;
                    analyser.smoothingTimeConstant = 0;
                    freq = new Float32Array(analyser.frequencyBinCount);
                    wave = new Float32Array(FFT_SIZE);
                    prev = new Float32Array(analyser.frequencyBinCount);
                }
                // Otomatik oynatma kuralı: kullanıcı sayfayla etkileşene kadar bağlam askıda kalabilir.
                if (ctx.state === 'suspended') ctx.resume().catch(() => {});
                if (streamVideo !== video) {
                    stream = video.captureStream();
                    streamVideo = video;
                    sourceTrackId = null;
                }
                const latest = stream.getAudioTracks().filter((t) => t.readyState === 'live').at(-1);
                if (!latest) return false;
                if (latest.id !== sourceTrackId) {
                    source?.disconnect();
                    source = ctx.createMediaStreamSource(new MediaStream([latest]));
                    source.connect(analyser);
                    sourceTrackId = latest.id;
                }
                return ctx.state === 'running';
            } catch (err) {
                unsupported = true;
                console.warn('[ritim] ses okunamadı, ritim gönderilmeyecek:', err);
                return false;
            }
        }

        function clearHistory() {
            samples = [];
            tempo = null;
            candidate = null;
            live = [];
            bucket = { energy: 0, bass: 0, treble: 0, n: 0, start: 0 };
            prev?.fill(0);
        }

        /** Tek analiz karesi: onset gücü + ses yüksekliği + bas/tiz dengesi. */
        function measure(songTime) {
            analyser.getFloatFrequencyData(freq);
            analyser.getFloatTimeDomainData(wave);
            const binHz = ctx.sampleRate / FFT_SIZE;
            const lowEnd = Math.ceil(LOW_HZ / binHz);
            const highStart = Math.floor(HIGH_HZ / binHz);
            let flux = 0;
            let low = 0;
            let high = 0;
            let total = 0;
            for (let i = 1; i < freq.length; i++) {
                const mag = Number.isFinite(freq[i]) ? 10 ** (freq[i] / 20) : 0;
                const compressed = Math.log1p(100 * mag);
                flux += Math.max(0, compressed - prev[i]);
                prev[i] = compressed;
                const power = mag * mag;
                total += power;
                if (i < lowEnd) low += power;
                else if (i >= highStart) high += power;
            }
            let squares = 0;
            for (const x of wave) squares += x * x;
            const db = 10 * Math.log10(squares / wave.length + 1e-12);
            return {
                t: songTime,
                flux,
                energy: clamp01((db - QUIET_DB) / (LOUD_DB - QUIET_DB)),
                bass: total > 0 ? clamp01((low / total) * 2) : 0,
                treble: total > 0 ? clamp01((high / total) * 4) : 0
            };
        }

        function addToMap(frame) {
            if (!map) return;
            const i = Math.floor(frame.t / MAP_STEP);
            const n = map.counts[i] ?? 0;
            map.energy[i] = ((map.energy[i] ?? 0) * n + frame.energy) / (n + 1);
            map.bass[i] = ((map.bass[i] ?? 0) * n + frame.bass) / (n + 1);
            map.counts[i] = n + 1;
        }

        function addLive(frame) {
            if (!bucket.n) bucket.start = frame.t;
            bucket.energy += frame.energy;
            bucket.bass += frame.bass;
            bucket.treble += frame.treble;
            bucket.n += 1;
            if (frame.t - bucket.start < ENERGY_STEP) return;
            live.push({
                t: frame.t,
                energy: bucket.energy / bucket.n,
                bass: bucket.bass / bucket.n,
                treble: bucket.treble / bucket.n
            });
            if (live.length > LIVE_FRAMES) live = live.slice(-LIVE_FRAMES);
            bucket = { energy: 0, bass: 0, treble: 0, n: 0, start: 0 };
        }

        /** Yeni tahmin, eskisine yakınsa yumuşatılır; çok farklıysa art arda birkaç kez gelirse kabul edilir. */
        function acceptTempo(bpm) {
            if (!tempo) return bpm;
            for (const factor of [1, 2, 0.5]) {
                const folded = bpm * factor;
                if (Math.abs(folded / tempo.bpm - 1) < SAME_TEMPO) {
                    candidate = null;
                    return tempo.bpm + (folded - tempo.bpm) * TEMPO_SMOOTHING;
                }
            }
            if (candidate && Math.abs(bpm / candidate.bpm - 1) < SAME_TEMPO) candidate.count += 1;
            else candidate = { bpm, count: 1 };
            return candidate.count >= SWITCH_AFTER ? bpm : tempo.bpm;
        }

        function estimate(now) {
            const end = samples.at(-1)?.t ?? 0;
            const start = Math.max(samples[0]?.t ?? end, end - WINDOW_SEC);
            if (end - start < MIN_WINDOW_SEC) return;
            const env = resample(samples, start, end);
            const found = estimateTempo(env);
            if (!found || found.confidence < MIN_CONFIDENCE) return;
            const bpm = acceptTempo(found.bpm);
            const lastBeat = start + estimatePhase(env, bpm) * BIN_SEC;
            tempo = { bpm, beat: lastBeat, confidence: found.confidence, at: now };
            if (!map) return;
            map.bpms.push(bpm);
            const period = 60 / bpm;
            // ızgarayı geçmişe doğru yürüyüp henüz kaydedilmemiş vuruşları haritaya ekle
            const fresh = [];
            for (let t = lastBeat; t > map.lastBeat + period * 0.5 && t >= start; t -= period) fresh.unshift(t);
            map.beats.push(...fresh);
            if (fresh.length) map.lastBeat = fresh.at(-1);
        }

        function payload() {
            return {
                track: { title: track.title, artist: track.artist },
                position: round(video.currentTime, 3),
                bpm: round(tempo.bpm),
                beat: round(tempo.beat, 3),
                confidence: round(clamp01(tempo.confidence), 3),
                step: ENERGY_STEP,
                end: round(live.at(-1)?.t ?? video.currentTime, 3),
                energy: live.map((f) => round(f.energy, 3)),
                bass: live.map((f) => round(f.bass, 3)),
                treble: live.map((f) => round(f.treble, 3))
            };
        }

        function tick() {
            if (!video || !track || video.paused || video.ended || isAd()) {
                lastWall = 0;
                return;
            }
            if (!ensureGraph()) return;
            const now = performance.now();
            const latency = FFT_SIZE / 2 / ctx.sampleRate + (ctx.baseLatency || 0);
            const songTime = video.currentTime - latency;
            // ileri/geri sarma: şarkı saati duvar saatinden kopmuşsa geçmiş artık geçersiz
            if (lastWall && Math.abs(songTime - lastSong - (now - lastWall) / 1000) > SEEK_TOLERANCE) clearHistory();
            lastSong = songTime;
            lastWall = now;

            const frame = measure(songTime);
            samples.push(frame);
            const cutoff = songTime - WINDOW_SEC - 1;
            if (samples[0].t < cutoff) samples = samples.filter((s) => s.t >= cutoff);
            addLive(frame);
            addToMap(frame);

            if (now - lastEstimate >= ESTIMATE_MS) {
                lastEstimate = now;
                estimate(now);
            }
            if (tempo && live.length && now - lastSend >= SEND_MS) {
                lastSend = now;
                send('rhythm', payload());
            }
        }

        /** Biriken haritayı, şarkının yeterince dinlendiyse gönderir. */
        function flushMap() {
            if (!map || !track?.duration) return;
            const slots = Math.ceil(track.duration / MAP_STEP);
            const filled = map.counts.slice(0, slots).filter(Boolean).length;
            const coverage = filled / slots;
            if (coverage < MAP_MIN_COVERAGE || map.beats.length < MAP_MIN_BEATS) return;
            const fill = (values) => {
                const out = [];
                let last = 0;
                for (let i = 0; i < slots; i++) {
                    if (map.counts[i]) last = values[i];
                    out.push(round(last, 3));
                }
                return out;
            };
            send('trackMap', {
                track: { title: track.title, artist: track.artist, duration: track.duration },
                bpm: round(median(map.bpms)),
                beats: map.beats.filter((t) => t >= 0 && t <= track.duration).map((t) => round(t)),
                step: MAP_STEP,
                energy: fill(map.energy),
                bass: fill(map.bass),
                coverage: round(coverage, 3)
            });
            map = null;
        }

        const timer = setInterval(tick, FRAME_MS);

        return {
            attach(el) {
                video = el;
            },
            /** Yeni şarkı: önceki şarkının haritasını gönder, geçmişi sıfırla. */
            setTrack(next, isNew) {
                if (isNew) {
                    flushMap();
                    clearHistory();
                    map = newMap();
                }
                track = next;
            },
            ended() {
                flushMap();
            },
            stop() {
                clearInterval(timer);
                ctx?.close().catch(() => {});
            }
        };
    }

    globalThis.createRhythm = createRhythm;
})();
