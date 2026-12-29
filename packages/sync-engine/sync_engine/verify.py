"""Independent verifier for aligned exports ('test the tester', PLAN.md Section 11.4)."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .core import (
    DEFAULT_SAMPLE_RATE,
    SyncStatus,
    detect_chirp_arrival_ms,
    generate_chirp_template,
)


@dataclass(frozen=True)
class VerificationOutcome:
    status: SyncStatus
    max_error_ms: float | None
    reasons: list[str]


def verify_exported_alignment(
    reference_audio: np.ndarray,
    candidate_audio: np.ndarray,
    expected_slate_ms: list[float],
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    tolerance_ms: float = 20.0,
) -> VerificationOutcome:
    """Re-measure an already-aligned export against the reference track from scratch."""
    ref = np.asarray(reference_audio, dtype=np.float64)
    cand = np.asarray(candidate_audio, dtype=np.float64)
    reasons: list[str] = []

    if ref.size == 0 or cand.size == 0:
        return VerificationOutcome(status="FAIL", max_error_ms=None, reasons=["Audio track is empty"])
    if not np.all(np.isfinite(cand)):
        return VerificationOutcome(status="FAIL", max_error_ms=None, reasons=["Corrupt non-finite audio samples"])
    if float(np.sqrt(np.mean(cand**2))) < 1e-6:
        return VerificationOutcome(status="FAIL", max_error_ms=None, reasons=["Candidate audio is silent"])

    tmpl = generate_chirp_template(sample_rate)
    errors: list[float] = []
    for t_ms in expected_slate_ms:
        win = (max(0.0, t_ms - 500.0), t_ms + 1000.0)
        r = detect_chirp_arrival_ms(ref, tmpl, sample_rate, win)
        c = detect_chirp_arrival_ms(cand, tmpl, sample_rate, win)
        if not r.found or not c.found:
            reasons.append(f"Slate near {t_ms:.0f} ms not found in exported audio")
            return VerificationOutcome(status="FAIL", max_error_ms=None, reasons=reasons)
        errors.append(abs(c.arrival_ms - r.arrival_ms))

    if not errors:
        return VerificationOutcome(status="REVIEW", max_error_ms=None, reasons=["No slates provided for verification"])

    max_err = float(max(errors))
    if max_err > 100.0:
        return VerificationOutcome(
            status="FAIL",
            max_error_ms=max_err,
            reasons=[f"Alignment error {max_err:.1f} ms exceeds 100 ms"],
        )
    if max_err > tolerance_ms:
        return VerificationOutcome(
            status="FAIL",
            max_error_ms=max_err,
            reasons=[f"Alignment error {max_err:.1f} ms exceeds tolerance {tolerance_ms:.1f} ms"],
        )
    return VerificationOutcome(status="PASS", max_error_ms=max_err, reasons=[])
