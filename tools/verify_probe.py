#!/usr/bin/env python3
"""Verify a Stage 0 probe take folder: ffprobe format, full decode, and timing.jsonl match."""

import json
import pathlib
import subprocess
import sys


def check_take(label: str, root: pathlib.Path) -> int:
    print(f"================ {label} ================")
    mov = next(root.rglob("seg-001.mov"))
    tl = next(root.rglob("timing.jsonl"))
    dj_list = list(root.rglob("device.json"))
    rec_marker = list(root.rglob(".recording"))
    killed = bool(rec_marker)
    print(f"killed_mid_write (.recording present): {killed}")
    dev_obj = json.loads(dj_list[0].read_text()) if dj_list else None
    if dev_obj:
        print("device.json:", json.dumps(dev_obj))

    pr = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_format", "-show_streams", "-count_frames", "-of", "json", str(mov)],
        text=True,
    )
    info = json.loads(pr)
    fmt = info["format"]
    print("format:", {k: fmt.get(k) for k in ("format_name", "duration", "size", "bit_rate")})
    v_read_frames = None
    for s in info["streams"]:
        keys = (
            "codec_name", "profile", "pix_fmt", "width", "height",
            "r_frame_rate", "avg_frame_rate", "nb_read_frames",
            "sample_rate", "channels", "color_primaries", "color_transfer",
            "color_space", "duration", "bit_rate",
        )
        summary = {k: s.get(k) for k in keys if s.get(k) is not None}
        print(f"stream {s['codec_type']}:", summary)
        if s["codec_type"] == "video":
            v_read_frames = int(s["nb_read_frames"]) if s.get("nb_read_frames") else None

    raw = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-i", str(mov), "-vn", "-f", "s16le", "-acodec", "pcm_s16le", "-"]
    )
    decoded_samples = len(raw) // 2
    lines = [json.loads(l) for l in tl.read_text().splitlines() if l.strip()]
    events = [l.get("event") for l in lines]
    ticks = [l for l in lines if l.get("event") == "tick"]
    drops = [l for l in lines if l.get("event") == "dropped_frame"]
    boot_ids = sorted({l.get("bootId", "") for l in lines})
    last_tick = ticks[-1] if ticks else {}
    logged_audio = dev_obj["audioSamplesWritten"] if dev_obj else last_tick.get("audioSampleIndex")
    logged_video = dev_obj["videoFramesWritten"] if dev_obj else last_tick.get("videoFrameIndex")
    print(f"timing.jsonl: {len(lines)} lines, {len(ticks)} ticks, {len(drops)} drop events, bootIds={boot_ids}")
    print(f"Decoded audio samples: {decoded_samples} | logged audio: {logged_audio} | diff: {decoded_samples - (logged_audio or 0)}")
    print(f"Decoded video frames:  {v_read_frames} | logged video: {logged_video}")
    print(f"first/last events: {events[:3]} ... {events[-3:]}")

    dec = subprocess.run(["ffmpeg", "-v", "error", "-i", str(mov), "-f", "null", "-"], capture_output=True, text=True)
    print(f"Full decode exit={dec.returncode}, stderr={dec.stderr!r}")
    return dec.returncode


def main() -> int:
    rc = 0
    for arg in sys.argv[1:]:
        p = pathlib.Path(arg)
        rc |= check_take(p.name, p)
    return rc


if __name__ == "__main__":
    sys.exit(main())
