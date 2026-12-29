"""MultiCam Studio Sync Engine (Stage 3)."""

from .core import (
    DEFAULT_SAMPLE_RATE,
    DetectionResult,
    SyncStatus,
    TimeMapSegment,
    classify_sync_result,
    detect_chirp_arrival_ms,
    estimate_sound_travel_ms,
    fit_piecewise_clock_offset,
    generate_chirp_template,
    resample_audio_time_map,
    sync_tracks_known_answer,
)
from .verify import VerificationOutcome, verify_exported_alignment

__all__ = [
    "DEFAULT_SAMPLE_RATE",
    "DetectionResult",
    "SyncStatus",
    "TimeMapSegment",
    "VerificationOutcome",
    "classify_sync_result",
    "detect_chirp_arrival_ms",
    "estimate_sound_travel_ms",
    "fit_piecewise_clock_offset",
    "generate_chirp_template",
    "resample_audio_time_map",
    "sync_tracks_known_answer",
    "verify_exported_alignment",
]
