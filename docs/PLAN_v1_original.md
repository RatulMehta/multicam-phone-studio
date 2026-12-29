# MultiCam Studio — Execution Plan

**Status:** Ready for Phase 0 feasibility testing  
**Host:** Mac  
**Initial devices:** iPhone 6s, iPhone 7 and iPhone 13  
**Reported OS versions in supplied screenshots:** iOS 15.8.3, 15.8.7 and 26.6.1 respectively  
**Target recording length:** 30 minutes to 2 hours  
**MVP interface:** Minimal functional dashboard; visual polish deferred

## 1. Objective

Build a local-network multicamera recording system in which a Mac coordinates multiple phones. Each phone independently records its own video and microphone audio to local storage. The Mac provides device pairing, readiness checks, a single coordinated start/stop workflow, file transfer, integrity verification and synchronization analysis.

The first milestone is not a polished studio application. It is proof that the available iPhones can record reliable, complete media for up to two hours and that the resulting audio and video can be aligned with measured, documented accuracy.

Do not promise zero-millisecond synchronization. Separate consumer devices have independent clocks, camera pipelines, audio clocks and scheduling delays. The engineering objective is to measure those differences, correct them where justified, report residual error and flag sessions that do not meet the agreed tolerance.

Initial acceptance targets, subject to physical-device testing:
- Corrected audio alignment: 20 ms or better at calibration points.
- Corrected video alignment: within one 30 fps frame (33.3 ms) at calibration points.
- No silent recording failures.
- Three repeatable two-hour sessions with complete, verified originals and synchronization reports.

These are targets, not guaranteed hardware capabilities. If testing cannot meet them consistently, document the measured result and consider external timecode or synchronization hardware.

## 2. Scope

### Included in the MVP
- Mac-hosted local coordinator and browser dashboard.
- Native iOS capture application.
- Dynamic device registration; no hard-coded three-camera limit.
- QR-based initial pairing and local network discovery.
- Device capability, storage, battery and thermal status where available.
- Every phone records its own audio and video locally.
- One Mac action prepares and schedules all selected phones.
- Phones continue local recording during temporary Wi-Fi loss.
- Transfer of finalized originals to the Mac.
- SHA-256 integrity verification.
- Audio/video synchronization analysis and a report.
- Non-destructive aligned derivatives; original files remain unchanged.
- Simple session library and export.

### Deferred
- Live multiview video on the Mac.
- Cloud services or remote internet control.
- AI editing, automatic shot selection and colour grading.
- Android capture implementation (keep the protocol platform-neutral).
- Advanced interface styling.
- Automatic audio mixing.
- Guarantee of frame-accurate synchronization across arbitrary consumer devices.
- Reliance on the pictured Bluetooth accessory for timing.

## 3. Known devices and discovery

The supplied screenshots show:

| Device | Reported OS | Reported model |
|---|---|---|
| iPhone 6s | iOS 15.8.3 | iPhone 6s |
| iPhone 7 | iOS 15.8.7 | iPhone 7 |
| iPhone 13 | iOS 26.6.1 | iPhone 13 |

Reconfirm these details directly on each phone before implementation. At runtime, collect exact model identifier, OS version/build, app version, available storage, supported camera formats, frame rates, codecs, microphone route, battery/charging state and thermal state.

The pictured Bluetooth accessory has separate iOS and Android camera buttons. Its exact make, model and behaviour are unknown. It may be a Bluetooth HID shutter/volume-button remote; do not assume it is an audio interface or precision sync device. Test it separately and keep it out of the critical recording path until its behaviour is verified.

Inventory checklist:
- [ ] Reconfirm model and OS build on each phone.
- [ ] Record available storage and battery condition.
- [ ] Enumerate rear-camera formats and 1080p/30 support.
- [ ] Test built-in microphone capture without the accessory.
- [ ] Test with the Bluetooth accessory connected and disconnected.
- [ ] Determine whether its buttons produce shutter or volume events.
- [ ] Record findings in docs/DEVICE_TEST_MATRIX.md.

## 4. Recommended architecture

### Mac coordinator
- Node.js + TypeScript local service.
- Minimal React + TypeScript dashboard.
- SQLite for devices, sessions, recordings, test runs and sync results.
- WebSocket for commands, acknowledgements and health/status.
- HTTP endpoint for authenticated media upload.
- Local filesystem as the source of truth for original media.
- Separate synchronization worker for timestamp and waveform analysis.

### iOS capture client
- Native Swift application with a small SwiftUI interface.
- AVFoundation for camera and microphone capture.
- Local recording to app storage.
- Network communication with the Mac, using an API proven compatible with the oldest supported iOS version.
- No dependency on continuous network connectivity during capture.
- Keep the capture app foregrounded during recording; do not assume iOS permits unrestricted background camera capture.

### Shared protocol
- Versioned JSON messages.
- Persistent device UUIDs and Mac-generated session IDs.
- Capability negotiation at connection time.
- Explicit state machine and error codes.
- No iOS-specific camera APIs exposed to the coordinator.
- Design the protocol so an Android client can be added later.

### Suggested project structure

~~~text
multicam-studio/
  README.md
  PLAN.md
  docs/
    ARCHITECTURE.md
    DEVICE_TEST_MATRIX.md
    CAPTURE_SPEC.md
    SYNC_SPEC.md
    TEST_PLAN.md
    DECISIONS.md
  apps/
    mac-dashboard/
    mac-coordinator/
    ios-capture/
  packages/
    protocol/
    session-model/
    sync-engine/
  test-assets/
    calibration/
    sample-recordings/
  recordings/     (runtime media; exclude from source control)
~~~

### Local network and security
- Mac and phones join the same trusted Wi-Fi network.
- Advertise the coordinator through Bonjour/mDNS where supported; provide a manual local-address fallback.
- QR pairing contains coordinator address, short-lived one-time token and protocol version.
- Issue a per-device credential after pairing.
- Bind services to the local network interface, not the public internet.
- Validate message schemas and reject incompatible protocol versions.
- Authenticate uploads and write to a temporary file before finalization.
- Do not expose the Mac's general filesystem to phones.

## 5. Capture specification

### Initial common profile

| Setting | Initial choice |
|---|---|
| Resolution | 1920 × 1080 |
| Frame rate | 30 fps |
| Video codec | H.264 |
| Container | MOV |
| Audio | Enabled on every phone |
| Audio sample rate | Prefer 48 kHz if supported; record actual value |
| Audio codec | Record actual capture format; AAC acceptable for delivery |
| Orientation | Set and lock before arming |
| Session duration | 30, 60 and 120 minute test stages |
| Capture location | Local app storage |

This is a target common profile, not an assumption. Query each device's actual formats at runtime. If a device cannot support the selected profile, use an explicitly approved common fallback or block the session. Never silently mix incompatible settings. Defer 4K until reliability is proven.

### Capture implementation spike

Compare two approaches on the oldest supported iOS version:

1. AVCaptureMovieFileOutput: simpler movie-file recording with audio/video. Use if it provides sufficient timing and interruption diagnostics.
2. AVCaptureVideoDataOutput and AVCaptureAudioDataOutput feeding AVAssetWriter: greater control over sample buffers and presentation timestamps, but more implementation complexity and risk on older hardware.

Choose based on physical-device evidence. AVAssetWriter does not synchronize separate phones by itself.

### iOS lifecycle requirements
- Keep the capture application foregrounded while recording unless a supported and tested background mode is established.
- Disable the app idle timer during capture.
- Clearly tell the user to keep the app open.
- Handle calls, audio route changes, camera interruptions, app suspension, low storage, thermal pressure and force-quit.
- Never show Recording if the capture session or writer has failed.
- Log every interruption and finalization result.
- Prefer reliable power for long sessions, while testing heat during charging.
- Show elapsed time and capture health on the phone.

### Network resilience
The phone is the authoritative recorder during capture. Wi-Fi is for control and status, not the media capture path. If Wi-Fi drops:
- Continue local capture if the camera pipeline remains healthy.
- Queue events locally.
- Reconnect and send queued events.
- Do not stop or restart capture merely because the Mac is unavailable.
- The Mac must show that connection is lost and local capture may still be running, rather than falsely claiming success.

## 6. Synchronization strategy

This is the highest-risk subsystem. A scheduled start command reduces gross start differences but does not guarantee aligned media. Network delay, app scheduling, camera startup, sensor clocks and audio hardware introduce different delays. Devices can drift during a two-hour take.

### Clock estimation
Implement an NTP-style exchange:
1. Mac sends timestamp T1.
2. Phone receives at T2.
3. Phone replies at T3.
4. Mac receives at T4.
5. Estimate round-trip delay and clock offset.
6. Repeat multiple times; retain all samples and prefer low-delay measurements.

Use monotonic clocks for elapsed time wherever possible. Record the clock domain for every timestamp. Never compare unrelated clock domains without a measured mapping. Wall-clock time is supplementary metadata only.

### Physical calibration
Use a sharp, audible and visible clapper/slate event:
- At the beginning of the take.
- At the end.
- At intervals of approximately 15–30 minutes during two-hour validation.
- Keep the event audible to all microphones and visible to all cameras where practical.
- Avoid clipping and excessive room echo.

A tone from the Mac speaker can be an additional reference, but distance and room acoustics cause different arrival times. A physical clap provides a sharp transient and a visible event. If not all cameras see it, audio correlation may still help, but video alignment must be assessed separately.

### Alignment analysis
For every recording:
- Extract audio without modifying the original.
- Detect calibration transients and calculate sample positions.
- Estimate pairwise audio offsets.
- Compare start, intermediate and end events to estimate drift.
- Inspect correlation confidence and ambiguity.
- Analyze visible clapper frames and video presentation timestamps.
- Store raw measurements, applied corrections, residual error and confidence.

Cross-correlation is a measurement aid, not an infallible answer. Noise, echo, clipping and automatic gain/noise processing can make results ambiguous. Flag uncertain matches for manual review.

### Drift correction
- Keep originals immutable.
- Constant offset: shift the track on the master timeline.
- Measured linear drift: apply a documented time correction to a derivative only.
- Nonlinear drift, dropped samples or dropped frames: do not conceal with one global adjustment; flag and investigate.
- Video correction must be timestamp-aware; any frame duplication, dropping or retiming must be documented.
- Preserve each phone's audio as a separate track. Do not automatically mix all microphones.

Every report must show median and worst-case residual error, drift estimate, confidence, method and any manual intervention.

### Acceptance targets
- Corrected audio residual: ≤20 ms at calibration points.
- Corrected video residual: ≤1 frame at 30 fps (33.3 ms) at calibration points.
- Drift between calibration intervals is measured and corrected or explicitly flagged.
- Low-confidence analysis is REVIEW, never PASS.

These are test targets, not guarantees. If they cannot be achieved consistently, document actual performance and consider external timecode or synchronization hardware. Zero-millisecond error cannot be promised.

## 7. Device protocol and state machine

Registration fields:
- deviceId, displayName and camera label
- platform, model identifier, OS version/build
- app version and protocol version
- supported formats, frame rates and codecs
- selected profile and actual profile
- microphone/audio route and sample rate
- available storage
- battery/charging and thermal state where available
- last heartbeat and connection state

Messages:
- DEVICE_REGISTER
- DEVICE_CAPABILITIES
- CLOCK_SYNC_REQUEST / CLOCK_SYNC_RESPONSE
- SESSION_PREPARE
- SESSION_READY / SESSION_NOT_READY
- RECORD_ARM
- RECORD_START_SCHEDULED
- RECORDING_STARTED
- RECORDING_HEALTH
- RECORD_STOP
- RECORD_FINALIZED
- RECORD_FAILED
- UPLOAD_REQUEST / UPLOAD_PROGRESS / UPLOAD_COMPLETE
- SESSION_ABORT
- DEVICE_HEARTBEAT

Every message includes protocolVersion, messageId, relevant deviceId and sessionId, sentAt, and expiry/validity where appropriate. Commands should be idempotent: duplicate start messages must not create duplicate recordings.

State progression:
DISCONNECTED → PAIRED → CONNECTED → PREPARING → READY → ARMED → RECORDING → FINALIZING → RECORDED → UPLOADING → VERIFIED.

Explicit failure states:
PERMISSION_REQUIRED, STORAGE_INSUFFICIENT, UNSUPPORTED_PROFILE, CAMERA_UNAVAILABLE, MICROPHONE_UNAVAILABLE, THERMAL_WARNING, RECORDING_INTERRUPTED, WRITER_FAILED, TRANSFER_FAILED and SYNC_REVIEW_REQUIRED.

A session is complete only when expected devices have finalized, files are verified, and synchronization analysis is complete or explicitly marked for review.

## 8. Minimal Mac dashboard

Do not spend time on visual polish. Build only the operational and diagnostic functions.

### Devices
- List paired phones and labels.
- Show connection, battery, storage, OS, app version and capabilities.
- QR pairing and rename.
- Camera/microphone readiness test.
- Clear error reasons.

### New session
- Project/session name.
- Select cameras.
- Select common profile.
- Show actual supported profile for each device.
- Require every selected device to be READY before arming.
- Estimate required storage.

### Recording
- Large Start and Stop controls.
- Countdown and elapsed time.
- Per-camera recording, health and connection state.
- Thermal, storage and interruption warnings.
- Clear indication when network is lost but local capture may continue.
- No live video grid.

### Results
- Per-device original file, duration, size and checksum.
- Upload progress.
- Audio/video sync measurements.
- PASS / REVIEW / FAIL with reasons.
- Export aligned media and report.

Plain tables, status text and a simple timeline are sufficient.

## 9. File management and storage

Suggested session structure:

~~~text
recordings/
  YYYY-MM-DD_Project_SessionID/
    originals/
      CAM-001/
        camera_original.mov
        device_metadata.json
        capture_events.jsonl
      CAM-002/
      CAM-003/
    sync/
      clock_measurements.json
      calibration_events.json
      sync_report.json
      sync_manifest.json
    derivatives/
      aligned/
      exports/
    logs/
      coordinator.log
      session_events.jsonl
~~~

Transfer requirements:
- Upload only after local file finalization.
- Use authenticated, resumable/chunked uploads.
- Write to a temporary file, then atomically finalize.
- Calculate SHA-256 on phone if feasible and independently on Mac; compare.
- Retain phone originals until Mac verification succeeds and user permits deletion.
- Retry safely after interruption.
- Upload accepted is not equivalent to file verified.

At an illustrative 12 Mbps video bitrate, budget approximately 5.4 GB per camera per hour before audio/container overhead. Two hours: 3 cameras ≈32.4 GB; 4 ≈43.2 GB; 6 ≈64.8 GB; 8 ≈86.4 GB. Actual bitrate varies. Calculate estimates from the selected/observed profile and reserve headroom for temporary files and exports.

## 10. Development phases and gates

### Phase 0 — Inventory and feasibility
1. Reconfirm model and OS build.
2. Create a minimal native iOS project with a deployment target compatible with the oldest required phone.
3. Verify camera and microphone permissions.
4. Enumerate formats and select common 1080p/30 H.264 if available.
5. Record video and audio locally.
6. Inspect duration, streams, frame rate, dropped frames, timestamps and file integrity.
7. Run 10-minute, 30-minute and 120-minute tests on each phone.
8. Repeat while charging and with Bluetooth accessory connected/disconnected.
9. Test thermal behaviour and interruptions.

**Gate 0:** Do not build multicamera coordination until all three phones produce complete, usable local recordings at an agreed common profile, or limitations are explicitly accepted.

Deliverables: device test matrix, capture prototype, sample test clips, feasibility decision.

### Phase 1 — Single-device capture reliability
Implement permissions, local storage preflight, capture state machine, metadata, interruption/error logging, phone timer and health display. Verify original file playback and A/V integrity.

**Gate 1:** One device completes a two-hour capture with no unexplained interruption, missing audio or incomplete diagnostics.

### Phase 2 — Mac coordinator and pairing
Create Node coordinator, SQLite schema, minimal dashboard, QR pairing, discovery, versioned protocol and heartbeat. Test three devices and add a fourth without code changes.

**Gate 2:** Devices register, reconnect and report accurate state.

### Phase 3 — Multi-device scheduled recording
Implement clock measurement, prepare/readiness handshake, future start, capture event reporting, stop/finalize and local recording during Wi-Fi loss.

**Gate 3:** Three devices record the same scene, finalize valid files and provide measured start spread. Do not yet claim final sync accuracy.

### Phase 4 — Transfer and integrity
Implement authenticated resumable upload, retries, checksums, session folders and media inspection.

**Gate 4:** Every original is safely archived and passes integrity verification.

### Phase 5 — Synchronization measurement and correction
Implement calibration event detection, audio waveform correlation, drift estimation, video clapper analysis, confidence reporting, manual review and non-destructive aligned derivatives.

**Gate 5:** Repeated tests meet agreed tolerances or a measured limitation and hardware requirement is documented.

### Phase 6 — End-to-end validation
Run at least three separate two-hour sessions with all three phones:
1. Normal operation.
2. Deliberate temporary Wi-Fi interruption.
3. Bluetooth accessory connected and realistic household conditions.

Also test adding a fourth phone if available.

**Gate 6:** Each session has complete originals, verified transfers, separate audio tracks, measured sync reports and no silent failures.

### Phase 7 — Iteration
Only after Gate 6: improve dashboard styling, add presets, add Android client, evaluate external microphones, Bluetooth remote support, editing integrations and optional live preview.

## 11. Detailed test plan

Every run records session/device IDs, exact model and OS build, app build, profile requested and actual, battery/charging, free storage, room conditions, calibration events, interruptions, checksums, duration, stream inspection and sync results.

### Compatibility
- Permission denied then granted.
- App relaunch.
- Unsupported capture profile.
- Camera already in use.
- Microphone permission unavailable.
- Accessory connected/disconnected.
- Low storage.
- Exact device and OS discovery.

### Capture
- 10-minute smoke test.
- 30-minute test.
- 60-minute test.
- 120-minute test.
- Foreground/awake operation.
- Charging versus battery.
- Thermal state.
- Continuous audio capture.
- Frame rate and dropped-frame inspection.
- Normal finalization.
- Interruption and force-quit detection.

### Network
- Normal Wi-Fi.
- Coordinator unreachable.
- One phone Wi-Fi disabled while recording.
- Wi-Fi restored during recording.
- Mac coordinator restarted after capture starts.
- Upload interrupted and resumed.
- Device reconnect without duplicate session or recording.

### Synchronization
- All cameras see the same clapper.
- All microphones capture the same clap/tone.
- Start, intermediate and end calibration events.
- Phones at different distances.
- Quiet room and normal ambient noise.
- Pairwise audio alignment.
- Visible clapper frame alignment.
- Drift measured over 30, 60 and 120 minutes.
- Non-destructive correction.
- Low-confidence detection flagged for review.

### Failure injection
- Phone storage exhausted.
- Thermal pressure.
- Incoming call/audio interruption.
- App backgrounded or terminated.
- Writer finalization failure.
- Mac disk low.
- Checksum mismatch.
- One camera fails while others continue.
- Stop with one phone disconnected.

Test categories:
- PASS: meets threshold with inspected evidence.
- REVIEW: media exists but measurement is ambiguous or outside target.
- FAIL: missing/corrupt media, missing audio, silent failure or materially exceeded tolerance.
- NOT RUN: no evidence yet.

Never mark PASS based only on dashboard status. Inspect actual media and measurements.

## 12. Diagnostics

Capture logs must include timestamp and clock domain, device/session/message IDs, state transitions, capture start/stop/finalize events, interruptions, selected and actual format, sample/frame counts and timestamp ranges where available, thermal/storage warnings, network events, upload bytes/checksums, calibration detections, correlation confidence, offsets, drift and residual error.

Do not log recorded audio/video or sensitive personal content. Keep diagnostic metadata separate from media.

## 13. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Old iOS/API compatibility | Build and test oldest-device spike first |
| Camera lifecycle interruptions | Keep app foregrounded; detect and report interruptions |
| Independent device clocks | Clock estimation plus physical/audio calibration |
| Audio clock drift | Multiple calibration points and measured correction |
| Acoustic propagation differences | Central calibration source; record setup and uncertainty |
| Automatic audio processing | Robust transients, retain originals, confidence scoring |
| Thermal pressure | Conservative profile and long-duration tests |
| Storage exhaustion | Preflight and ongoing monitoring |
| Wi-Fi loss | Local recording independent of network |
| Transfer corruption | Resumable upload and SHA-256 verification |
| Bluetooth accessory ambiguity | Identify and test separately; not in critical path |

## 14. Decisions to record

Record each decision, date, rationale and evidence in docs/DECISIONS.md.

Initial decisions:
1. Mac is coordinator and archive host.
2. Phones record locally; Wi-Fi is not in the capture data path.
3. Every phone records its own audio.
4. No live Mac preview in MVP.
5. Minimal dashboard; visual polish deferred.
6. Initial target profile is 1080p/30 H.264 plus audio, subject to capability tests.
7. Originals are immutable; synchronization creates derivatives.
8. Calibration uses visible/audible physical events, repeated during long tests.
9. No zero-millisecond synchronization promise.
10. Android is a later client using the same versioned protocol.

Open decisions:
- Exact iOS deployment target after build on oldest phone.
- MovieFileOutput versus sample-buffer/AVAssetWriter capture path.
- Calibration procedure and physical reference.
- Bluetooth accessory's actual HID behaviour.
- Whether audio ≤20 ms and video ≤1 frame targets are achievable.

## 15. Definition of done

The first release is complete only when:
- All three phones pass capture feasibility.
- Mac pairs and identifies each phone.
- Dashboard blocks recording when a selected device is not ready.
- One Mac action schedules recording across selected devices.
- Each phone records its own audio and video locally.
- Temporary Wi-Fi loss does not silently terminate local capture.
- Originals transfer and pass checksum verification.
- Sync report includes offsets, drift, confidence and residual error.
- Aligned outputs preserve separate audio and never overwrite originals.
- Three separate two-hour end-to-end sessions have been inspected and documented.
- Failures are visible and diagnosable.

**First task: Phase 0.** Prove the oldest iPhone can produce a valid two-hour audio/video file at the common profile. Then prove the other phones. Only then build multi-device orchestration.
