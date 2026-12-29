# MultiCam Studio — Decisions Log

Decisions made where `PLAN.md` is silent, using the simplest option.

| Date | Decision | Reason |
|---|---|---|
| 2026-12-24 | Implement `./mcs` CLI as a Node.js-free POSIX wrapper (`#!/bin/sh`) dispatching to Python 3 stdlib for `doctor` and Node/TS for runtime commands | Ensures `./mcs doctor --preflight` works even before Node 24, `uv`, or npm dependencies are installed. |
| 2026-12-24 | Store Xcode developer path in one pinned constant `/Applications/Xcode.app/Contents/Developer` | Matches installed Xcode 16.4 (16F6) and keeps `DEVELOPER_DIR` explicit everywhere. |
| 2026-12-24 | Default recordings folder `~/Movies/MultiCam Studio/` | Explicitly outside `~/Documents` to avoid iCloud Drive sync. |
| 2026-12-24 | Default coordinator port `8420` (dashboard on `127.0.0.1:8420`, device API on LAN IP `8420`) | Avoids common dev ports (3000, 5173, 8080) and AirPlay Receiver (5000, 7000). |
| 2026-12-24 | Keep `DEVELOPER_DIR` pinned to `/Applications/Xcode.app/Contents/Developer` in `./mcs` and scripts | Ensures Xcode 16.4 (16F6) is always selected even if another Xcode is installed later. |
| 2026-12-24 | Owner-approved temporary deferral of 130 GB Mac disk requirement (proceeding on ~11.9 GB free for Stages 0–4 and short 1–2 min tests) | Mac has only one USB port and owner cannot free 118 GB / buy an external drive right now. `doctor` keeps the 130 GB check intact (no threshold loosened); full 30–60 min Stage 6 sessions remain blocked until >= 130 GB free or external drive is provided. |
| 2026-12-24 | Accept Xcode "Connect via network" pairing for phones alongside the single USB port | Mac has only one USB port; all 3 phones are paired in Xcode with network connections enabled. `doctor` distinguishes USB vs Wi-Fi connections honestly. |
| 2026-12-24 | Fixed iOS bundle ID `com.multicamstudio.app` (your own Apple Team ID) | Used from Stage 0 probe onward so reinstalling over the top never deletes recordings. |
