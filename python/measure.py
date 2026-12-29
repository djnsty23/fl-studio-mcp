"""Measures sound from files. Nothing here plays anything.
    measure.py note   <job.json>   one entry per probe note: loudness, real pitch, attack, ring, brightness
    measure.py song   <job.json>   checks every written note against the sound, per track, plus levels and bands
    measure.py mix    <job.json>   adds stems with gains into one file, with a true-peak ceiling
    measure.py added  <job.json>   does the project FL plays add up to our tracks
    measure.py lifted <job.json>   is each track in that project at its fader
"""
import json, struct, sys
import numpy as np

EPS = 1e-12
db = lambda x: 20 * np.log10(np.maximum(np.abs(x), EPS))
hz = lambda m: 440.0 * 2 ** ((np.asarray(m) - 69) / 12)
midi = lambda f: 69 + 12 * np.log2(np.asarray(f) / 440.0)
BANDS = [("sub", 20, 60), ("bass", 60, 150), ("low mid", 150, 400), ("mid", 400, 1200), ("high mid", 1200, 4000), ("presence", 4000, 9000), ("air", 9000, 20000)]


def load(path):
    b = open(path, "rb").read()
    if b[:4] != b"RIFF": raise ValueError("not a wav file: " + path)
    o, fmt, data = 12, None, None
    while o + 8 <= len(b):
        cid, n = b[o:o + 4], struct.unpack("<I", b[o + 4:o + 8])[0]
        if cid == b"fmt ": fmt = struct.unpack("<HHIIHH", b[o + 8:o + 24]); sub = struct.unpack("<H", b[o + 32:o + 34])[0] if fmt[0] == 0xFFFE else fmt[0]
        if cid == b"data": data = b[o + 8:o + 8 + n]; break
        o += 8 + n + (n & 1)
    ch, sr, bits = fmt[1], fmt[2], fmt[5]
    if sub not in (1, 3): raise ValueError("packed sound inside a wav, not plain samples: " + path)  # most FL one-shots are Ogg inside
    if sub == 3: x = np.frombuffer(data[:len(data) // 4 * 4], "<f4").astype(np.float64)
    elif bits == 16: x = np.frombuffer(data[:len(data) // 2 * 2], "<i2") / 32768.0
    elif bits == 24:
        r = np.frombuffer(data[:len(data) // 3 * 3], np.uint8).reshape(-1, 3).astype(np.int32); x = ((r[:, 0] << 8 | r[:, 1] << 16 | r[:, 2] << 24) >> 8) / 8388608.0
    else: x = np.frombuffer(data[:len(data) // 4 * 4], "<i4") / 2147483648.0
    x = x[:len(x) // ch * ch].reshape(-1, ch)
    return (np.repeat(x, 2, axis=1) if ch == 1 else x[:, :2]), sr


def save(path, x, sr):
    d = np.clip(x, -1, 1 - 2 ** -23); i = np.round(d * 8388607).astype("<i4"); raw = i.reshape(-1, 1).view(np.uint8).reshape(-1, 4)[:, :3].tobytes()
    ch = x.shape[1]
    open(path, "wb").write(b"RIFF" + struct.pack("<I", 36 + len(raw)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, ch, sr, sr * ch * 3, ch * 3, 24) + b"data" + struct.pack("<I", len(raw)) + raw)


def kweight(x, sr):
    """BS.1770 weighting, applied as a filter curve on the spectrum."""
    n = len(x); m = 1 << int(np.ceil(np.log2(n + sr // 5))); w = 2 * np.pi * np.fft.rfftfreq(m, 1 / sr) / sr; z = np.exp(-1j * w); H = np.ones(len(w), complex)
    G, Q, f0 = 3.999843853973347, 0.7071752369554196, 1681.974450955533; K = np.tan(np.pi * f0 / sr); Vh = 10 ** (G / 20); Vb = Vh ** 0.4996667741545416; a0 = 1 + K / Q + K * K
    H *= ((Vh + Vb * K / Q + K * K) + 2 * (K * K - Vh) * z + (Vh - Vb * K / Q + K * K) * z ** 2) / a0 / (1 + 2 * (K * K - 1) / a0 * z + (1 - K / Q + K * K) / a0 * z ** 2)
    f0, Q = 38.13547087602444, 0.5003270373238773; K = np.tan(np.pi * f0 / sr); a0 = 1 + K / Q + K * K
    H *= (1 - 2 * z + z ** 2) / (1 + 2 * (K * K - 1) / a0 * z + (1 - K / Q + K * K) / a0 * z ** 2)
    return np.fft.irfft(np.fft.rfft(x, m, axis=0) * H[:, None], m, axis=0)[:n]


def lufs(x, sr):
    y = kweight(x, sr) ** 2; b, h = int(.4 * sr), int(.1 * sr)
    if len(y) < b: return float(-0.691 + 10 * np.log10(y.mean(axis=0).sum() + EPS))
    c = np.vstack([np.zeros(2), np.cumsum(y, axis=0)]); i = np.arange(0, len(y) - b + 1, h); p = ((c[i + b] - c[i]) / b).sum(axis=1); l = -0.691 + 10 * np.log10(p + EPS)
    g = p[l > -70]
    if not len(g): return -99.0
    g2 = p[(l > -70) & (l > -0.691 + 10 * np.log10(g.mean()) - 10)]
    return float(-0.691 + 10 * np.log10(g2.mean()))


def true_peak(x):
    p = 0.0
    for o in range(0, len(x), 1 << 18):  # four times oversampled, in blocks
        s = x[max(0, o - 64):o + (1 << 18) + 64]; n = len(s); F = np.fft.rfft(s, axis=0); G = np.zeros((2 * n + 1, s.shape[1]), complex); G[:len(F)] = F; p = max(p, np.abs(np.fft.irfft(G, 4 * n, axis=0) * 4)[256:-256 or None].max(initial=0), np.abs(s).max(initial=0))
    return float(db(p))


def pitch(s, sr, lo=25.0, hi=5000.0):
    """Real pitch in MIDI, octave included, or None. The autocorrelation picks the shortest period that explains the sound."""
    s = s - s.mean()
    if np.sqrt((s ** 2).mean()) < 1e-4: return None
    n = len(s); F = np.abs(np.fft.rfft(s, 2 * n)) ** 2; a = np.fft.irfft(F)[:n] / np.arange(n, 0, -1); a = a / (a[0] + EPS)
    L0, L1 = max(2, int(sr / hi)), min(int(sr / lo), n // 2); v = a[L0:L1]
    z = np.argmax(a < 0.0) if (a < 0).any() else 0  # leave the first hump around zero
    pk = np.where((v[1:-1] >= v[:-2]) & (v[1:-1] > v[2:]))[0] + 1; pk = pk[pk + L0 > z]
    if not len(pk): return None
    top = v[pk].max()
    if top < 0.35: return None  # noise or a bell: no clear period
    i = pk[np.argmax(v[pk] > 0.9 * top)] + L0; y0, y1, y2 = a[i - 1], a[i], a[i + 1]; d = (y0 - y2) / (2 * (y0 - 2 * y1 + y2) + EPS)
    return float(midi(sr / (i + np.clip(d, -.5, .5))))


def wide(s, sr, k):
    """How far one note is spread out, in cents: the distance between equally strong peaks around its first three partials.
    A clean note gives 0, a gentle chorus 10 to 40. Above about 70 it sounds out of tune with itself. None when the note is too low or too short to tell."""
    s = s[:sr] - s[:sr].mean(); n = 4 * sr; S = np.abs(np.fft.rfft(s * np.hanning(len(s)), n)); out = []
    for h in (1, 2, 3):
        f = 440 * 2 ** ((k - 69) / 12) * h; res = 1200 * np.log2(1 + 2 * sr / len(s) / f)
        if res > 40 or f > sr / 3: continue
        a, b = (int(f * 2 ** (d / 12) * n / sr) for d in (-1.3, 1.3)); w = S[a:b]; top = w.max(initial=0)
        if top < .1 * S.max(): continue
        p = np.where((w[1:-1] >= w[:-2]) & (w[1:-1] > w[2:]) & (w[1:-1] > top * .5))[0] + 1 + a; out.append(0.0 if len(p) < 2 else float(1200 * np.log2(p[-1] / p[0])))
    return round(float(np.median(out))) if out else None


def env(x, sr, step=.005):
    h = int(sr * step); m = (x ** 2).sum(axis=1) if x.ndim > 1 else x ** 2; n = len(m) // h; return np.sqrt(m[:n * h].reshape(n, h).mean(axis=1) + EPS)


def note(job):
    x, sr = load(job["wav"]); out = []
    for q in job["notes"]:
        a, l, gap = q["at"], q["len"], q["gap"]; s = x[int(a * sr):int((a + gap) * sr)]; e = env(s, sr); r = {"k": q["k"], "v": q["v"]}
        pk = e.max(initial=0); r["db"] = round(float(db(pk)), 1)
        if pk < 10 ** (-60 / 20): r["silent"] = True; out.append(r); continue
        body = s[int(.06 * sr):int(min(l, .06 + 1.0) * sr)].mean(axis=1)
        if np.abs(body).max(initial=0) < 0.2 * np.abs(s).max(): body = s[:, np.argmax((s ** 2).sum(axis=0))][int(.06 * sr):int(l * sr)]
        f = pitch(body, sr) if len(body) > .1 * sr else None; r["pitch"] = None if f is None else round(f, 2); r["wide"] = None if f is None else wide(body, sr, round(f)); r["lufs"] = round(lufs(s[:int(max(l, .45) * sr)], sr), 1)
        r["attack_ms"] = int(np.argmax(e > .5 * pk) * 5); late = e[int(l / .005) + 80:int(l / .005) + 100]; r["ring_db"] = round(float(db(late.mean() / pk)), 0) if len(late) else None
        held = e[int(max(.02, l - .1) / .005):int(l / .005)]; r["held_db"] = round(float(db(held.mean() / pk)), 1) if len(held) else None
        P = np.abs(np.fft.rfft(s.mean(axis=1))) ** 2; fr = np.fft.rfftfreq(len(s), 1 / sr); r["bright_hz"] = int((P * fr).sum() / (P.sum() + EPS)); out.append(r)
    return out


def bands(x, sr):
    P = (np.abs(np.fft.rfft(x, axis=0)) ** 2).sum(axis=1); f = np.fft.rfftfreq(len(x), 1 / sr); t = P[f >= 20].sum() + EPS; return {n: round(float(10 * np.log10(P[(f >= a) & (f < b)].sum() / t + EPS)), 1) for n, a, b in BANDS}


def hit(x, sr, a):
    """A drum hit: the sound must jump up at the written time. A tick can be over in 30 ms, and the last hit may still ring."""
    e = lambda p, q: env(x[max(0, int((a + p) * sr)):max(0, int((a + q) * sr))], sr, .003); top = e(-.004, .06).max(initial=0); pre = e(-.03, -.006)
    return "silent" if top < 10 ** (-60 / 20) or (len(pre) and top < 1.15 * np.median(pre)) else None


def echo(s, sr, want, got, before):
    """True when a reading that is too low by a whole ratio (an octave, a twelfth, two octaves) comes from an earlier note that still rings: the lower note's own partials are not there."""
    m = int(round(hz(want - got) / hz(0)))
    if not 2 <= m <= 6 or abs(midi(hz(want) / m) - got) > .5: return False
    N = 1 << 17; P = db(np.abs(np.fft.rfft(s * np.hanning(len(s)), N)) + EPS); f = np.fft.rfftfreq(N, 1 / sr); top = P.max(); lv = lambda q: P[(f > q * .985) & (f < q * 1.015)].max(initial=-200) - top
    ring = [hz(k) * h for k in before for h in range(1, 7)]
    own = [q for h in range(1, 9) if h % m for q in [hz(want) / m * h] if all(abs(q - r) > q * .03 for r in ring)]
    return len(own) > 1 and lv(hz(want)) > -12 and max(lv(q) for q in own) < -26


def heard(x, sr, n, others):
    """Checks one written note. Returns ok, and what is wrong when it is not."""
    if n["k"] is None: return hit(x, sr, n["at"])
    a, l, late = n["at"], n["len"], n.get("settle", 0); s = x[int((a + .03 + late) * sr):int((a + min(max(l, .12 + late), .6 + late)) * sr)].mean(axis=1)  # settle: an 808 starts like a drum and falls to its note
    if len(s) < .05 * sr or np.sqrt((s ** 2).mean()) < 10 ** (-65 / 20): return "silent"
    want = n["k"]; same = [o for o in others if o is not n and o["at"] < a + .35 and o["at"] + o["len"] > a + .05]
    if not same:
        f = pitch(s, sr)
        if f is not None and abs(f - want) < .5: return None
        if f is not None and not echo(s, sr, want, f, [o["k"] for o in others if o["k"] is not None and a - 2 < o["at"] < a]): return "sounds %+.1f semitones off" % (f - want)
        if f is not None: return None
    # a chord, or no clear period: look for the note's own partials, as real peaks at the right pitch
    ring = [o for o in others if o is not n and a - 1.5 < o["at"] < a + .35 and o["k"] is not None]
    sp = Spectrum(s, sr); y = x[max(0, int((a - .22) * sr)):max(1, int((a - .01) * sr))].mean(axis=1); before = Spectrum(y, sr) if len(y) > .1 * sr else None
    under = [hz(o["k"]) * h for o in same if o["k"] is not None for h in range(1, 13)]; rung = [hz(o["k"]) * h for o in ring for h in range(1, 13)]; f1 = hz(want)
    new = lambda q: sp.clear(q, rung) or before is None or sp.level(q) - before.level(q) > 6  # started now, not left over from an earlier note
    free = [h for h in range(1, 9) if f1 * h < sr / 2.2 and sp.clear(f1 * h, under)]
    if not free: return "hidden"  # every partial lies under another note, so nobody can tell from the sound
    lv = {h: sp.peak(f1 * h) for h in free}; best = max(lv.values()); low = [h for h in (1, 3) if h in lv and (h > 1 or f1 > 3 * sp.w or lv[1] > -45)]
    if best < -45: return "not found in the sound" if free[0] < 4 else "hidden"
    if not low: return "hidden"  # with only its even or its high partials free it could also be an octave up
    if max(lv[h] for h in low) < max(-45, best - 26): return "not found in the sound"
    if lv.get(1, 0) < -45 and lv.get(2, 0) < -45: return "not found in the sound"  # a third partial alone belongs to some other note
    for m in (2, 4):  # a lower note would show partials between this note's own
        if f1 / m < 2.5 * sp.w: continue
        low = [sp.peak(f1 * j / m) for j in range(1, 3 * m) if j % m and sp.clear(f1 * j / m, under) and new(f1 * j / m)]
        if len(low) >= m and sorted(low)[-m] > best - 24: return "sounds %+.1f semitones off" % (midi(f1 / m) - want)
    return None


class Spectrum:
    def __init__(self, s, sr):
        N = 1 << int(np.ceil(np.log2(max(4 * len(s), sr)))); P = np.abs(np.fft.rfft(s * np.hanning(len(s)), N)); self.db = db(P / (P.max() + EPS) + EPS); self.top = float(db(P.max() / len(s) + EPS)); self.step = sr / N; self.w = 2 * sr / len(s)
    def clear(self, q, others): return all(abs(q - o) > max(self.w, q * .02) for o in others)
    def level(self, q): t = max(q * .012, self.w * .5); return float(self.db[max(0, int((q - t) / self.step)):int((q + t) / self.step) + 2].max(initial=-200)) + self.top
    def peak(self, q):
        """Level of the peak at this frequency, or -200 when the sound has no peak of its own there."""
        t = max(q * .017, 1.5 * self.step); i, j = int((q - t) / self.step), int((q + t) / self.step) + 1; i = max(i, 1); c = self.db[i:j + 1]
        if not len(c): return -200.0
        k = i + int(np.argmax(c)); r = max(2, int(self.w * .5 / self.step)); near = self.db[max(0, k - r):k + r + 1]
        if self.db[k] < near.max() - 1e-9: return -200.0  # only the slope of a neighbour
        f = int(self.w * 1.5 / self.step); g = int(self.w * 5 / self.step); side = np.concatenate([self.db[max(0, k - g):max(0, k - f)], self.db[k + f:k + g]])
        return float(self.db[k]) if not len(side) or self.db[k] > np.median(side) + 8 else -200.0


def onset(x, sr, a):
    """When the sound is halfway up, in ms from the written time."""
    i0 = int((a - .08) * sr)
    if i0 < 0: return None
    y = (x[i0:int((a + .13) * sr)] ** 2).sum(axis=1); w, h = int(.01 * sr), int(.002 * sr); c = np.concatenate([[0], np.cumsum(y)]); i = np.arange(0, len(y) - w, h)
    if len(i) < 60: return None
    e = np.sqrt((c[i + w] - c[i]) / w); pre = np.median(e[:28]); top = e.max()
    return None if top < 1.4 * pre + 1e-5 else ((i[np.argmax(e > pre + .5 * (top - pre))] + w / 2) / sr - .08) * 1000


def song(job):
    out = {"tracks": {}}; X = {}
    for t in job["tracks"]:
        x, sr = load(t["wav"]); g = 10 ** (t.get("gain", 0) / 20); ns = t["notes"]; bad = []; ok = hid = 0
        for n in ns:
            w = heard(x, sr, n, ns)
            if w is None: ok += 1
            elif w == "hidden": hid += 1
            elif len(bad) < 400: bad.append({"bar": n.get("bar"), "beat": n.get("beat"), "note": n.get("name"), "wrong": w})
        on = [o for o in (onset(x, sr, n["at"]) for n in ns[:200]) if o is not None]; x = x * g; X[t["name"]] = x
        out["tracks"][t["name"]] = {"notes": len(ns), "right": ok, "cannot_tell": hid, "wrong": bad, "late_ms": None if not on else int(np.median(on)), "lufs": round(lufs(x, sr), 1), "peak_db": round(float(db(np.abs(x).max())), 1), "bands": bands(x, sr)}
    if job.get("mix"):
        x, sr = load(job["mix"]); out["mix"] = whole(x, sr, job)
    return out


def whole(x, sr, job):
    r = {"seconds": round(len(x) / sr, 1), "lufs": round(lufs(x, sr), 1), "true_peak_db": round(true_peak(x), 1), "bands": bands(x, sr)}
    m, s = x.mean(axis=1), (x[:, 0] - x[:, 1]) / 2; r["width"] = round(float(np.sqrt((s ** 2).mean() / ((m ** 2).mean() + EPS))), 2); r["mono_loss_db"] = round(float(10 * np.log10((2 * m ** 2).mean() / ((x ** 2).sum(axis=1).mean() + EPS) + EPS)), 1)
    if job.get("bar_s"):
        b = job["bar_s"]; r["loudness_per_bar"] = [round(float(10 * np.log10((x[int(i * b * sr):int((i + 1) * b * sr)] ** 2).sum(axis=1).mean() + EPS)), 0) for i in range(job["bars"])]
    return r


def mix(job):
    y, sr = None, None
    for t in job["stems"]:
        x, sr = load(t["wav"]); x = x * 10 ** (t["gain"] / 20)
        if y is None: y = x.copy()
        else:
            if len(x) > len(y): y = np.vstack([y, np.zeros((len(x) - len(y), 2))])
            y[:len(x)] += x
    r = {"raw_lufs": round(lufs(y, sr), 1), "raw_peak_db": round(true_peak(y), 1)}
    if job.get("against"):  # the same mix rendered by FL in one go must be the same sound
        z, _ = load(job["against"]); n = min(len(y), len(z)); d = y[:n] - z[:n]; r["differs_from_fl_db"] = round(float(10 * np.log10((d ** 2).mean() / ((z[:n] ** 2).mean() + EPS) + EPS)), 1)
    if job.get("target") is not None:
        g = job["target"] - lufs(y, sr); y = limit(y * 10 ** (g / 20), sr, job.get("ceiling", -1.2)); r["gain_db"] = round(float(g), 1)
    if job.get("out"): save(job["out"], y, sr); r.update(whole(y, sr, job))
    return r


def added(job):
    """FL played the whole project (against). Does it add up to our tracks? A sound that starts anywhere in its wave
    never gives the same samples twice, so the loudness of every bar must agree as well as the total difference."""
    z, sr = load(job["against"]); X = [load(t["wav"])[0] * 10 ** (t["gain"] / 20) for t in job["tracks"]]
    n = max(len(z), *map(len, X)); pad = lambda x: np.vstack([x, np.zeros((n - len(x), 2))]); z = pad(z); s = sum(map(pad, X)); db = lambda x: float(10 * np.log10((x ** 2).mean() + EPS))
    b = int(round(job["bar_s"] * sr)); a = [(db(z[k * b:(k + 1) * b]), db(s[k * b:(k + 1) * b])) for k in range(job["bars"])]; top = max(y for _, y in a)
    return {"differs_db": round(db(z - s) - db(z), 1), "wrong": [f"bar {k + 1} is {x - y:+.1f} dB off" for k, (x, y) in enumerate(a) if y > top - 40 and abs(x - y) > 1.5]}


def lifted(job):
    """FL played the whole project once per track, all others silent. How far is each track from its own stem at its fader?"""
    r = {}
    for t in job["tracks"]:
        p = [float((load(t[k])[0] ** 2).sum()) for k in ("wav", "stem")]; r[t["name"]] = round(float(10 * np.log10((p[0] + EPS) / (p[1] + EPS))) - t["gain"], 1)
    return r


def limit(x, sr, ceil):
    """Look-ahead limiter: gain falls 4 ms before a peak and comes back over about 120 ms."""
    c = 10 ** (ceil / 20); p = np.abs(x).max(axis=1)
    for k in (1, 2, 3): p = np.maximum(p, np.abs(np.roll(x, -1, axis=0) * k / 4 + x * (1 - k / 4)).max(axis=1))
    h = max(1, int(sr * .001)); n = -(-len(p) // h); q = np.zeros(n); q[:] = np.pad(p, (0, n * h - len(p))).reshape(n, h).max(axis=1); need = np.minimum(1, c * .97 / (q + EPS)); W = 5
    m = np.array([need[max(0, i - 1):i + W].min() for i in range(n)]); g = np.empty(n); cur = 1.0; r = np.exp(-1 / 120)
    for i in range(n): cur = min(m[i], 1 - (1 - cur) * r); g[i] = cur
    g = np.convolve(np.pad(g, (2, 2), "edge"), np.ones(5) / 5, "valid"); g = np.minimum(g, need)
    return x * np.interp(np.arange(len(x)) / h, np.arange(n) + .5, g)[:, None]


if __name__ == "__main__":
    job = json.load(open(sys.argv[2], encoding="utf-8")); r = {"note": note, "song": song, "mix": mix, "added": added, "lifted": lifted}[sys.argv[1]](job); sys.stdout.write(json.dumps(r))
