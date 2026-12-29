#!/usr/bin/env python3
"""Studio Audio Visualizer & Objective Trap/Mix Judge.
Produces a 5-panel dark-mode diagnostic PNG dashboard + strict Pass/Fail JSON verdict.
Uses only numpy, scipy, PIL, and music-maker/lib/measure.py (zero extra packages).

Usage:
  py -3 analyze-audio.py <audio.wav|mp3> <out.png> [--bpm 142] [--bars 48] [--target -10] [--genre trap] [--json out.json]
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import numpy as np
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent))
import measure as M

HIDE = 0x08000000

# Target 7-band energy envelopes (dB relative to total power, measured against pro hard-trap & streaming mixes)
GENRE_TARGETS = {
    "trap": {
        "lufs": (-11.5, -7.5),
        "peak_max": -0.8,
        "crest_min": 6.5,
        "sub_mono_max_db": -14.0,  # side - mid below 120 Hz
        "bands": {
            "sub": (-14.0, -3.0),
            "bass": (-12.0, -2.5),
            "low mid": (-18.0, -7.0),
            "mid": (-20.0, -7.5),
            "high mid": (-22.0, -8.0),
            "presence": (-26.0, -10.0),
            "air": (-36.0, -14.0),
        },
    },
    "rnb": {
        "lufs": (-13.2, -10.0),
        "peak_max": -0.85,
        "crest_min": 8.0,
        "sub_mono_max_db": -14.0,
        "sub_highmid_max_gap": 12.5,
        "bands": {
            "sub": (-14.0, -3.0),
            "bass": (-12.0, -3.0),
            "low mid": (-16.0, -6.5),
            "mid": (-18.0, -7.0),
            "high mid": (-17.5, -8.5),
            "presence": (-22.0, -10.5),
            "air": (-32.0, -14.0),
        },
    },
    "pop": {
        "lufs": (-11.5, -8.0),
        "peak_max": -0.85,
        "crest_min": 7.0,
        "sub_mono_max_db": -14.0,
        "sub_highmid_max_gap": 11.5,
        "bands": {
            "sub": (-16.0, -4.5),
            "bass": (-12.0, -3.5),
            "low mid": (-16.0, -6.5),
            "mid": (-16.0, -6.5),
            "high mid": (-16.0, -7.0),
            "presence": (-20.0, -9.0),
            "air": (-30.0, -13.0),
        },
    },
    "house": {
        "lufs": (-10.0, -7.0),
        "peak_max": -0.85,
        "crest_min": 6.0,
        "sub_mono_max_db": -14.0,
        "sub_highmid_max_gap": 12.0,
        "bands": {
            "sub": (-13.0, -3.0),
            "bass": (-11.0, -2.5),
            "low mid": (-17.0, -7.0),
            "mid": (-18.0, -7.5),
            "high mid": (-18.0, -8.0),
            "presence": (-22.0, -10.0),
            "air": (-32.0, -13.5),
        },
    },
    "streaming": {
        "lufs": (-15.5, -12.0),
        "peak_max": -1.0,
        "crest_min": 8.0,
        "sub_mono_max_db": -14.0,
        "bands": {
            "sub": (-20.0, -5.0),
            "bass": (-14.0, -3.5),
            "low mid": (-16.0, -6.0),
            "mid": (-16.0, -6.0),
            "high mid": (-20.0, -7.0),
            "presence": (-25.0, -10.0),
            "air": (-36.0, -14.0),
        },
    },
}


def load_any(path):
    if path.lower().endswith(".wav"):
        return M.load(path)
    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
    tmp.close()
    try:
        r = subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", path, "-ac", "2", "-ar", "44100", "-c:a", "pcm_s24le", tmp.name],
            capture_output=True, text=True, creationflags=HIDE,
        )
        if r.returncode != 0:
            raise RuntimeError("ffmpeg decode failed: " + r.stderr[:200])
        return M.load(tmp.name)
    finally:
        if os.path.exists(tmp.name):
            os.unlink(tmp.name)


def fft_bandpass(x, sr, lo=None, hi=None):
    n = len(x)
    m = 1 << int(np.ceil(np.log2(max(n, 2048))))
    X = np.fft.rfft(x, m, axis=0)
    f = np.fft.rfftfreq(m, 1.0 / sr)
    H = np.ones(len(f), dtype=np.float64)
    if lo is not None:
        H *= 1.0 / np.sqrt(1.0 + (lo / np.maximum(f, 1e-3)) ** 8)
    if hi is not None:
        H *= 1.0 / np.sqrt(1.0 + (f / hi) ** 8)
    return np.fft.irfft(X * H[:, None], m, axis=0)[:n]


def inferno_rgb(q):
    """Map [0..1] array to studio magma/inferno RGB uint8."""
    q = np.clip(q, 0.0, 1.0)
    r = np.clip(255.0 * (1.75 * q ** 0.85 - 0.35 * q ** 3 + 0.15 * np.maximum(0, q - 0.7) * 3.3), 0, 255)
    g = np.clip(255.0 * (1.25 * np.maximum(0, q - 0.25) ** 1.35 + 0.3 * q ** 4), 0, 255)
    b = np.clip(255.0 * (0.85 * np.maximum(0.0, np.sin(np.pi * np.clip(q * 1.15, 0, 1))) ** 1.2 + 0.9 * np.maximum(0.0, q - 0.78) * 4.5), 0, 255)
    return np.stack([r, g, b], axis=-1).astype(np.uint8)


def analyze(x, sr, bpm=142.0, bars=None, genre="trap"):
    dur = len(x) / sr
    bar_s = 4.0 * 60.0 / bpm
    n_bars = bars if bars else max(1, int(round(dur / bar_s)))
    lufs_val = M.lufs(x, sr)
    tp_val = M.true_peak(x)
    rms_all = float(M.db(np.sqrt((x ** 2).mean()) + 1e-12))
    pk_all = float(M.db(np.abs(x).max() + 1e-12))
    crest = pk_all - rms_all
    clips = int((np.abs(x) >= 0.995).sum())

    mono = x.mean(axis=1)
    side = (x[:, 0] - x[:, 1]) / 2.0
    width = float(np.sqrt((side ** 2).mean() / ((mono ** 2).mean() + 1e-12)))
    mono_loss = float(10 * np.log10((2 * mono ** 2).mean() / ((x ** 2).sum(axis=1).mean() + 1e-12) + 1e-12))

    # Sub-120 Hz mono discipline
    low_m = fft_bandpass(mono[:, None], sr, lo=20, hi=120)[:, 0]
    low_s = fft_bandpass(side[:, None], sr, lo=20, hi=120)[:, 0]
    low_side_db = float(M.db(np.sqrt((low_s ** 2).mean()) + 1e-12) - M.db(np.sqrt((low_m ** 2).mean()) + 1e-12))

    # Phone speaker check (180 Hz - 4 kHz energy vs total)
    phone = fft_bandpass(mono[:, None], sr, lo=180, hi=4000)[:, 0]
    phone_db = float(M.db(np.sqrt((phone ** 2).mean()) + 1e-12) - M.db(np.sqrt((mono ** 2).mean()) + 1e-12))

    # Surrey Tonmeister phase correlation (-1..+1)
    l_ch, r_ch = x[:, 0], x[:, 1]
    phase_corr = float(np.sum(l_ch * r_ch) / (np.sqrt(np.sum(l_ch ** 2) * np.sum(r_ch ** 2)) + 1e-12))

    # Georgia Tech LRA (3s sliding short-term loudness p95 - p10 over active windows > -45 dBFS)
    win3 = int(3.0 * sr)
    hop1 = int(1.0 * sr)
    st_db = []
    for pos in range(0, max(1, len(mono) - win3 + 1), hop1):
        seg3 = mono[pos:pos + win3]
        if len(seg3) > 1000:
            vdb = float(M.db(np.sqrt((seg3 ** 2).mean()) + 1e-12))
            if vdb > -45.0:
                st_db.append(vdb)
    lra_lu = float(np.percentile(st_db, 95) - np.percentile(st_db, 10)) if len(st_db) >= 4 else 0.0

    # NYU MARL / Georgia Tech Spectral Centroid & 85% Spectral Roll-Off (power-averaged frames)
    nfft_m = 4096
    f_m = np.fft.rfftfreq(nfft_m, 1.0 / sr)
    step_m = max(nfft_m, len(mono) // 200)
    win_m = np.hanning(nfft_m)
    pow_acc = np.zeros(len(f_m), dtype=np.float64)
    for pos in range(0, max(1, len(mono) - nfft_m + 1), step_m):
        seg_m = mono[pos:pos + nfft_m]
        if len(seg_m) == nfft_m:
            pow_acc += np.abs(np.fft.rfft(seg_m * win_m)) ** 2
    pow_sum = float(np.sum(pow_acc)) + 1e-12
    spec_centroid = float(np.sum(f_m * pow_acc) / pow_sum)
    cum = np.cumsum(pow_acc) / pow_sum
    roll85_idx = int(np.searchsorted(cum, 0.85))
    spec_rolloff85 = float(f_m[min(roll85_idx, len(f_m) - 1)])

    # Natural Acoustic-Decay Outro Tail Check (final 0.5s RMS)
    tail_n = min(len(x), int(0.5 * sr))
    outro_tail_db = float(M.db(np.sqrt((x[-tail_n:] ** 2).mean()) + 1e-12))

    # 7-band balance
    band_map = M.bands(x, sr)
    sub_highmid_gap = round(band_map["sub"] - band_map["high mid"], 2)

    # Per-bar loudness & crest timeline
    bar_rms = []
    bar_crest = []
    for b in range(n_bars):
        a = int(b * bar_s * sr)
        z = min(len(x), int((b + 1) * bar_s * sr))
        if z <= a + 64:
            bar_rms.append(-90.0)
            bar_crest.append(0.0)
            continue
        seg = x[a:z]
        r = float(M.db(np.sqrt((seg ** 2).mean()) + 1e-12))
        p = float(M.db(np.abs(seg).max() + 1e-12))
        bar_rms.append(round(r, 1))
        bar_crest.append(round(p - r, 1))

    active_bars = [r for r in bar_rms if r > -50]
    dead_bars = [i + 1 for i, r in enumerate(bar_rms) if r <= -55]
    dyn_range = round(max(active_bars) - min(active_bars), 1) if len(active_bars) >= 2 else 0.0

    # Verdict checks
    cfg = GENRE_TARGETS.get(genre, GENRE_TARGETS["trap"])
    issues = []
    warnings = []
    if len(active_bars) == 0 or lufs_val < -50:
        issues.append(f"SILENT or near-silent audio ({lufs_val:.1f} LUFS)")
    else:
        lo_l, hi_l = cfg["lufs"]
        if lufs_val < lo_l:
            warnings.append(f"Quiet for {genre}: {lufs_val:.1f} LUFS (target {lo_l}..{hi_l})")
        elif lufs_val > hi_l:
            issues.append(f"Over-crushed for {genre}: {lufs_val:.1f} LUFS (target {lo_l}..{hi_l})")
        if tp_val > cfg["peak_max"]:
            issues.append(f"True peak hot/clipping: {tp_val:.2f} dBTP (limit {cfg['peak_max']} dBTP)")
        if clips > 20:
            warnings.append(f"Hard clipped samples: {clips} (>= -0.04 dBFS)")
        if crest < cfg["crest_min"]:
            issues.append(f"Flattened punch: crest {crest:.1f} dB (< {cfg['crest_min']} dB)")
        if low_side_db > cfg["sub_mono_max_db"]:
            issues.append(f"Wide/phasey sub (<120Hz): side/mid {low_side_db:.1f} dB (want <= {cfg['sub_mono_max_db']} dB)")
        if mono_loss < -2.5:
            issues.append(f"Severe mono phase cancellation: {mono_loss:.1f} dB loss in mono")
        if phase_corr < 0.0:
            issues.append(f"Negative phase correlation: {phase_corr:+.2f} (severe phase cancellation)")
        elif phase_corr < 0.25:
            warnings.append(f"Low phase correlation: {phase_corr:+.2f} (check stereo width)")
        if lra_lu > 0 and lra_lu < 2.8:
            warnings.append(f"Flat loudness range (LRA): {lra_lu:.1f} LU (target >= 3.0 LU)")
        max_gap = cfg.get("sub_highmid_max_gap", 12.5)
        if sub_highmid_gap > max_gap:
            warnings.append(f"Muffled vocal/high-mid tilt: sub-highmid gap {sub_highmid_gap:.1f} dB (> {max_gap} dB)")
        if outro_tail_db > -36.0:
            warnings.append(f"Abrupt outro cutoff: final 0.5s RMS {outro_tail_db:.1f} dBFS (want <= -36 dBFS natural decay)")
        for bname, (blo, bhi) in cfg["bands"].items():
            v = band_map[bname]
            if v < blo:
                warnings.append(f"Weak {bname}: {v:.1f} dB (target {blo}..{bhi})")
            elif v > bhi:
                warnings.append(f"Hot/excess {bname}: {v:.1f} dB (target {blo}..{bhi})")

    verdict = "FAIL" if issues else ("WARN" if warnings else "PASS")
    return {
        "verdict": verdict,
        "genre": genre,
        "duration_s": round(dur, 2),
        "sample_rate": sr,
        "bpm": bpm,
        "bars": n_bars,
        "lufs": round(lufs_val, 2),
        "true_peak_dbtp": round(tp_val, 2),
        "rms_db": round(rms_all, 2),
        "peak_dbfs": round(pk_all, 2),
        "crest_db": round(crest, 2),
        "clipped_samples": clips,
        "width": round(width, 3),
        "phase_corr": round(phase_corr, 3),
        "mono_loss_db": round(mono_loss, 2),
        "sub_120hz_side_db": round(low_side_db, 2),
        "phone_mid_db": round(phone_db, 2),
        "lra_lu": round(lra_lu, 2),
        "spectral_centroid_hz": round(spec_centroid, 1),
        "spectral_rolloff85_hz": round(spec_rolloff85, 1),
        "sub_highmid_gap_db": sub_highmid_gap,
        "outro_tail_db": round(outro_tail_db, 1),
        "section_dynamic_range_db": dyn_range,
        "dead_bars": dead_bars,
        "bands": band_map,
        "bar_rms": bar_rms,
        "bar_crest": bar_crest,
        "issues": issues,
        "warnings": warnings,
    }


def draw_dashboard(x, sr, stats, out_png, title="Audio Analysis"):
    W, H = 1600, 1080
    BG = (13, 16, 23)
    CARD = (20, 25, 36)
    BORDER = (40, 49, 68)
    TXT = (232, 238, 248)
    MUTED = (140, 154, 178)
    CYAN = (56, 211, 245)
    PURPLE = (176, 118, 255)
    AMBER = (250, 190, 68)
    GREEN = (62, 218, 132)
    RED = (248, 92, 104)

    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    try:
        font_lg = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", 20)
        font_md = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", 14)
        font_sm = ImageFont.truetype("C:/Windows/Fonts/consola.ttf", 12)
    except Exception:
        font_lg = font_md = font_sm = ImageFont.load_default()

    # Header bar
    vcol = GREEN if stats["verdict"] == "PASS" else (AMBER if stats["verdict"] == "WARN" else RED)
    d.rectangle([0, 0, W, 52], fill=(18, 22, 32))
    d.line([0, 52, W, 52], fill=BORDER, width=1)
    d.text((20, 14), f"{title}   |   {stats['duration_s']}s @ {stats['sample_rate']}Hz   |   {stats['bpm']} BPM ({stats['bars']} bars)", fill=TXT, font=font_lg)
    badge = f" {stats['verdict']} "
    d.rounded_rectangle([W - 150, 10, W - 20, 42], radius=6, fill=vcol)
    d.text((W - 118, 14), badge, fill=(10, 14, 20), font=font_lg)

    def card(x0, y0, x1, y1, label):
        d.rounded_rectangle([x0, y0, x1, y1], radius=8, fill=CARD, outline=BORDER, width=1)
        d.text((x0 + 12, y0 + 8), label, fill=MUTED, font=font_md)
        return (x0 + 54, y0 + 32, x1 - 16, y1 - 24)

    # Panel 1: Stereo Waveform + Bar Grid
    wx0, wy0, wx1, wy1 = card(16, 66, W - 16, 250, "1. STEREO WAVEFORM (L=Cyan, R=Purple) + BAR GRID + CLIP TICKS")
    ww, wh = wx1 - wx0, wy1 - wy0
    mid_y = (wy0 + wy1) // 2
    d.line([wx0, mid_y, wx1, mid_y], fill=(42, 50, 68), width=1)
    n = len(x)
    step = max(1, n // ww)
    for px in range(ww):
        a = px * step
        z = min(n, a + step)
        if z <= a:
            break
        seg = x[a:z]
        l_hi, l_lo = seg[:, 0].max(), seg[:, 0].min()
        r_hi, r_lo = seg[:, 1].max(), seg[:, 1].min()
        d.line([wx0 + px, int(mid_y - r_hi * (wh * 0.48)), wx0 + px, int(mid_y - r_lo * (wh * 0.48))], fill=(120, 82, 185))
        d.line([wx0 + px, int(mid_y - l_hi * (wh * 0.48)), wx0 + px, int(mid_y - l_lo * (wh * 0.48))], fill=CYAN)
        if max(abs(l_hi), abs(l_lo), abs(r_hi), abs(r_lo)) >= 0.995:
            d.line([wx0 + px, wy0, wx0 + px, wy0 + 8], fill=RED)
    bar_s = 4.0 * 60.0 / stats["bpm"]
    dur = max(0.01, n / sr)
    for b in range(0, stats["bars"] + 1, 4):
        bx = wx0 + int((b * bar_s / dur) * ww)
        if bx <= wx1:
            d.line([bx, wy0, bx, wy1], fill=(55, 68, 92), width=1)
            d.text((bx + 3, wy1 + 4), f"B{b + 1}", fill=MUTED, font=font_sm)
    d.text((wx0 - 44, wy0), "+0dB", fill=MUTED, font=font_sm)
    d.text((wx0 - 44, mid_y - 6), "-inf", fill=MUTED, font=font_sm)

    # Panel 2: Log-Frequency Spectrogram (25 Hz - 18 kHz)
    sx0, sy0, sx1, sy1 = card(16, 264, W - 16, 560, "2. LOG-FREQUENCY SPECTROGRAM (25 Hz - 18 kHz) — 808 Sub / Mud / Melodic Hooks / Hi-Hat Rolls")
    sw, sh = sx1 - sx0, sy1 - sy0
    mono = x.mean(axis=1)
    nfft = 4096
    if len(mono) < nfft:
        mono = np.pad(mono, (0, nfft - len(mono)))
    hop = max(1, (len(mono) - nfft) // sw)
    cols = min(sw, max(1, (len(mono) - nfft) // hop))
    win = np.hanning(nfft)
    S = np.empty((nfft // 2 + 1, cols), dtype=np.float32)
    for c in range(cols):
        a = c * hop
        seg = mono[a:a + nfft]
        if len(seg) < nfft:
            seg = np.pad(seg, (0, nfft - len(seg)))
        S[:, c] = np.abs(np.fft.rfft(seg * win))
    freqs = np.geomspace(25.0, 18000.0, sh)[::-1]
    bins = np.clip((freqs * nfft / sr).astype(int), 0, nfft // 2)
    spec_db = 20.0 * np.log10(S[bins, :] + 1e-6)
    peak_s = float(np.percentile(spec_db, 99.7))
    q = (spec_db - (peak_s - 72.0)) / 72.0
    rgb = inferno_rgb(q)
    spec_img = Image.fromarray(rgb).resize((sw, sh), Image.BILINEAR)
    im.paste(spec_img, (sx0, sy0))
    for fmark, flab in [(60, "60Hz"), (150, "150Hz"), (400, "400Hz"), (1200, "1.2k"), (4000, "4kHz"), (9000, "9kHz")]:
        fy = sy0 + int(sh * (1.0 - (np.log(fmark / 25.0) / np.log(18000.0 / 25.0))))
        d.line([sx0, fy, sx1, fy], fill=(70, 82, 108), width=1)
        d.text((sx0 - 46, fy - 6), flab, fill=MUTED, font=font_sm)

    # Panel 3: Per-Bar RMS & Crest Timeline
    tx0, ty0, tx1, ty1 = card(16, 574, W - 16, 740, "3. PER-BAR ENERGY (Cyan: RMS dBFS) & PUNCH (Amber: Crest dB) — Section Dynamics")
    tw, th = tx1 - tx0, ty1 - ty0
    nb = len(stats["bar_rms"])
    bw = tw / max(1, nb)
    for i, (r, cr) in enumerate(zip(stats["bar_rms"], stats["bar_crest"])):
        bx0 = int(tx0 + i * bw)
        bx1 = max(bx0 + 1, int(tx0 + (i + 1) * bw) - 2)
        rh = int(np.clip((r + 48.0) / 48.0, 0, 1) * th)
        col = (44, 155, 200) if r > -48 else (48, 30, 38)
        d.rectangle([bx0, ty1 - rh, bx1, ty1], fill=col)
        # Crest dot
        cy = ty1 - int(np.clip(cr / 22.0, 0, 1) * th)
        d.rectangle([bx0, cy - 2, bx1, cy + 2], fill=AMBER)
    for lvl, lab in [(-6, "-6dB"), (-14, "-14"), (-24, "-24"), (-36, "-36")]:
        ly = ty1 - int(((lvl + 48.0) / 48.0) * th)
        d.line([tx0, ly, tx1, ly], fill=(45, 55, 75), width=1)
        d.text((tx0 - 44, ly - 6), lab, fill=MUTED, font=font_sm)

    # Panel 4 (Bottom-Left): 7-Band Spectral Balance vs Genre Target
    bx0, by0, bx1, by1 = card(16, 754, 860, H - 16, f"4. 7-BAND SPECTRUM BALANCE vs {stats['genre'].upper()} TARGET ENVELOPE")
    bw2, bh2 = bx1 - bx0, by1 - by0
    cfg_bands = GENRE_TARGETS.get(stats["genre"], GENRE_TARGETS["trap"])["bands"]
    bnames = [b[0] for b in M.BANDS]
    slot_w = bw2 // len(bnames)
    for idx, bn in enumerate(bnames):
        v = stats["bands"][bn]
        tlo, thi = cfg_bands[bn]
        x_a = bx0 + idx * slot_w + 14
        x_b = x_a + slot_w - 28
        y_from_db = lambda val: by1 - int(np.clip((val + 42.0) / 42.0, 0, 1) * bh2)
        # Shaded target zone
        d.rectangle([x_a - 4, y_from_db(thi), x_b + 4, y_from_db(tlo)], fill=(28, 62, 48), outline=(52, 130, 92))
        in_ok = tlo <= v <= thi
        bcol = CYAN if in_ok else AMBER
        d.rectangle([x_a + 6, y_from_db(v), x_b - 6, by1], fill=bcol)
        d.text((x_a + 2, y_from_db(v) - 16), f"{v:.1f}", fill=TXT, font=font_sm)
        d.text((x_a, by1 + 4), bn, fill=MUTED, font=font_sm)

    # Panel 5 (Bottom-Right): Stereo Vectorscope + Scorecard
    vx0, vy0, vx1, vy1 = card(876, 754, W - 16, H - 16, "5. STEREO VECTORSCOPE (Cyan=Full, Magenta=<120Hz Sub) & SCORECARD")
    vsz = min(220, vy1 - vy0 - 4)
    vcx, vcy = vx0 + vsz // 2 - 20, vy0 + vsz // 2 + 2
    rad = vsz // 2 - 8
    d.ellipse([vcx - rad, vcy - rad, vcx + rad, vcy + rad], outline=(55, 68, 92), width=1)
    d.line([vcx, vcy - rad, vcx, vcy + rad], fill=(45, 55, 74), width=1)  # Mono axis
    d.line([vcx - rad, vcy, vcx + rad, vcy], fill=(45, 55, 74), width=1)  # Side axis
    # Plot subsampled L/R points rotated 45 deg (vertical = mono M, horizontal = side S)
    stride = max(1, len(x) // 18000)
    xs = x[::stride]
    scale = 1.0 / (np.percentile(np.abs(xs), 99.5) + 1e-6)
    m_v = (xs[:, 0] + xs[:, 1]) * 0.5 * scale
    s_v = (xs[:, 0] - xs[:, 1]) * 0.5 * scale
    for mv, sv in zip(m_v, s_v):
        px = int(vcx + np.clip(sv, -1, 1) * rad)
        py = int(vcy - np.clip(mv, -1, 1) * rad)
        if 0 <= px < W and 0 <= py < H:
            im.putpixel((px, py), (48, 178, 224))
    # Sub <120Hz vectorscope overlay
    sub_lr = fft_bandpass(x[::max(1, stride // 2)], sr // max(1, stride // 2) if False else sr, lo=20, hi=120) if len(x) < 400000 else fft_bandpass(x[:400000], sr, lo=20, hi=120)[::20]
    sub_scale = 1.0 / (np.percentile(np.abs(sub_lr), 99.5) + 1e-6)
    for row in sub_lr[::max(1, len(sub_lr) // 3500)]:
        mv = (row[0] + row[1]) * 0.5 * sub_scale
        sv = (row[0] - row[1]) * 0.5 * sub_scale
        px = int(vcx + np.clip(sv, -1, 1) * rad * 0.9)
        py = int(vcy - np.clip(mv, -1, 1) * rad * 0.9)
        if 0 <= px < W and 0 <= py < H:
            im.putpixel((px, py), (238, 72, 188))
    d.text((vcx - 16, vcy - rad - 14), "MONO", fill=MUTED, font=font_sm)

    # Scorecard text column
    scx = vcx + rad + 26
    scy = vy0 + 4
    rows = [
        ("Integrated LUFS", f"{stats['lufs']:.1f} LUFS", TXT),
        ("True Peak (4x)", f"{stats['true_peak_dbtp']:.2f} dBTP", RED if stats["true_peak_dbtp"] > -0.8 else GREEN),
        ("Crest (Punch)", f"{stats['crest_db']:.1f} dB", RED if stats["crest_db"] < 6.5 else GREEN),
        ("Sub <120Hz Side", f"{stats['sub_120hz_side_db']:.1f} dB", RED if stats["sub_120hz_side_db"] > -14 else GREEN),
        ("Stereo / Phase", f"w={stats['width']:.2f} r={stats['phase_corr']:+.2f} ({stats['mono_loss_db']:+.1f}dB)", TXT),
        ("LRA / Clarity Gap", f"{stats['lra_lu']:.1f} LU / gap {stats['sub_highmid_gap_db']:.1f} dB", AMBER if stats["sub_highmid_gap_db"] > 12.5 else GREEN),
        ("RollOff / Outro", f"{stats['spectral_rolloff85_hz']:.0f}Hz / tail {stats['outro_tail_db']:.0f}dB", AMBER if stats["outro_tail_db"] > -36 else GREEN),
        ("Clipped Samples", f"{stats['clipped_samples']}", AMBER if stats["clipped_samples"] > 20 else GREEN),
    ]
    for k, v, c in rows:
        d.text((scx, scy), f"{k:<17}", fill=MUTED, font=font_sm)
        d.text((scx + 145, scy), v, fill=c, font=font_sm)
        scy += 20
    scy += 6
    notes = ([("FAIL: " + s, RED) for s in stats["issues"]] + [("WARN: " + s, AMBER) for s in stats["warnings"]])[:4]
    if not notes:
        notes = [("ALL OBJECTIVE CHECKS PASSED", GREEN)]
    for line, c in notes:
        d.text((scx, scy), line[:54], fill=c, font=font_sm)
        scy += 16

    os.makedirs(os.path.dirname(os.path.abspath(out_png)), exist_ok=True)
    im.save(out_png)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio")
    ap.add_argument("out_png")
    ap.add_argument("--bpm", type=float, default=142.0)
    ap.add_argument("--bars", type=int, default=None)
    ap.add_argument("--genre", default="trap", choices=["trap", "rnb", "pop", "house", "streaming"])
    ap.add_argument("--title", default=None)
    ap.add_argument("--json", dest="out_json", default=None)
    args = ap.parse_args()

    x, sr = load_any(args.audio)
    stats = analyze(x, sr, bpm=args.bpm, bars=args.bars, genre=args.genre)
    title = args.title or os.path.basename(args.audio)
    draw_dashboard(x, sr, stats, args.out_png, title=title)
    if args.out_json:
        os.makedirs(os.path.dirname(os.path.abspath(args.out_json)), exist_ok=True)
        with open(args.out_json, "w", encoding="utf-8", newline="\n") as f:
            json.dump(stats, f, indent=2)
    print(json.dumps({k: v for k, v in stats.items() if k not in ("bar_rms", "bar_crest")}, indent=2))


if __name__ == "__main__":
    main()
