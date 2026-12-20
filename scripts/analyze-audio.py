#!/usr/bin/env python3
"""Analyze a recorded Meridian call (/tmp/meridian-rec/<dir>/) for echo and
feedback — objectively, from the audio itself.

in.pcm / out.pcm are PCM16 mono 24 kHz streams:
  in.pcm  — client mic exactly as the server received it
  out.pcm — concierge audio exactly as sent to the client

Method: 10 ms frame-energy envelopes of both streams are cross-correlated
over lags 0–3000 ms. Concierge audio leaking back into the mic (acoustic
echo) shows as a correlation peak at the round-trip lag; a feedback loop
shows repeated peaks at multiples of the loop delay.

Usage: python3 scripts/analyze-audio.py <rec-dir> [--json]
"""

import json
import sys
import os
import numpy as np

SR = 24000
FRAME = 240  # 10 ms frames
MAX_LAG_MS = 3000


def load_pcm(path):
    if not os.path.exists(path):
        return np.zeros(0, dtype=np.float32)
    raw = np.fromfile(path, dtype=np.int16)
    return raw.astype(np.float32) / 32768.0


def envelope(x):
    n = len(x) // FRAME
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    frames = x[: n * FRAME].reshape(n, FRAME)
    return np.sqrt((frames ** 2).mean(axis=1))


def xcorr_pcm(inp, outp, sr, max_lag_ms):
    """Sample-level normalized cross-correlation — the real echo test. Speech
    envelopes correlate by rhythm alone (false positives); the WAVEFORM only
    correlates if the output is physically reproduced inside the input.
    Decimated to 8 kHz for speed; both sides decimated identically so the
    echo peak survives. Returns (lags_ms, coeffs)."""
    factor = max(1, sr // 8000)
    a = inp[::factor]
    b = outp[::factor]
    rate = sr // factor
    if len(a) < rate or len(b) < rate // 2:
        return [], []
    n = len(a) + len(b)
    nfft = 1 << (n - 1).bit_length()
    A = np.fft.rfft(a, nfft)
    B = np.fft.rfft(b, nfft)
    # c[k] = sum_t a[t] * b[t - k] — output b delayed by k inside input a
    c = np.fft.irfft(A * np.conj(B), nfft)
    max_lag = int(rate * max_lag_ms / 1000)
    c = c[: max_lag + 1]
    # Per-lag normalization by the energy of the overlapping regions —
    # cumsums make it O(n) instead of O(n·lags).
    ea = np.concatenate([[0.0], np.cumsum(a ** 2)])
    eb = np.concatenate([[0.0], np.cumsum(b ** 2)])
    coeffs = []
    for k in range(len(c)):
        la = len(a) - k
        lb = len(b)
        m = min(la, lb)
        if m < rate // 4:
            coeffs.append(0.0)
            continue
        energy_a = ea[k + m] - ea[k]
        energy_b = eb[m]
        denom = float(np.sqrt(max(energy_a, 1e-12) * max(energy_b, 1e-12)))
        coeffs.append(float(c[k]) / denom)
    lags_ms = [k * 1000 // rate for k in range(len(coeffs))]
    return lags_ms, coeffs


def xcorr_env(a, b, max_lag):
    """Envelope correlation — kept as a secondary view only; NOT evidence of
    echo by itself (speech rhythm correlates without any acoustic path)."""
    out = []
    for lag in range(max_lag + 1):
        aa = a[lag:]
        bb = b[: len(aa)]
        m = min(len(aa), len(bb))
        if m < 20:
            out.append(0.0)
            continue
        aa = aa[:m] - aa[:m].mean()
        bb = bb[:m] - bb[:m].mean()
        denom = np.sqrt((aa ** 2).sum() * (bb ** 2).sum())
        out.append(float((aa * bb).sum() / denom) if denom > 0 else 0.0)
    return out


def main():
    recdir = sys.argv[1] if len(sys.argv) > 1 else ""
    as_json = "--json" in sys.argv
    if not recdir or not os.path.isdir(recdir):
        print("usage: analyze-audio.py <rec-dir> [--json]", file=sys.stderr)
        sys.exit(2)

    inp = load_pcm(os.path.join(recdir, "in.pcm"))
    outp = load_pcm(os.path.join(recdir, "out.pcm"))
    env_in = envelope(inp)
    env_out = envelope(outp)

    report = {
        "dir": recdir,
        "in_seconds": round(len(inp) / SR, 2),
        "out_seconds": round(len(outp) / SR, 2),
        "in_rms": round(float(np.sqrt((inp ** 2).mean())) if len(inp) else 0.0, 5),
        "out_rms": round(float(np.sqrt((outp ** 2).mean())) if len(outp) else 0.0, 5),
    }

    if len(inp) < SR or len(outp) < SR // 2:
        report["echo"] = {"verdict": "insufficient audio"}
    else:
        lags, coeffs = xcorr_pcm(inp, outp, SR, MAX_LAG_MS)
        if not coeffs:
            report["echo"] = {"verdict": "insufficient audio"}
        else:
            arr = np.array(coeffs)
            order = np.argsort(arr)[::-1]
            peaks = []
            used = []
            for idx in order:
                if any(abs(int(idx) - u) < 200 for u in used):  # ±25 ms cluster
                    continue
                used.append(int(idx))
                peaks.append({"lag_ms": int(lags[idx]), "corr": round(float(arr[idx]), 4)})
                if len(peaks) == 3:
                    break
            best = peaks[0] if peaks else {"lag_ms": 0, "corr": 0.0}
            repeated = (
                len(peaks) > 1
                and peaks[1]["lag_ms"] > peaks[0]["lag_ms"] * 1.8
                and peaks[1]["corr"] > 0.08
            )
            # Calibrated on synthetic controls: unrelated speech correlates
            # DIFFUSELY (top peaks all ~equal — no standout); a real echo is
            # one sharp lag towering over the correlogram baseline. The
            # discriminante is the separation, not the absolute coefficient.
            p95 = float(np.quantile(np.abs(arr), 0.95))
            separation = best["corr"] / max(p95, 1e-9)
            # Thresholds calibrated against injected-echo controls:
            #   pure -15 dB echo        → corr 0.99, separation 28×
            #   -15 dB echo + speech    → corr 0.21, separation 5.8× (correct lag)
            #   no acoustic path        → corr 0.11, separation 2.6× (diffuse)
            #   -25 dB echo + speech    → separation 1.9× — below noise of the
            #     method; echo that quiet is masked by speech anyway.
            verdict = (
                "strong echo" if best["corr"] >= 0.15 and separation >= 4.0
                else "moderate echo" if best["corr"] >= 0.08 and separation >= 3.5
                else "weak echo" if best["corr"] >= 0.05 and separation >= 3.0
                else "no significant echo"
            )
            report["echo"] = {
                "verdict": verdict,
                "peaks": peaks,
                "separation": round(separation, 2),
                "p95_baseline": round(p95, 4),
                "feedback_loop_signature": bool(repeated),
            }

    events = []
    meta = os.path.join(recdir, "meta.jsonl")
    if os.path.exists(meta):
        for line in open(meta):
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    report["events"] = {
        "playback_clear": sum(1 for e in events if e.get("event") == "playback_clear"),
        "call_end": sum(1 for e in events if e.get("event") == "call_end"),
    }

    if as_json:
        print(json.dumps(report))
    else:
        print(f"in:  {report['in_seconds']}s rms={report['in_rms']}")
        print(f"out: {report['out_seconds']}s rms={report['out_rms']}")
        echo = report["echo"]
        print(f"echo verdict: {echo['verdict']}")
        for p in echo.get("peaks", []):
            print(f"  peak lag={p['lag_ms']}ms corr={p['corr']}")
        if echo.get("feedback_loop_signature"):
            print("  FEEDBACK LOOP signature — repeated echo peaks (audio re-circulating)")
        print(f"playback_clear events: {report['events']['playback_clear']}")


if __name__ == "__main__":
    main()
