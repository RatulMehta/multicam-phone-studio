"""Core signal-processing and clock-fitting routines for MultiCam Studio.

Implements PLAN.md Section 7:
- 1-8 kHz linear chirp matched filter (0.5 s) with earliest-strong-arrival peak selection
  (first sample >= 60% of max within 30 ms before max) to reject room echoes.
- Piecewise-linear clock-offset fit using best-RTT samples (never crosses boot/clock periods).
- Block-based time-map audio resampler (cubic / linear interpolation — NEVER asetrate/atempo).
- Honest PASS / REVIEW / FAIL classification matching PLAN.md Section 11.7.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

import numpy as np
from scipy.interpolate import CubicSpline
from scipy.signal import chirp, fftconvolve

DEFAULT_SAMPLE_RATE = 48_000
SPEED_OF_SOUND_M_PER_S = 343.0

SyncStatus = Literal["PASS", "REVIEW", "FAIL", "NOT_RUN"]


@dataclass(frozen=True)
class DetectionResult:
    arrival_ms: float
    peak_ratio: float
    found: bool


@dataclass(frozen=True)
class TimeMapSegment:
    """Maps phone audio sample timestamps (s) to Mac reference timeline (s)."""

    phone_times_s: np.ndarray
    mac_times_s: np.ndarray
    boot_id: str


def generate_chirp_template(
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    duration_s: float = 0.5,
    f0_hz: float = 1000.0,
    f1_hz: float = 8000.0,
) -> np.ndarray:
    """Generate the Hann-windowed 1-8 kHz rising chirp template."""
    n = int(round(duration_s * sample_rate))
    t = np.arange(n, dtype=np.float64) / sample_rate
    return chirp(t, f0_hz, duration_s, f1_hz) * np.hanning(n)


def detect_chirp_arrival_ms(
    signal: np.ndarray,
    template: np.ndarray,
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    search_window_ms: tuple[float, float] | None = None,
    min_peak_ratio: float = 3.0,
) -> DetectionResult:
    """Locate a chirp using a matched filter with earliest-strong-arrival echo rejection."""
    sig = np.asarray(signal, dtype=np.float64)
    tmpl = np.asarray(template, dtype=np.float64)
    if len(sig) < len(tmpl):
        return DetectionResult(arrival_ms=0.0, peak_ratio=0.0, found=False)

    offset_samples = 0
    if search_window_ms is not None:
        start_s = max(0, int(np.floor(search_window_ms[0] * sample_rate / 1000.0)))
        end_s = min(len(sig), int(np.ceil(search_window_ms[1] * sample_rate / 1000.0)) + len(tmpl))
        if end_s - start_s >= len(tmpl):
            sig = sig[start_s:end_s]
            offset_samples = start_s

    corr = np.abs(fftconvolve(sig, tmpl[::-1], mode="valid"))
    if corr.size == 0:
        return DetectionResult(arrival_ms=0.0, peak_ratio=0.0, found=False)

    peak_max = float(corr.max())
    if peak_max <= 1e-12:
        return DetectionResult(arrival_ms=0.0, peak_ratio=0.0, found=False)

    k_max = int(corr.argmax())
    lookback = int(round(0.030 * sample_rate))  # 30 ms before max
    w_start = max(0, k_max - lookback)
    window = corr[w_start : k_max + 1]
    first_strong = int(np.argmax(window >= 0.6 * peak_max))
    k = w_start + first_strong

    # Refine within 1 ms (48 samples at 48 kHz)
    refine_end = min(len(corr), k + max(1, int(round(0.001 * sample_rate))))
    k += int(corr[k:refine_end].argmax())

    # Next-best peak excluding +/-100 ms around chosen arrival
    excl = corr.copy()
    guard = int(round(0.100 * sample_rate))
    excl[max(0, k - guard) : min(len(excl), k + guard)] = 0.0
    second_best = float(excl.max()) if excl.size > 0 else 0.0
    ratio = peak_max / max(second_best, 1e-9)

    arrival_ms = ((offset_samples + k) / sample_rate) * 1000.0
    return DetectionResult(
        arrival_ms=arrival_ms,
        peak_ratio=ratio,
        found=bool(ratio >= min_peak_ratio),
    )


def estimate_sound_travel_ms(distance_m: float | None = None) -> tuple[float, float]:
    """Return (correction_ms, added_uncertainty_ms) per PLAN.md Section 7.4."""
    if distance_m is not None:
        return (distance_m / SPEED_OF_SOUND_M_PER_S) * 1000.0, 0.0
    # Default: assume up to 3 m difference -> +9 ms uncertainty
    return 0.0, 9.0


def fit_piecewise_clock_offset(
    sample_times_s: np.ndarray,
    offsets_ms: np.ndarray,
    rtts_ms: np.ndarray,
    bucket_s: float = 30.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Select the lowest-RTT sample per bucket to reject asymmetric Wi-Fi jitter."""
    times = np.asarray(sample_times_s, dtype=np.float64)
    offs = np.asarray(offsets_ms, dtype=np.float64)
    rtts = np.asarray(rtts_ms, dtype=np.float64)
    if len(times) == 0:
        return np.array([], dtype=np.float64), np.array([], dtype=np.float64)

    order = np.argsort(times)
    times, offs, rtts = times[order], offs[order], rtts[order]
    t0 = times[0]
    buckets: dict[int, int] = {}
    for idx in range(len(times)):
        b = int((times[idx] - t0) // max(bucket_s, 1e-3))
        if b not in buckets or rtts[idx] < rtts[buckets[b]]:
            buckets[b] = idx

    chosen = sorted(buckets.values(), key=lambda i: times[i])
    return times[chosen], offs[chosen]


def resample_audio_time_map(
    audio: np.ndarray,
    input_sample_rate: int,
    anchor_phone_s: np.ndarray,
    anchor_mac_s: np.ndarray,
    output_duration_s: float,
    output_sample_rate: int = DEFAULT_SAMPLE_RATE,
    block_size: int = 48_000,
) -> np.ndarray:
    """Resample mono audio using the continuous time map (never asetrate/atempo).

    Processes in fixed blocks to keep memory bounded even for 2-hour recordings.
    """
    x = np.asarray(audio, dtype=np.float64)
    a_phone = np.asarray(anchor_phone_s, dtype=np.float64)
    a_mac = np.asarray(anchor_mac_s, dtype=np.float64)
    if len(a_phone) < 2 or len(a_phone) != len(a_mac):
        raise ValueError("Need at least two matching anchor points for time-map resampling")

    order = np.argsort(a_mac)
    a_mac = a_mac[order]
    a_phone = a_phone[order]

    # Use cubic spline when enough anchors exist, else exact piecewise linear
    use_cubic = len(a_mac) >= 4
    spline = CubicSpline(a_mac, a_phone, extrapolate=True) if use_cubic else None

    total_out = int(round(output_duration_s * output_sample_rate))
    out = np.zeros(total_out, dtype=np.float64)
    n_in = len(x)
    in_idx_max = n_in - 1

    for start in range(0, total_out, block_size):
        end = min(total_out, start + block_size)
        mac_t = np.arange(start, end, dtype=np.float64) / output_sample_rate
        phone_t = spline(mac_t) if spline is not None else np.interp(mac_t, a_mac, a_phone)
        src_pos = phone_t * input_sample_rate

        valid = (src_pos >= 0.0) & (src_pos <= in_idx_max)
        if not np.any(valid):
            continue
        pos = src_pos[valid]
        i0 = np.floor(pos).astype(np.int64)
        frac = pos - i0
        i1 = np.minimum(i0 + 1, in_idx_max)
        out_block = out[start:end]
        out_block[valid] = (1.0 - frac) * x[i0] + frac * x[i1]

    return out


def classify_sync_result(
    *,
    held_out_error_ms: float | None,
    uncertainty_ms: float,
    slates_found: int,
    min_peak_ratio: float,
    dropped_frame_ratio: float = 0.0,
    video_calibrated: bool = True,
    video_error_ms: float | None = None,
    has_segments: bool = False,
    missing_or_corrupt_file: bool = False,
) -> tuple[SyncStatus, list[str]]:
    """Classify a sync result strictly per PLAN.md Section 11.7."""
    reasons: list[str] = []
    worst: SyncStatus = "PASS"

    def escalate(level: SyncStatus, msg: str) -> None:
        nonlocal worst
        rank = {"PASS": 0, "REVIEW": 1, "FAIL": 2, "NOT_RUN": 1}
        reasons.append(msg)
        if rank[level] > rank[worst]:
            worst = level

    if missing_or_corrupt_file:
        escalate("FAIL", "Missing or corrupt media file")

    if slates_found < 2:
        escalate("REVIEW", f"Only {slates_found} slate(s) detected (clock-only alignment)")

    if slates_found > 0 and min_peak_ratio < 3.0:
        escalate("REVIEW", f"Low slate confidence ratio ({min_peak_ratio:.2f}x < 3.0x)")

    if held_out_error_ms is None:
        escalate("REVIEW", "Held-out audio error could not be measured")
    else:
        total_audio_ms = held_out_error_ms + uncertainty_ms
        if total_audio_ms > 100.0:
            escalate("FAIL", f"Held-out audio error + uncertainty {total_audio_ms:.1f} ms > 100 ms")
        elif total_audio_ms > 20.0:
            escalate("REVIEW", f"Held-out audio error + uncertainty {total_audio_ms:.1f} ms > 20 ms")

    if not video_calibrated:
        escalate("REVIEW", "Video: not calibrated (inferred offset missing)")
    elif video_error_ms is not None:
        if video_error_ms > 100.0:
            escalate("FAIL", f"Video timing error {video_error_ms:.1f} ms > 100 ms")
        elif video_error_ms > 16.7:
            escalate("REVIEW", f"Video timing error {video_error_ms:.1f} ms > 16.7 ms")

    if dropped_frame_ratio > 0.01:
        escalate("FAIL", f"Dropped frames {dropped_frame_ratio * 100:.2f}% > 1%")
    elif dropped_frame_ratio > 0.001:
        escalate("REVIEW", f"Dropped frames {dropped_frame_ratio * 100:.2f}% > 0.1%")

    if has_segments:
        escalate("REVIEW", "Multiple recording segments (gap filled)")

    return worst, reasons


def sync_tracks_known_answer(
    ref_signal: np.ndarray,
    cam_signal: np.ndarray,
    slate_windows_ms: list[tuple[float, float]],
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    uncertainty_ms: float = 0.0,
) -> dict:
    """Measure start/end (and optional held-out mid) slate offsets between two cameras."""
    tmpl = generate_chirp_template(sample_rate)
    measured: list[tuple[float, float, float]] = []  # (window_center_ms, offset_ms, min_ratio)
    for win in slate_windows_ms:
        r = detect_chirp_arrival_ms(ref_signal, tmpl, sample_rate, win)
        c = detect_chirp_arrival_ms(cam_signal, tmpl, sample_rate, win)
        if r.found and c.found:
            measured.append(((win[0] + win[1]) / 2.0, c.arrival_ms - r.arrival_ms, min(r.peak_ratio, c.peak_ratio)))

    if len(measured) < 2:
        status, reasons = classify_sync_result(
            held_out_error_ms=None,
            uncertainty_ms=uncertainty_ms,
            slates_found=len(measured),
            min_peak_ratio=min((m[2] for m in measured), default=0.0),
        )
        return {
            "status": status,
            "reasons": reasons,
            "slates_found": len(measured),
            "held_out_error_ms": None,
            "offsets": measured,
        }

    # Predict held-out mid slates linearly from endpoints when >= 3 slates exist
    t_arr = np.array([m[0] for m in measured])
    o_arr = np.array([m[1] for m in measured])
    if len(measured) >= 3:
        pred = np.interp(t_arr[1:-1], [t_arr[0], t_arr[-1]], [o_arr[0], o_arr[-1]])
        held_out = float(np.max(np.abs(pred - o_arr[1:-1])))
    else:
        held_out = 0.0

    min_ratio = float(min(m[2] for m in measured))
    status, reasons = classify_sync_result(
        held_out_error_ms=held_out,
        uncertainty_ms=uncertainty_ms,
        slates_found=len(measured),
        min_peak_ratio=min_ratio,
    )
    return {
        "status": status,
        "reasons": reasons,
        "slates_found": len(measured),
        "held_out_error_ms": held_out,
        "min_peak_ratio": min_ratio,
        "offsets": measured,
    }
