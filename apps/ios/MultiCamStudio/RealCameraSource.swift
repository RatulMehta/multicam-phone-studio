import AVFoundation
import CaptureCore
import CoreImage
import CoreMedia
import CoreMotion
import Foundation
import UIKit
import Vision

/// Real hardware `CameraSource` implementation using `AVCaptureSession` + `AVAssetWriter`
/// (1080p30 H.264, stabilization off, HDR off, 48 kHz mono PCM, 10s movie fragments).
/// Uses the same proven capture configuration validated in Stage 0 (`ProbeRecorder`).
final class RealCameraSource: NSObject, CameraSource, @unchecked Sendable {
    let isSimulated = false

    private let outputRoot: URL
    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "com.multicamstudio.real.session")
    private let videoQueue = DispatchQueue(label: "com.multicamstudio.real.video", qos: .userInteractive)
    private let audioQueue = DispatchQueue(label: "com.multicamstudio.real.audio", qos: .userInteractive)
    private let previewQueue = DispatchQueue(label: "com.multicamstudio.real.preview", qos: .utility)
    private let finalizeQueue = DispatchQueue(label: "com.multicamstudio.real.finalize", qos: .utility)
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private let lock = NSLock()
    private let segmentDurationSeconds: Double = 60.0

    private var videoOutput: AVCaptureVideoDataOutput?
    private var audioOutput: AVCaptureAudioDataOutput?
    private var captureDevice: AVCaptureDevice?
    private var pendingCameraSettings: CameraSettings?
    private var previewCallback: (@Sendable (Data) -> Void)?
    private var motionDetectedCallback: (@Sendable (String) -> Void)?
    private var segmentCompletedCallback: (@Sendable (CompletedSegment) -> Void)?
    private var watchingTakeId: String?
    private var lastMotionCheckTime: CFTimeInterval = 0
    private var isCheckingMotion = false
    private var consecutivePersonFrames = 0
    private var previewEnabled = false
    private var previewOwnsSession = false
    private var lastPreviewTime: CFTimeInterval = 0
    private var isEncodingPreview = false
    private var lastDeviceOrientation: UIDeviceOrientation = .portrait
    private let motionManager = CMMotionManager()
    private let motionQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.multicamstudio.real.motion"
        q.maxConcurrentOperationCount = 1
        return q
    }()
    private var orientationObserver: NSObjectProtocol?
    private var interruptionObserver: NSObjectProtocol?
    private var interruptionEndedObserver: NSObjectProtocol?
    private var assetWriter: AVAssetWriter?
    private var videoInput: AVAssetWriterInput?
    private var audioInput: AVAssetWriterInput?
    private var timingLogger: TimingLogger?

    private var activeTakeId: String?
    private var currentTakeDir: URL?
    private var currentSegmentURL: URL?
    private var currentTimingURL: URL?
    private var markerURL: URL?
    private var bitrateMbps: Int = 12
    private var writerStarted = false
    private var isStopping = false
    private var sessionConfigured = false

    private var segmentIndex: Int = 1
    private var segmentStartPTS: CMTime?
    private var segmentVideoFrames: Int = 0
    private var segmentAudioSamples: Int = 0
    private var allSegmentURLs: [URL] = []

    private var videoFrames: Int = 0
    private var audioSamples: Int = 0
    private var droppedFrames: Int = 0
    private var writerNotReadyCount: Int = 0

    init(outputDirectory: URL) {
        self.outputRoot = outputDirectory
        super.init()
        UIDevice.current.isBatteryMonitoringEnabled = true
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            UIDevice.current.beginGeneratingDeviceOrientationNotifications()
            let current = UIDevice.current.orientation
            if current.isValidInterfaceOrientation {
                self.withLock { self.lastDeviceOrientation = current }
            }
            self.orientationObserver = NotificationCenter.default.addObserver(
                forName: UIDevice.orientationDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self = self, !self.motionManager.isAccelerometerActive else { return }
                let updated = UIDevice.current.orientation
                if updated.isValidInterfaceOrientation {
                    self.withLock { self.lastDeviceOrientation = updated }
                }
            }
        }
        // Track physical gravity so preview orientation follows the phone even
        // when the app UI is locked to portrait or iOS Portrait Orientation Lock is on.
        if motionManager.isAccelerometerAvailable {
            motionManager.accelerometerUpdateInterval = 0.25
            motionManager.startAccelerometerUpdates(to: motionQueue) { [weak self] data, _ in
                guard let self = self, let a = data?.acceleration else { return }
                let ax = a.x
                let ay = a.y
                guard max(abs(ax), abs(ay)) > 0.35 else { return }
                let detected: UIDeviceOrientation
                if abs(ax) > abs(ay) {
                    // Charging port / home button right => negative X gravity => .landscapeLeft
                    detected = ax < 0 ? .landscapeLeft : .landscapeRight
                } else {
                    // Charging port / home button bottom => negative Y gravity => .portrait
                    detected = ay < 0 ? .portrait : .portraitUpsideDown
                }
                self.withLock { self.lastDeviceOrientation = detected }
            }
        }
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVCaptureSession.wasInterruptedNotification,
            object: session,
            queue: nil
        ) { [weak self] note in
            guard let self = self else { return }
            let reasonText: String
            if let raw = note.userInfo?[AVCaptureSessionInterruptionReasonKey] as? Int,
               let reason = AVCaptureSession.InterruptionReason(rawValue: raw) {
                switch reason {
                case .audioDeviceInUseByAnotherClient:
                    reasonText = "phone_call_or_audio_interruption"
                case .videoDeviceNotAvailableInBackground:
                    reasonText = "app_backgrounded"
                case .videoDeviceInUseByAnotherClient:
                    reasonText = "camera_in_use_by_another_app"
                case .videoDeviceNotAvailableWithMultipleForegroundApps:
                    reasonText = "multiple_foreground_apps"
                case .videoDeviceNotAvailableDueToSystemPressure:
                    reasonText = "system_pressure"
                @unknown default:
                    reasonText = "unknown_\(raw)"
                }
            } else {
                reasonText = "unspecified"
            }
            self.withLock {
                self.timingLogger?.log([
                    "event": "camera_interrupted",
                    "reason": reasonText,
                    "uptimeNs": ClockSync.uptimeNs()
                ])
            }
        }
        interruptionEndedObserver = NotificationCenter.default.addObserver(
            forName: AVCaptureSession.interruptionEndedNotification,
            object: session,
            queue: nil
        ) { [weak self] _ in
            guard let self = self else { return }
            let shouldResume = self.withLock { () -> Bool in
                self.timingLogger?.log([
                    "event": "camera_resumed",
                    "uptimeNs": ClockSync.uptimeNs()
                ])
                return self.activeTakeId != nil || self.previewEnabled
            }
            if shouldResume {
                self.sessionQueue.async { [weak self] in
                    guard let self = self else { return }
                    if !self.session.isRunning {
                        self.session.startRunning()
                    }
                }
            }
        }
        try? FileManager.default.createDirectory(at: outputDirectory, withIntermediateDirectories: true)
    }

    deinit {
        motionManager.stopAccelerometerUpdates()
        if let obs = orientationObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        if let obs = interruptionObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        if let obs = interruptionEndedObserver {
            NotificationCenter.default.removeObserver(obs)
        }
    }

    private func currentPreviewOrientation() -> CGImagePropertyOrientation {
        let effective: UIDeviceOrientation = withLock { self.lastDeviceOrientation }
        switch effective {
        case .portrait:
            return .right
        case .portraitUpsideDown:
            return .left
        case .landscapeLeft:
            // Home button / bottom edge on the right: matches rear camera sensor natively.
            return .up
        case .landscapeRight:
            // Home button / bottom edge on the left: rear camera sensor is upside down.
            return .down
        default:
            return .right
        }
    }

    private func withLock<T>(_ body: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }

    private static func mapThermal(_ state: ProcessInfo.ThermalState) -> ThermalLevel {
        switch state {
        case .nominal: return .nominal
        case .fair: return .fair
        case .serious: return .serious
        case .critical: return .critical
        @unknown default: return .nominal
        }
    }

    private static func freeDiskBytes() -> Int64 {
        let home = URL(fileURLWithPath: NSHomeDirectory())
        if let attrs = try? FileManager.default.attributesOfFileSystem(forPath: home.path),
           let num = attrs[.systemFreeSize] as? NSNumber {
            return num.int64Value
        }
        return 0
    }

    func currentHealth() -> DeviceHealthPayload {
        let pct = UIDevice.current.batteryLevel >= 0 ? Int(UIDevice.current.batteryLevel * 100) : 100
        let charging = UIDevice.current.batteryState == .charging || UIDevice.current.batteryState == .full
        let (drops, notReady) = withLock { (droppedFrames, writerNotReadyCount) }
        return DeviceHealthPayload(
            batteryPercent: pct,
            isCharging: charging,
            lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled,
            thermalState: Self.mapThermal(ProcessInfo.processInfo.thermalState),
            freeBytes: Self.freeDiskBytes(),
            droppedFrames: drops,
            writerNotReadyCount: notReady
        )
    }

    func capabilities() -> DeviceCapabilities {
        DeviceCapabilities(
            model: UIDevice.current.model,
            iosVersion: UIDevice.current.systemVersion,
            maxFreeBytes: Self.freeDiskBytes(),
            supportedBitratesMbps: [8, 12],
            isSimulated: false
        )
    }

    func applyCameraSettings(_ settings: CameraSettings) {
        withLock { self.pendingCameraSettings = settings }
        sessionQueue.async { [weak self] in
            guard let self = self, let cam = self.captureDevice else { return }
            self.applyLockedCameraSettings(settings, to: cam)
        }
    }

    func setPreviewCallback(_ callback: (@Sendable (Data) -> Void)?) {
        withLock { self.previewCallback = callback }
    }

    func setMotionDetectedCallback(_ callback: (@Sendable (String) -> Void)?) {
        withLock { self.motionDetectedCallback = callback }
    }

    func setSegmentCompletedCallback(_ callback: (@Sendable (CompletedSegment) -> Void)?) {
        withLock { self.segmentCompletedCallback = callback }
    }

    func startWatching(takeId: String) async throws {
        try await configureSessionIfNeeded()
        withLock {
            self.watchingTakeId = takeId
            self.consecutivePersonFrames = 0
            self.lastMotionCheckTime = 0
            self.isCheckingMotion = false
        }
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            sessionQueue.async {
                if !self.session.isRunning {
                    self.session.startRunning()
                }
                cont.resume()
            }
        }
    }

    func stopWatching() {
        withLock {
            self.watchingTakeId = nil
            self.consecutivePersonFrames = 0
            self.isCheckingMotion = false
        }
    }

    func startPreview() {
        let shouldStart = withLock { () -> Bool in
            if self.activeTakeId != nil { return false }
            self.previewEnabled = true
            return true
        }
        guard shouldStart else { return }
        guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { return }
        Task { [weak self] in
            guard let self = self else { return }
            do {
                try await self.configureSessionIfNeeded()
                let stillEnabled = self.withLock { self.previewEnabled && self.activeTakeId == nil }
                guard stillEnabled else { return }
                self.sessionQueue.async { [weak self] in
                    guard let self = self else { return }
                    let ok = self.withLock { self.previewEnabled && self.activeTakeId == nil }
                    if ok && !self.session.isRunning {
                        self.withLock { self.previewOwnsSession = true }
                        self.session.startRunning()
                    }
                    if let cam = self.captureDevice,
                       let pending = self.withLock({ self.pendingCameraSettings }) {
                        self.applyLockedCameraSettings(pending, to: cam)
                    }
                }
            } catch {
                // Leave preview off if camera session cannot be configured yet
            }
        }
    }

    func stopPreview() {
        let shouldStopSession = withLock { () -> Bool in
            self.previewEnabled = false
            let owns = self.previewOwnsSession && self.activeTakeId == nil
            self.previewOwnsSession = false
            return owns
        }
        guard shouldStopSession else { return }
        sessionQueue.async { [weak self] in
            guard let self = self else { return }
            let active = self.withLock { self.activeTakeId != nil || self.previewEnabled }
            if !active && self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }

    private func applyLockedCameraSettings(_ settings: CameraSettings, to cam: AVCaptureDevice) {
        do {
            try cam.lockForConfiguration()
            defer { cam.unlockForConfiguration() }

            if settings.exposureMode == "manual", cam.isExposureModeSupported(.custom) {
                let rawIso = Float(settings.iso ?? Double(cam.iso))
                let iso = max(cam.activeFormat.minISO, min(cam.activeFormat.maxISO, rawIso))
                let maxSyncDuration = CMTime(value: 1, timescale: 30)
                let minDur = cam.activeFormat.minExposureDuration
                let maxDur = min(cam.activeFormat.maxExposureDuration, maxSyncDuration)
                let targetDur: CMTime
                if let shutterSec = settings.shutterSec, shutterSec > 0 {
                    let requested = CMTime(seconds: shutterSec, preferredTimescale: 1_000_000)
                    targetDur = max(minDur, min(maxDur, requested))
                } else {
                    targetDur = max(minDur, min(maxDur, cam.exposureDuration))
                }
                cam.setExposureModeCustom(duration: targetDur, iso: iso, completionHandler: nil)
            } else {
                if cam.exposureMode != .continuousAutoExposure && cam.isExposureModeSupported(.continuousAutoExposure) {
                    cam.exposureMode = .continuousAutoExposure
                }
                if let bias = settings.exposureBiasEv {
                    let clamped = max(cam.minExposureTargetBias, min(cam.maxExposureTargetBias, Float(bias)))
                    cam.setExposureTargetBias(clamped, completionHandler: nil)
                }
            }

            if settings.focusMode == "locked", cam.isFocusModeSupported(.locked) {
                let pos = Float(max(0.0, min(1.0, settings.lensPosition ?? Double(cam.lensPosition))))
                cam.setFocusModeLocked(lensPosition: pos, completionHandler: nil)
            } else if settings.focusMode == "auto", cam.focusMode != .continuousAutoFocus && cam.isFocusModeSupported(.continuousAutoFocus) {
                cam.focusMode = .continuousAutoFocus
            }

            if settings.whiteBalanceMode == "locked", cam.isWhiteBalanceModeSupported(.locked) {
                if cam.whiteBalanceMode != .locked {
                    cam.whiteBalanceMode = .locked
                }
            } else if settings.whiteBalanceMode == "auto", cam.whiteBalanceMode != .continuousAutoWhiteBalance && cam.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) {
                cam.whiteBalanceMode = .continuousAutoWhiteBalance
            }
        } catch {
            // Keep existing hardware configuration if lock fails
        }
    }

    func prepare(takeId: String, plannedMinutes: Int, bitrateMbps: Int) async throws {
        let health = currentHealth()
        if AVCaptureDevice.authorizationStatus(for: .video) != .authorized {
            throw CameraSourceError.permissionDenied("Camera")
        }
        if AVCaptureDevice.authorizationStatus(for: .audio) != .authorized {
            throw CameraSourceError.permissionDenied("Microphone")
        }
        if health.lowPowerMode { throw CameraSourceError.lowPowerModeEnabled }
        if health.thermalState == .serious || health.thermalState == .critical {
            throw CameraSourceError.thermalTooHigh(health.thermalState)
        }
        if !health.isCharging && health.batteryPercent < 10 {
            throw CameraSourceError.batteryTooLow(health.batteryPercent)
        }
        // Rolling 60-second segments upload & self-clean during recording; require a 500 MB
        // local buffer so multiple segments fit comfortably even if Wi-Fi momentarily drops.
        let requiredBytes: Int64 = 500 * 1024 * 1024
        if health.freeBytes < requiredBytes {
            throw CameraSourceError.insufficientStorage(requiredBytes: requiredBytes, freeBytes: health.freeBytes)
        }

        withLock { self.bitrateMbps = bitrateMbps }
        try await configureSessionIfNeeded()
    }

    func arm(takeId: String) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            sessionQueue.async {
                if !self.session.isRunning {
                    self.session.startRunning()
                }
                if let cam = self.captureDevice,
                   let pending = self.withLock({ self.pendingCameraSettings }) {
                    self.applyLockedCameraSettings(pending, to: cam)
                }
                cont.resume()
            }
        }
    }

    private static func segmentFilename(index: Int) -> String {
        String(format: "seg-%03d.mov", index)
    }

    private func makeSegmentWriter(url: URL, bps: Int) throws -> (AVAssetWriter, AVAssetWriterInput, AVAssetWriterInput) {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        // 10-second fragments so a crash loses seconds, not the whole take (PLAN.md Section 3)
        writer.movieFragmentInterval = CMTime(seconds: 10, preferredTimescale: 600)

        let videoSettings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: 1920,
            AVVideoHeightKey: 1080,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bps,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                AVVideoExpectedSourceFrameRateKey: 30,
                AVVideoMaxKeyFrameIntervalKey: 30
            ]
        ]
        let vInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
        vInput.expectsMediaDataInRealTime = true

        let audioSettings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: 48000,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false
        ]
        let aInput = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
        aInput.expectsMediaDataInRealTime = true

        if writer.canAdd(vInput) { writer.add(vInput) }
        if writer.canAdd(aInput) { writer.add(aInput) }

        guard writer.startWriting() else {
            throw CameraSourceError.internalFailure(writer.error?.localizedDescription ?? "AVAssetWriter failed to start")
        }
        return (writer, vInput, aInput)
    }

    func startRecording(takeId: String) async throws {
        let alreadyActive = withLock { activeTakeId == takeId }
        if alreadyActive { return }

        let takeDir = outputRoot.appendingPathComponent(takeId, isDirectory: true)
        try FileManager.default.createDirectory(at: takeDir, withIntermediateDirectories: true)
        let segURL = takeDir.appendingPathComponent(Self.segmentFilename(index: 1))
        let timingURL = takeDir.appendingPathComponent("timing.jsonl")
        let marker = takeDir.appendingPathComponent(".recording")
        try? Data(takeId.utf8).write(to: marker, options: .atomic)

        let bps = withLock { self.bitrateMbps } * 1_000_000
        let (writer, vInput, aInput) = try makeSegmentWriter(url: segURL, bps: bps)

        let logger = try TimingLogger(url: timingURL, bootId: UUID().uuidString)
        logger.log(["event": "start", "takeId": takeId, "uptimeNs": ClockSync.uptimeNs()])

        withLock {
            self.previewEnabled = false
            self.previewOwnsSession = false
            self.activeTakeId = takeId
            self.currentTakeDir = takeDir
            self.currentSegmentURL = segURL
            self.currentTimingURL = timingURL
            self.markerURL = marker
            self.assetWriter = writer
            self.videoInput = vInput
            self.audioInput = aInput
            self.timingLogger = logger
            self.writerStarted = false
            self.isStopping = false
            self.segmentIndex = 1
            self.segmentStartPTS = nil
            self.segmentVideoFrames = 0
            self.segmentAudioSamples = 0
            self.allSegmentURLs = [segURL]
            self.videoFrames = 0
            self.audioSamples = 0
            self.droppedFrames = 0
            self.writerNotReadyCount = 0
        }
    }

    func stopRecording(takeId: String) async throws -> RecordedTakeArtifact {
        let state = withLock { () -> (AVAssetWriter?, AVAssetWriterInput?, AVAssetWriterInput?, URL?, URL?, URL?, TimingLogger?, Int, Int, Int, Int, Int, Int, Int, (@Sendable (CompletedSegment) -> Void)?) in
            self.isStopping = true
            let s = (
                assetWriter, videoInput, audioInput, currentSegmentURL, currentTimingURL, markerURL,
                timingLogger, videoFrames, audioSamples, droppedFrames, writerNotReadyCount,
                segmentIndex, segmentVideoFrames, segmentAudioSamples, segmentCompletedCallback
            )
            self.activeTakeId = nil
            self.assetWriter = nil
            self.videoInput = nil
            self.audioInput = nil
            self.timingLogger = nil
            self.segmentStartPTS = nil
            return s
        }

        guard let writer = state.0, let segURL = state.3, let timingURL = state.4 else {
            throw CameraSourceError.internalFailure("No active writer for take \(takeId)")
        }

        state.1?.markAsFinished()
        state.2?.markAsFinished()

        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            writer.finishWriting {
                cont.resume()
            }
        }

        let size = (try? FileManager.default.attributesOfItem(atPath: segURL.path)[.size] as? NSNumber)?.int64Value ?? 0
        state.6?.log([
            "event": "segment_closed",
            "segmentIndex": state.11,
            "filename": segURL.lastPathComponent,
            "sizeBytes": size,
            "videoFrames": state.12,
            "audioSamples": state.13,
            "isFinal": true,
            "uptimeNs": ClockSync.uptimeNs()
        ])
        state.6?.log([
            "event": "summary",
            "segments": state.11,
            "videoFrames": state.7,
            "audioSamples": state.8,
            "droppedFrames": state.9,
            "writerNotReady": state.10
        ])
        state.6?.close()

        if let marker = state.5 {
            try? FileManager.default.removeItem(at: marker)
        }

        state.14?(CompletedSegment(
            takeId: takeId,
            segmentIndex: state.11,
            segmentURL: segURL,
            totalSizeBytes: size,
            videoFrames: state.12,
            audioSamples: state.13,
            isFinal: true
        ))

        return RecordedTakeArtifact(
            takeId: takeId,
            segmentURL: segURL,
            timingURL: timingURL,
            totalSizeBytes: size,
            videoFrames: state.7,
            audioSamples: state.8,
            droppedFrames: state.9,
            writerNotReadyCount: state.10
        )
    }

    private func configureSessionIfNeeded() async throws {
        if withLock({ sessionConfigured }) { return }
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            sessionQueue.async {
                self.session.beginConfiguration()
                self.session.sessionPreset = .hd1920x1080

                guard let cam = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
                      let vIn = try? AVCaptureDeviceInput(device: cam),
                      self.session.canAddInput(vIn) else {
                    self.session.commitConfiguration()
                    cont.resume(throwing: CameraSourceError.internalFailure("Back camera unavailable"))
                    return
                }
                self.session.addInput(vIn)

                // Pick a 1920x1080 420v 30fps format (matching verified ProbeRecorder.swift)
                let candidates = cam.formats.filter { fmt in
                    let dims = CMVideoFormatDescriptionGetDimensions(fmt.formatDescription)
                    let subType = CMFormatDescriptionGetMediaSubType(fmt.formatDescription)
                    let supports30 = fmt.videoSupportedFrameRateRanges.contains { $0.minFrameRate <= 30.0 && $0.maxFrameRate >= 30.0 }
                    return dims.width == 1920 && dims.height == 1080 &&
                        subType == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange && supports30
                }
                guard let chosenFormat = candidates.first(where: { $0.supportedColorSpaces.contains(.sRGB) }) ?? candidates.first else {
                    self.session.commitConfiguration()
                    cont.resume(throwing: CameraSourceError.internalFailure("No 1920x1080 420v 30fps format found"))
                    return
                }

                // Lock 30 fps & turn off HDR/auto-FPS/stabilization (PLAN.md Section 3)
                do {
                    try cam.lockForConfiguration()
                    defer { cam.unlockForConfiguration() }
                    cam.activeFormat = chosenFormat
                    cam.automaticallyAdjustsVideoHDREnabled = false
                    if cam.activeFormat.isVideoHDRSupported {
                        cam.isVideoHDREnabled = false
                    }
                    if chosenFormat.supportedColorSpaces.contains(.sRGB) {
                        cam.activeColorSpace = .sRGB
                    }
                    let frameDuration = CMTime(value: 1, timescale: 30)
                    cam.activeVideoMinFrameDuration = frameDuration
                    cam.activeVideoMaxFrameDuration = frameDuration
                } catch {
                    self.session.commitConfiguration()
                    cont.resume(throwing: CameraSourceError.internalFailure("Camera lock failed: \(error.localizedDescription)"))
                    return
                }

                if let mic = AVCaptureDevice.default(for: .audio),
                   let aIn = try? AVCaptureDeviceInput(device: mic),
                   self.session.canAddInput(aIn) {
                    self.session.addInput(aIn)
                }

                let vOut = AVCaptureVideoDataOutput()
                vOut.alwaysDiscardsLateVideoFrames = false
                vOut.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
                vOut.setSampleBufferDelegate(self, queue: self.videoQueue)
                if self.session.canAddOutput(vOut) {
                    self.session.addOutput(vOut)
                    if let conn = vOut.connection(with: .video), conn.isVideoStabilizationSupported {
                        conn.preferredVideoStabilizationMode = .off
                    }
                }
                self.videoOutput = vOut

                let aOut = AVCaptureAudioDataOutput()
                aOut.setSampleBufferDelegate(self, queue: self.audioQueue)
                if self.session.canAddOutput(aOut) {
                    self.session.addOutput(aOut)
                }
                self.audioOutput = aOut

                self.session.commitConfiguration()
                self.captureDevice = cam
                if let pending = self.withLock({ self.pendingCameraSettings }) {
                    self.applyLockedCameraSettings(pending, to: cam)
                }
                self.withLock { self.sessionConfigured = true }
                cont.resume()
            }
        }
    }
}

extension RealCameraSource: AVCaptureVideoDataOutputSampleBufferDelegate, AVCaptureAudioDataOutputSampleBufferDelegate {
    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        if output == videoOutput {
            // Lightweight on-device person-in-frame detection while in WATCHING mode
            let watchInfo = withLock { () -> (String?, (@Sendable (String) -> Void)?, Bool) in
                guard let takeId = self.watchingTakeId,
                      self.activeTakeId == nil,
                      !self.isCheckingMotion,
                      let cb = self.motionDetectedCallback else {
                    return (nil, nil, false)
                }
                let now = CACurrentMediaTime()
                guard now - self.lastMotionCheckTime >= 0.25 else {
                    return (nil, nil, false)
                }
                self.lastMotionCheckTime = now
                self.isCheckingMotion = true
                return (takeId, cb, true)
            }
            if watchInfo.2, let takeId = watchInfo.0, let cb = watchInfo.1,
               let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) {
                let orientation = currentPreviewOrientation()
                previewQueue.async { [weak self] in
                    guard let self = self else { return }
                    defer {
                        self.withLock { self.isCheckingMotion = false }
                    }
                    let req = VNDetectHumanRectanglesRequest()
                    if #available(iOS 15.0, *) {
                        req.upperBodyOnly = true
                    }
                    let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: orientation, options: [:])
                    try? handler.perform([req])
                    let detected = (req.results ?? []).contains { $0.confidence >= 0.45 }
                    let shouldFire = self.withLock { () -> Bool in
                        guard self.watchingTakeId == takeId else { return false }
                        if detected {
                            self.watchingTakeId = nil
                            self.consecutivePersonFrames = 0
                            return true
                        }
                        return false
                    }
                    if shouldFire {
                        cb(takeId)
                    }
                }
            }

            let previewInfo = withLock { () -> ((@Sendable (Data) -> Void)?, Bool) in
                guard self.previewEnabled,
                      self.activeTakeId == nil,
                      !self.isEncodingPreview,
                      let cb = self.previewCallback else {
                    return (nil, false)
                }
                let now = CACurrentMediaTime()
                guard now - self.lastPreviewTime >= 0.3 else {
                    return (nil, false)
                }
                self.lastPreviewTime = now
                self.isEncodingPreview = true
                return (cb, true)
            }
            if previewInfo.1, let cb = previewInfo.0, let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) {
                let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
                let orientation = currentPreviewOrientation()
                previewQueue.async { [weak self] in
                    defer {
                        self?.withLock { self?.isEncodingPreview = false }
                    }
                    guard let self = self else { return }
                    let oriented = ciImage.oriented(orientation)
                    let extent = oriented.extent
                    let maxDim = max(extent.width, extent.height)
                    guard maxDim > 0 else { return }
                    let targetMaxDimension: CGFloat = 480.0
                    let scale = targetMaxDimension / maxDim
                    let scaled = oriented.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
                    guard let cgImage = self.ciContext.createCGImage(scaled, from: scaled.extent) else { return }
                    guard let jpeg = UIImage(cgImage: cgImage).jpegData(compressionQuality: 0.5) else { return }
                    cb(jpeg)
                }
            } else if previewInfo.1 {
                withLock { self.isEncodingPreview = false }
            }
        }

        var (writer, vInput, aInput, started, stopping) = withLock { (assetWriter, videoInput, audioInput, writerStarted, isStopping) }
        guard let activeWriter = writer, !stopping else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if !started {
            if output == videoOutput {
                activeWriter.startSession(atSourceTime: pts)
                withLock {
                    self.writerStarted = true
                    self.segmentStartPTS = pts
                }
            } else {
                return
            }
        }

        // Seamless frame-boundary segment rotation on the serial videoQueue.
        if output == videoOutput {
            let rotateInfo = withLock { () -> (Bool, URL?, String?, Int, Int) in
                guard !self.isStopping,
                      let takeDir = self.currentTakeDir,
                      let takeId = self.activeTakeId,
                      let segStart = self.segmentStartPTS else {
                    return (false, nil, nil, 0, 0)
                }
                let elapsed = CMTimeGetSeconds(CMTimeSubtract(pts, segStart))
                if elapsed >= self.segmentDurationSeconds {
                    return (true, takeDir, takeId, self.segmentIndex + 1, self.bitrateMbps * 1_000_000)
                }
                return (false, nil, nil, 0, 0)
            }
            if rotateInfo.0, let takeDir = rotateInfo.1, let takeId = rotateInfo.2 {
                let nextIndex = rotateInfo.3
                let nextURL = takeDir.appendingPathComponent(Self.segmentFilename(index: nextIndex))
                do {
                    let (nextWriter, nextVInput, nextAInput) = try makeSegmentWriter(url: nextURL, bps: rotateInfo.4)
                    nextWriter.startSession(atSourceTime: pts)

                    let closed = withLock { () -> (AVAssetWriter?, AVAssetWriterInput?, AVAssetWriterInput?, URL?, Int, Int, Int, TimingLogger?, (@Sendable (CompletedSegment) -> Void)?) in
                        let c = (
                            self.assetWriter, self.videoInput, self.audioInput,
                            self.currentSegmentURL, self.segmentIndex,
                            self.segmentVideoFrames, self.segmentAudioSamples,
                            self.timingLogger, self.segmentCompletedCallback
                        )
                        self.assetWriter = nextWriter
                        self.videoInput = nextVInput
                        self.audioInput = nextAInput
                        self.currentSegmentURL = nextURL
                        self.segmentIndex = nextIndex
                        self.segmentStartPTS = pts
                        self.segmentVideoFrames = 0
                        self.segmentAudioSamples = 0
                        self.allSegmentURLs.append(nextURL)
                        self.writerStarted = true
                        return c
                    }

                    writer = nextWriter
                    vInput = nextVInput
                    aInput = nextAInput

                    if let oldWriter = closed.0, let oldURL = closed.3 {
                        finalizeQueue.async {
                            closed.1?.markAsFinished()
                            closed.2?.markAsFinished()
                            let sem = DispatchSemaphore(value: 0)
                            oldWriter.finishWriting {
                                sem.signal()
                            }
                            sem.wait()
                            let size = (try? FileManager.default.attributesOfItem(atPath: oldURL.path)[.size] as? NSNumber)?.int64Value ?? 0
                            closed.7?.log([
                                "event": "segment_closed",
                                "segmentIndex": closed.4,
                                "filename": oldURL.lastPathComponent,
                                "sizeBytes": size,
                                "videoFrames": closed.5,
                                "audioSamples": closed.6,
                                "isFinal": false,
                                "uptimeNs": ClockSync.uptimeNs()
                            ])
                            closed.8?(CompletedSegment(
                                takeId: takeId,
                                segmentIndex: closed.4,
                                segmentURL: oldURL,
                                totalSizeBytes: size,
                                videoFrames: closed.5,
                                audioSamples: closed.6,
                                isFinal: false
                            ))
                        }
                    }
                } catch {
                    withLock {
                        self.timingLogger?.log([
                            "event": "segment_rotate_failed",
                            "nextIndex": nextIndex,
                            "error": error.localizedDescription,
                            "uptimeNs": ClockSync.uptimeNs()
                        ])
                    }
                }
            }
        }

        if output == videoOutput, let vInput = vInput {
            if vInput.isReadyForMoreMediaData {
                if vInput.append(sampleBuffer) {
                    withLock {
                        self.videoFrames += 1
                        self.segmentVideoFrames += 1
                    }
                }
            } else {
                withLock { self.writerNotReadyCount += 1 }
            }
        } else if output == audioOutput, let aInput = aInput {
            if aInput.isReadyForMoreMediaData {
                if aInput.append(sampleBuffer) {
                    let count = CMSampleBufferGetNumSamples(sampleBuffer)
                    withLock {
                        self.audioSamples += count
                        self.segmentAudioSamples += count
                    }
                }
            }
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didDrop sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        withLock { self.droppedFrames += 1 }
    }
}
