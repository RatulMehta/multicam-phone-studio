<p align="center">
  <img src="docs/icon.png" alt="MultiCam Phone Studio Icon" width="120" style="border-radius: 26px;" />
</p>

# MultiCam Phone Studio

**Turn the iPhones already in your pocket into a synchronized, multi-camera studio rig—controlled from your Mac with one click (or a cheap Bluetooth shutter button).**

No capture cards. No HDMI cables. No cloud subscriptions. Every phone records full-quality 1080p30 video locally, your Mac records clean master audio from any USB/wireless mic via native CoreAudio, and everything automatically transfers over Wi-Fi, verifies, stitches, and cleans up after each take.

> **Platform:** macOS coordinator + iOS 15+ camera phones (tested on iPhone 6s, iPhone 7, and iPhone 13)  
> **License:** [MIT](LICENSE)

---

## Demo & Intro

[![MultiCam Studio Demo Preview](docs/demo-preview.gif)](docs/demo.mp4)

[Watch the full MultiCam Studio intro video (720p MP4)](docs/demo.mp4)

---

## Why MultiCam Studio?

Recording a multi-angle podcast, tutorial, or interview with multiple phones is normally a headache: you hit record on each phone separately, lose track of which phone stopped or overheated, hunt through iCloud/AirDrop afterward, and deal with audio pops from flaky capture pipelines.

MultiCam Studio solves that workflow end-to-end:

- **One-button synchronized shoots:** Arm and trigger every connected iPhone simultaneously from a web dashboard on your Mac—or hands-free with an optional **AB Shutter 3** Bluetooth remote.
- **Pop-free master audio from any mic:** Captures directly through macOS **CoreAudio / `AVAudioEngine`** (the same clean path QuickTime uses), bypassing the 512-sample buffer-drop pops common with `ffmpeg -f avfoundation` on USB/wireless mics.
- **Interruption-resilient recording:** Phones record locally in segmented `.mov` chunks. If a phone briefly loses Wi-Fi or switches apps, it keeps recording locally and clearly shows `"Reconnecting to Mac · Local recording active"` instead of confusing you.
- **Automatic transfer, stitching & cleanup:** Segments upload over local Wi-Fi, verify byte-for-byte on the Mac, stitch into a single `full.mov`, and remove temporary segment files automatically after verification.
- **Honest failure alerts:** If a camera is overheating, disconnected, or not ready when you press Record (including via the Bluetooth remote), the dashboard shows a **centered popup** explaining exactly which camera failed and why.

---

## How It Works

```text
┌──────────────────┐   ┌──────────────────┐   ┌──────────────────┐
│  iPhone CAM 1    │   │  iPhone CAM 2    │   │  iPhone CAM 3    │
│  (iOS 15+)       │   │  (iOS 15+)       │   │  (iOS 15+)       │
│  Local 1080p30   │   │  Local 1080p30   │   │  Local 1080p30   │
└────────┬─────────┘   └────────┬─────────┘   └────────┬─────────┘
         │   Local Wi-Fi (WebSocket sync + chunked HTTP upload)
         └──────────────────────┼──────────────────────┘
                                ▼
              ┌───────────────────────────────────┐
              │       Mac Coordinator (:8420)     │
              │  • Sync clock & start/stop cues   │
              │  • Web dashboard UI (browser)     │
              │  • Native CoreAudio mic recorder  │
              │  • Post-recording voice cleanup   │
              │  • Segment verify & stitch        │
              │  • Optional AB Shutter 3 listener │
              └───────────────────────────────────┘
```

1. **Pair once via QR code:** Open the dashboard on your Mac, generate a QR code, and scan it from each iPhone app. Each phone gets a unique single-use pairing secret stored in the iOS Keychain.
2. **Select cameras & mic:** Pick which paired phones to include in the take and select any Mac audio input (`USBAudio1.0`, wireless receiver, RØDECaster Pro, Bluetooth, or built-in mic).
3. **Record in sync:** The Mac broadcasts a scheduled future start timestamp (`scheduledStartNs`) so all phones and the master audio recorder start together.
4. **Auto-finish:** On stop, segments finish uploading, the coordinator stitches each angle into `recordings/`, and runs non-destructive voice cleanup into `audio.wav` while keeping `audio_raw.wav` untouched.

---

## Features at a Glance

| Feature | Details |
| :--- | :--- |
| **Multi-iPhone Sync** | Synchronized start/stop across 2+ iPhones (iOS 15.0+) over local Wi-Fi |
| **QR Pairing** | One-scan pairing with single-use tokens stored securely in Keychain |
| **Per-Take Camera Selection** | Exclude a phone (e.g., if it's overheating) from the dashboard; respected by both UI **and** Bluetooth remote |
| **Native CoreAudio Master Mic** | Compiled Swift `AVAudioEngine` recorder (`mac_audio_recorder`) captures 48 kHz mono/stereo WAV cleanly from any USB/wireless mic |
| **Non-Destructive Audio Cleanup** | Preserves `audio_raw.wav` and writes cleaned `audio.wav` (high-pass, gentle EQ, compression, leveling, limiter) |
| **Interruption Recovery** | Local recording stays active during brief disconnects/app switches; UI stays on the recording screen with an amber reconnect banner |
| **Chunked Upload & Auto-Cleanup** | Handles 0-byte interrupted segments cleanly; removes raw `seg-NNN.mov` chunks after verified `full.mov` stitch |
| **Centered Error Popups** | Immediate modal alert if any selected phone can't start (e.g., thermal throttling or offline) |
| **AB Shutter 3 Remote (Optional)** | Native macOS IOKit listener seizes the Bluetooth button so pressing it starts/stops recording instead of changing Mac volume |
| **Plain-English Activity Log** | Human-readable event log at `recordings/logs/activity.log` |

---

## Quick Start (3 Commands on macOS)

### Prerequisites
- **macOS** (Apple Silicon or Intel)
- **Node.js 24+** (`brew install node`)
- **FFmpeg** (`brew install ffmpeg`)
- **Xcode** (with Command Line Tools: `xcode-select --install`) — required to compile the native Mac helpers and sideload the iOS app
- **Python 3** (pre-installed on macOS)

### 1. Clone and run setup
```bash
git clone https://github.com/RatulMehta/multicam-phone-studio.git
cd multicam-phone-studio
./mcs setup
```
`./mcs setup` checks your tools, installs npm dependencies, builds all workspaces (`protocol`, `coordinator`, `phone-sim`, `dashboard`), compiles the two native macOS Swift helpers (`mac_audio_recorder` and `ab_shutter_listener`), creates your local `apps/ios/Signing.xcconfig` template, and runs `./mcs doctor`.

### 2. Start the coordinator
```bash
./mcs start
```
Open **`http://localhost:8420`** in your browser. Keep the Terminal window open while shooting.

### 3. Install the iOS app on your iPhones
Because Apple requires apps to be signed by a developer account to install on physical iPhones, you'll build the iOS app with your own Apple ID (a **free** personal Apple ID works—just re-sign every 7 days; a paid developer account lasts 1 year):

1. Open `apps/ios/MultiCamStudio.xcodeproj` in **Xcode**.
2. Select the `MultiCamStudio` target → **Signing & Capabilities**.
3. Pick your **Team** (your Apple ID). If needed, change the **Bundle Identifier** to something unique (e.g., `com.yourname.multicamstudio`).
4. Connect each iPhone via USB, select it as the run destination, and press **Run** (`⌘R`).
5. On each iPhone, if prompted: **Settings → General → VPN & Device Management → Trust** your developer profile.
6. Launch **MultiCam Studio** on the phone, grant Camera, Microphone, and Local Network permissions, and scan the **QR code** from the Mac dashboard.

*(Tip: `apps/ios/Signing.xcconfig` is gitignored so your personal Team ID stays strictly on your Mac.)*

---

## Using the App

- **Dashboard controls:** View each phone's online status, battery, thermal state, and free storage. Toggle a phone off to exclude it from the next take.
- **Master audio:** Choose any connected Mac input from the audio dropdown. Both raw (`audio_raw.wav`) and cleaned (`audio.wav`) tracks are saved under `recordings/Master Audio/<session>/`.
- **Optional AB Shutter 3 remote:** Pair an inexpensive AB Shutter 3 Bluetooth camera button with your Mac. The coordinator automatically detects it via `ab_shutter_listener` and toggles recording hands-free.
- **Where recordings go:** Saved locally under `recordings/` (gitignored):
  - `recordings/Master Audio/<session>/audio_raw.wav` & `audio.wav`
  - `recordings/logs/activity.log`
  - Per-camera stitched videos (`full.mov`)

---

## Known Limitations & Honest Trade-offs

- **macOS coordinator only:** The coordinator relies on macOS-native CoreAudio (`AVAudioEngine`) for pop-free mic capture and `IOKit` for the optional AB Shutter 3 listener. Windows/Linux coordinators are not supported today.
- **Xcode sideloading required for iPhones:** The app is not on the App Store. Free Apple ID provisioning expires every 7 days (paid Apple Developer accounts last 1 year).
- **Local Wi-Fi dependent:** Phones record locally, so brief Wi-Fi drops won't kill your footage—but slow or congested Wi-Fi increases post-take upload time.
- **Older iPhones heat up:** Continuous 1080p30 recording and Wi-Fi upload can trigger thermal throttling on older devices (such as iPhone 6s or iPhone 7), especially while plugged in or in warm rooms. Keep phones out of direct sun and remove thick cases for long shoots.
- **No live multi-cam video preview grid yet:** The dashboard focuses on reliable status, sync control, and file transfer rather than streaming live video feeds from every phone.
- **Voice cleanup isn't magic:** Physical mic bumps or heavy wind noise still need proper mic placement and a windscreen/deadcat; the software cleanup handles gentle rumble, leveling, and loudness.

---

## Running Tests

```bash
./mcs test
```
Runs automated tests across `protocol`, `coordinator`, `phone-sim`, and `sync-engine`. You can also test the shared Swift capture package independently:
```bash
cd packages/CaptureCore && swift test
```

---

## Troubleshooting

- **iPhone shows "Reconnecting to Mac · Local recording active":** Your recording is **still running safely on the phone**. Make sure the Mac and phone are on the same Wi-Fi network and `./mcs start` is still running.
- **Can't start recording — popup shows a camera error:** Either wait for the overheating phone to cool down, or uncheck/exclude that phone in the dashboard and press Record again (both the UI button and Bluetooth remote respect your selection).
- **No Mac audio input appears / pops on an older recording:** Re-run `./mcs setup` to ensure `apps/coordinator/native/mac_audio_recorder` is compiled. Check `recordings/Master Audio/<session>/timing.jsonl`—it should show `"engine": "coreaudio"`.
- **Changes after pulling updates aren't showing up:** Restart `./mcs start` in Terminal and hard-refresh your browser tab.

---

## Project Layout

```text
multicam-phone-studio/
├── mcs                         # Main CLI (setup, start, doctor, test)
├── apps/
│   ├── coordinator/            # Node/TypeScript coordinator + native Swift Mac helpers
│   │   ├── native/             # mac_audio_recorder.swift, ab_shutter_listener.swift
│   │   └── src/                # Server, audio capture, sync, transfer, verification
│   ├── dashboard/              # React/Vite browser control dashboard
│   └── ios/                    # MultiCam Studio iOS app (iOS 15+, Xcode project)
├── packages/
│   ├── CaptureCore/            # Shared Swift capture, clock sync, and upload package
│   ├── protocol/               # Shared WebSocket/REST message types
│   ├── phone-sim/              # Simulated phone client for testing without hardware
│   └── sync-engine/            # Python sync & verification utilities
└── tools/                      # Diagnostics (doctor.py) and helper scripts
```

---

## Contributing & License

Issues and pull requests are welcome—especially around Windows/Linux audio capture, live preview thumbnails, or automated App Store / TestFlight packaging.

Released under the [MIT License](LICENSE).
