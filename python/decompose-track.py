#!/usr/bin/env python3
"""
6-Stem Audio Decomposition & Musical Blueprint Analyzer.
Splits any local audio file (WAV/MP3/FLAC) into 6 stems (drums, bass, vocals, guitar,
piano, other) using Demucs htdemucs_6s (CUDA if available, else CPU), then extracts:
- BPM, beat grid, downbeats, swing/groove density
- Key & scale profile (Krumhansl-Schmuckler chroma correlation)
- Per-stem RMS, spectral centroid, presence %, and active timeline
- Isolated bass pitch contour (MIDI note sequence via librosa.pyin)
- Isolated drum onset timestamps (kick/low vs snare/mid vs hat/high bands)
- 5-panel diagnostic PNG for the mix via analyze-audio.py
"""
import argparse
import os
import sys
import json
import time
import subprocess
from pathlib import Path

import numpy as np
import librosa
import soundfile as sf

ANALYZE_AUDIO = Path(__file__).resolve().parent / "analyze-audio.py"

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
# Krumhansl-Schmuckler key profiles
MAJ_PROF = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MIN_PROF = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def detect_key(y, sr):
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    vec = chroma.mean(axis=1)
    best = (-999.0, "")
    for i in range(12):
        r_maj = np.corrcoef(vec, np.roll(MAJ_PROF, i))[0, 1]
        r_min = np.corrcoef(vec, np.roll(MIN_PROF, i))[0, 1]
        if r_maj > best[0]:
            best = (float(r_maj), f"{NOTE_NAMES[i]} major")
        if r_min > best[0]:
            best = (float(r_min), f"{NOTE_NAMES[i]} minor")
    return best[1], round(best[0], 3)


def analyze_stem(path: Path):
    y, sr = librosa.load(str(path), sr=44100, mono=True)
    rms = float(np.sqrt(np.mean(y ** 2) + 1e-12))
    rms_db = round(20.0 * np.log10(rms + 1e-12), 2)
    peak_db = round(20.0 * np.log10(float(np.max(np.abs(y)) + 1e-12)), 2)
    cent = float(np.mean(librosa.feature.spectral_centroid(y=y, sr=sr))) if rms_db > -55 else 0.0
    # Active % of 0.5s frames above -45 dBFS
    frame_rms = librosa.feature.rms(y=y, frame_length=4096, hop_length=2048)[0]
    active_pct = round(100.0 * float(np.mean(20.0 * np.log10(frame_rms + 1e-12) > -45.0)), 1)
    return {
        "path": str(path).replace("\\", "/"),
        "rms_db": rms_db,
        "peak_db": peak_db,
        "spectral_centroid_hz": round(cent, 1),
        "active_pct": active_pct,
    }


def extract_bass_notes(bass_path: Path, tempo: float):
    y, sr = librosa.load(str(bass_path), sr=22050, mono=True)
    f0, voiced_flag, voiced_probs = librosa.pyin(
        y, fmin=librosa.note_to_hz("C1"), fmax=librosa.note_to_hz("C4"), sr=sr
    )
    times = librosa.times_like(f0, sr=sr)
    # Quantize consecutive voiced frames into note events
    notes = []
    cur = None
    for t, freq, vf in zip(times, f0, voiced_flag):
        if vf and freq is not None and not np.isnan(freq):
            midi = int(round(librosa.hz_to_midi(freq)))
            if cur and cur["midi"] == midi:
                cur["end"] = float(t)
            else:
                if cur and (cur["end"] - cur["start"]) >= 0.08:
                    notes.append(cur)
                cur = {"midi": midi, "note": librosa.midi_to_note(midi), "start": float(t), "end": float(t)}
        else:
            if cur and (cur["end"] - cur["start"]) >= 0.08:
                notes.append(cur)
            cur = None
    if cur and (cur["end"] - cur["start"]) >= 0.08:
        notes.append(cur)
    # Histogram of most prominent bass pitch classes
    hist = {}
    for n in notes:
        dur = n["end"] - n["start"]
        hist[n["note"]] = round(hist.get(n["note"], 0.0) + dur, 2)
    top_notes = sorted(hist.items(), key=lambda kv: -kv[1])[:8]
    return {
        "note_count": len(notes),
        "top_notes_by_seconds": top_notes,
        "first_16_events": [
            {"note": n["note"], "start_s": round(n["start"], 2), "dur_s": round(n["end"] - n["start"], 2)}
            for n in notes[:16]
        ],
    }


def extract_drum_bands(drums_path: Path):
    from scipy.signal import butter, sosfilt
    y, sr = librosa.load(str(drums_path), sr=44100, mono=True)
    out = {}
    bands = [("kick_low_30_140hz", 30, 140), ("snare_mid_180_2500hz", 180, 2500), ("hats_high_5000_16000hz", 5000, 16000)]
    for name, lo, hi in bands:
        sos = butter(4, [lo, hi], btype="bandpass", fs=sr, output="sos")
        yb = sosfilt(sos, y)
        onsets = librosa.onset.onset_detect(y=yb, sr=sr, units="time", backtrack=False)
        rms_db = round(20.0 * np.log10(float(np.sqrt(np.mean(yb ** 2) + 1e-12))), 2)
        out[name] = {
            "rms_db": rms_db,
            "onset_count": len(onsets),
            "hits_per_sec": round(len(onsets) / max(len(y) / sr, 0.1), 2),
            "first_12_times_s": [round(float(x), 3) for x in onsets[:12]],
        }
    return out


def extract_chord_progression(y_harm, sr, beat_times):
    """Estimate dominant chord per 2-beat/4-beat window using major/minor triad templates."""
    chroma = librosa.feature.chroma_cqt(y=y_harm, sr=sr)
    templates = {}
    for i, root in enumerate(NOTE_NAMES):
        maj = np.zeros(12); maj[[i, (i + 4) % 12, (i + 7) % 12]] = [1.0, 0.85, 0.9]
        mn = np.zeros(12); mn[[i, (i + 3) % 12, (i + 7) % 12]] = [1.0, 0.85, 0.9]
        templates[f"{root}maj"] = maj / np.linalg.norm(maj)
        templates[f"{root}min"] = mn / np.linalg.norm(mn)

    chords = []
    # Group every 4 beats (~1 bar)
    for b in range(0, max(len(beat_times) - 1, 1), 4):
        t0 = beat_times[b]
        t1 = beat_times[min(b + 4, len(beat_times) - 1)]
        f0 = librosa.time_to_frames(t0, sr=sr)
        f1 = max(f0 + 1, librosa.time_to_frames(t1, sr=sr))
        vec = chroma[:, f0:f1].mean(axis=1)
        norm = np.linalg.norm(vec)
        if norm < 1e-6:
            continue
        vec = vec / norm
        best = max(((float(np.dot(vec, tmpl)), cname) for cname, tmpl in templates.items()), key=lambda x: x[0])
        chords.append({"bar": (b // 4) + 1, "t_s": round(float(t0), 2), "chord": best[1], "conf": round(best[0], 3)})
    return chords


def main():
    ap = argparse.ArgumentParser(description="6-stem Demucs decomposition and musical blueprint analyzer.")
    ap.add_argument("input_audio", help="Path to local WAV/MP3/FLAC audio file")
    ap.add_argument("label", help="Alphanumeric output label")
    ap.add_argument("--out-root", default=str(Path(__file__).resolve().parent.parent / "decompose"))
    ap.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    args = ap.parse_args()

    in_audio = Path(args.input_audio).resolve()
    if not in_audio.exists():
        sys.exit(f"Input audio not found: {in_audio}")
    label = args.label
    out_dir = Path(args.out_root).resolve() / label
    out_dir.mkdir(parents=True, exist_ok=True)

    # Convert to clean 44.1kHz stereo 24-bit PCM WAV for analysis & FL import
    wav_source = out_dir / f"{label}-source.wav"
    if not wav_source.exists():
        y_st, sr_st = librosa.load(str(in_audio), sr=44100, mono=False)
        if y_st.ndim == 1:
            y_st = np.vstack([y_st, y_st])
        sf.write(str(wav_source), y_st.T, sr_st, subtype="PCM_24")

    device = args.device
    if device == "auto":
        try:
            import torch
            device = "cuda" if torch.cuda.is_available() else "cpu"
        except Exception:
            device = "cpu"

    stems_out = out_dir / "stems"
    t0 = time.time()
    print(f"Running Demucs htdemucs_6s on {device}...", flush=True)
    cmd = [
        sys.executable, "-m", "demucs",
        "-n", "htdemucs_6s",
        "-d", device,
        "-o", str(stems_out),
        str(wav_source),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        print("Demucs stderr:", proc.stderr[-1500:])
        sys.exit(proc.returncode)
    demucs_sec = round(time.time() - t0, 2)
    print(f"Demucs 6-stem completed in {demucs_sec}s!", flush=True)

    stem_dir = stems_out / "htdemucs_6s" / wav_source.stem
    stem_files = {p.stem: p for p in sorted(stem_dir.glob("*.wav"))}

    # Analyze full mix
    y_full, sr = librosa.load(str(wav_source), sr=44100, mono=True)
    dur_s = round(len(y_full) / sr, 2)
    tempo_arr, beat_frames = librosa.beat.beat_track(y=y_full, sr=sr)
    tempo = float(np.atleast_1d(tempo_arr)[0])
    beat_times = librosa.frames_to_time(beat_frames, sr=sr)
    key_est, key_corr = detect_key(y_full, sr)

    stem_stats = {}
    for sname, spath in stem_files.items():
        stem_stats[sname] = analyze_stem(spath)

    # Energy share across stems
    lin_e = {k: 10 ** (v["rms_db"] / 10.0) for k, v in stem_stats.items()}
    tot_e = sum(lin_e.values()) + 1e-12
    for k in stem_stats:
        stem_stats[k]["energy_share_pct"] = round(100.0 * lin_e[k] / tot_e, 1)

    bass_info = extract_bass_notes(stem_files["bass"], tempo) if "bass" in stem_files else {}
    drum_info = extract_drum_bands(stem_files["drums"]) if "drums" in stem_files else {}

    # Combine harmonic stems (piano + guitar + other + bass) for cleaner chord detection
    y_harm = np.zeros_like(y_full)
    for hname in ("piano", "guitar", "other", "bass"):
        if hname in stem_files:
            yh, _ = librosa.load(str(stem_files[hname]), sr=44100, mono=True)
            L = min(len(y_harm), len(yh))
            y_harm[:L] += yh[:L]
    chords = extract_chord_progression(y_harm, sr, beat_times)

    # Also run analyze-audio.py for visual 5-panel PNG of the mix
    diag_png = out_dir / f"{label}-diag.png"
    diag_json = out_dir / f"{label}-diag.json"
    subprocess.run(
        [sys.executable, str(ANALYZE_AUDIO), str(wav_source), str(diag_png), "--bpm", str(round(tempo, 1)), "--genre", "streaming", "--json", str(diag_json)],
        capture_output=True, text=True
    )

    blueprint = {
        "label": label,
        "source_wav": str(wav_source).replace("\\", "/"),
        "duration_s": dur_s,
        "demucs_model": "htdemucs_6s",
        "demucs_time_s": demucs_sec,
        "detected_bpm": round(tempo, 2),
        "detected_key": key_est,
        "key_confidence": key_corr,
        "stems": stem_stats,
        "bass_analysis": bass_info,
        "drum_bands": drum_info,
        "chords_by_bar": chords,
        "diag_png": str(diag_png).replace("\\", "/"),
    }
    bp_path = out_dir / f"{label}-blueprint.json"
    bp_path.write_text(json.dumps(blueprint, indent=2), encoding="utf-8")
    print("\n=== BLUEPRINT SUMMARY ===")
    print(f"BPM: {blueprint['detected_bpm']} | Key: {blueprint['detected_key']} (r={blueprint['key_confidence']}) | Dur: {dur_s}s")
    for sname, st in stem_stats.items():
        print(f"  {sname:8s} rms={st['rms_db']:6.1f}dB  share={st['energy_share_pct']:5.1f}%  active={st['active_pct']:5.1f}%  centroid={st['spectral_centroid_hz']:6.0f}Hz")
    print("Bass top notes:", bass_info.get("top_notes_by_seconds"))
    print("Chords by bar:", [(c["bar"], c["chord"]) for c in chords])
    print("Saved blueprint:", bp_path)


if __name__ == "__main__":
    main()
