"""Stage 3 known-answer & sabotage tests (PLAN.md Section 11.4)."""

from __future__ import annotations

import numpy as np
import pytest

from sync_engine import (
    DEFAULT_SAMPLE_RATE,
    classify_sync_result,
    detect_chirp_arrival_ms,
    estimate_sound_travel_ms,
    fit_piecewise_clock_offset,
    generate_chirp_template,
    resample_audio_time_map,
    sync_tracks_known_answer,
    verify_exported_alignment,
)

FS = DEFAULT_SAMPLE_RATE


def _synth_track(
    duration_s: float,
    slate_times_s: list[float],
    offset_ms: float = 0.0,
    drift_ppm: float = 0.0,
    noise_std: float = 0.0,
    echo_gain: float = 0.0,
    echo_delay_ms: float = 18.0,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    n = int(round(duration_s * FS))
    x = np.zeros(n, dtype=np.float64)
    tmpl = generate_chirp_template(FS)
    for ts in slate_times_s:
        shift_ms = offset_ms + (drift_ppm * ts / 1000.0)
        idx = int(round((ts + shift_ms / 1000.0) * FS))
        if 0 <= idx and idx + len(tmpl) <= n:
            x[idx : idx + len(tmpl)] += tmpl
            if echo_gain > 0:
                ei = idx + int(round(echo_delay_ms * FS / 1000.0))
                if ei + len(tmpl) <= n:
                    x[ei : ei + len(tmpl)] += echo_gain * tmpl
    if noise_std > 0:
        g = rng or np.random.default_rng(42)
        x += g.normal(0.0, noise_std, size=n)
    return x


@pytest.mark.parametrize("offset_ms", [0.0, 42.5, -185.0, 1900.0])
def test_clean_offsets_within_5ms(offset_ms: float) -> None:
    tmpl = generate_chirp_template(FS)
    # Use a 6 s track with a chirp placed at 2.0 s + offset
    sig = _synth_track(8.0, [2.0], offset_ms=offset_ms)
    det = detect_chirp_arrival_ms(sig, tmpl, FS)
    assert det.found
    err = abs((det.arrival_ms - 2000.0) - offset_ms)
    assert err < 5.0, f"expected < 5 ms error for offset {offset_ms}, got {err:.3f} ms"


def test_echo_rejection_picks_earliest_strong_arrival() -> None:
    tmpl = generate_chirp_template(FS)
    # Echo is 80% as loud, 18 ms later; earliest-strong-arrival must pick direct sound
    sig = _synth_track(6.0, [2.0], offset_ms=10.0, echo_gain=0.8, echo_delay_ms=18.0)
    det = detect_chirp_arrival_ms(sig, tmpl, FS, min_peak_ratio=1.5)
    assert abs((det.arrival_ms - 2000.0) - 10.0) < 2.0


def test_noisy_track_held_out_mid_slate_passes_within_5ms() -> None:
    rng = np.random.default_rng(123)
    slates_s = [2.0, 12.0, 22.0]
    ref = _synth_track(26.0, slates_s, noise_std=0.05, rng=rng)
    cam = _synth_track(26.0, slates_s, offset_ms=135.0, drift_ppm=55.0, noise_std=0.05, rng=rng)
    windows = [(t * 1000.0 - 400.0, t * 1000.0 + 1000.0) for t in slates_s]
    res = sync_tracks_known_answer(ref, cam, windows, FS)
    assert res["status"] == "PASS", res["reasons"]
    assert res["held_out_error_ms"] < 5.0


def test_missing_end_slate_marks_review_never_pass() -> None:
    ref = _synth_track(16.0, [2.0, 12.0])
    cam = _synth_track(16.0, [2.0])  # end slate missing
    windows = [(1500.0, 3000.0), (11500.0, 13000.0)]
    res = sync_tracks_known_answer(ref, cam, windows, FS)
    assert res["status"] == "REVIEW"
    assert res["slates_found"] == 1


def test_time_map_resampler_beats_drift_over_two_hours() -> None:
    # Simulate 2-hour drift math (100 ppm = 720 ms over 7200 s) using fast 10 s chirp signal
    duration_s = 10.0
    drift_scale = 1.000100  # +100 ppm
    t_anchors_mac = np.array([0.0, duration_s])
    t_anchors_phone = np.array([0.025, 0.025 + duration_s * drift_scale])

    tmpl = generate_chirp_template(FS)
    # Place chirp on phone timeline corresponding to mac_t = 3.0 s
    mac_target_s = 3.0
    phone_target_s = float(np.interp(mac_target_s, t_anchors_mac, t_anchors_phone))
    phone_audio = np.zeros(int((duration_s + 1.0) * FS), dtype=np.float64)
    idx = int(round(phone_target_s * FS))
    phone_audio[idx : idx + len(tmpl)] = tmpl

    aligned = resample_audio_time_map(phone_audio, FS, t_anchors_phone, t_anchors_mac, duration_s, FS)
    det = detect_chirp_arrival_ms(aligned, tmpl, FS)
    assert det.found
    assert abs(det.arrival_ms - mac_target_s * 1000.0) < 0.5


def test_piecewise_clock_fit_picks_min_rtt_per_bucket() -> None:
    t = np.array([0.0, 1.0, 2.0, 31.0, 32.0])
    offs = np.array([10.0, 1.5, 9.0, 20.0, 2.0])
    rtts = np.array([40.0, 2.0, 35.0, 50.0, 3.0])
    bt, bo = fit_piecewise_clock_offset(t, offs, rtts, bucket_s=30.0)
    assert list(bt) == [1.0, 32.0]
    assert list(bo) == [1.5, 2.0]


def test_sabotage_verification_catches_60ms_shift_silent_and_corrupt() -> None:
    slates_s = [2.0, 6.0]
    ref = _synth_track(9.0, slates_s)

    # Clean aligned copy passes
    good = verify_exported_alignment(ref, ref.copy(), [t * 1000.0 for t in slates_s], FS)
    assert good.status == "PASS"

    # Sabotage 1: shift by +60 ms -> must FAIL
    shifted = _synth_track(9.0, slates_s, offset_ms=60.0)
    bad_shift = verify_exported_alignment(ref, shifted, [t * 1000.0 for t in slates_s], FS)
    assert bad_shift.status == "FAIL"

    # Sabotage 2: deleted/silent audio -> must FAIL
    bad_silent = verify_exported_alignment(ref, np.zeros_like(ref), [t * 1000.0 for t in slates_s], FS)
    assert bad_silent.status == "FAIL"

    # Sabotage 3: corrupt NaN sample -> must FAIL
    corrupt = ref.copy()
    corrupt[100] = np.nan
    bad_corrupt = verify_exported_alignment(ref, corrupt, [t * 1000.0 for t in slates_s], FS)
    assert bad_corrupt.status == "FAIL"


def test_classification_rules_match_plan_11_7() -> None:
    corr_ms, unc_ms = estimate_sound_travel_ms(None)
    assert corr_ms == 0.0 and unc_ms == 9.0

    st, _ = classify_sync_result(held_out_error_ms=3.0, uncertainty_ms=9.0, slates_found=2, min_peak_ratio=5.0)
    assert st == "PASS"

    # > 20 ms total -> REVIEW
    st, _ = classify_sync_result(held_out_error_ms=15.0, uncertainty_ms=9.0, slates_found=2, min_peak_ratio=5.0)
    assert st == "REVIEW"

    # Uncalibrated video -> REVIEW
    st, _ = classify_sync_result(
        held_out_error_ms=2.0, uncertainty_ms=0.0, slates_found=2, min_peak_ratio=5.0, video_calibrated=False
    )
    assert st == "REVIEW"

    # > 100 ms error -> FAIL
    st, _ = classify_sync_result(held_out_error_ms=105.0, uncertainty_ms=0.0, slates_found=2, min_peak_ratio=5.0)
    assert st == "FAIL"
