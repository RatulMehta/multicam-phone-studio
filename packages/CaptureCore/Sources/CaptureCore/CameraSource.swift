import Foundation

public struct CompletedSegment: Equatable, Sendable {
    public let takeId: String
    public let segmentIndex: Int
    public let segmentURL: URL
    public let totalSizeBytes: Int64
    public let videoFrames: Int
    public let audioSamples: Int
    public let isFinal: Bool

    public init(
        takeId: String,
        segmentIndex: Int,
        segmentURL: URL,
        totalSizeBytes: Int64,
        videoFrames: Int,
        audioSamples: Int,
        isFinal: Bool
    ) {
        self.takeId = takeId
        self.segmentIndex = segmentIndex
        self.segmentURL = segmentURL
        self.totalSizeBytes = totalSizeBytes
        self.videoFrames = videoFrames
        self.audioSamples = audioSamples
        self.isFinal = isFinal
    }
}

public struct RecordedTakeArtifact: Equatable, Sendable {
    public let takeId: String
    public let segmentURL: URL
    public let timingURL: URL
    public let totalSizeBytes: Int64
    public let videoFrames: Int
    public let audioSamples: Int
    public let droppedFrames: Int
    public let writerNotReadyCount: Int

    public init(
        takeId: String,
        segmentURL: URL,
        timingURL: URL,
        totalSizeBytes: Int64,
        videoFrames: Int,
        audioSamples: Int,
        droppedFrames: Int = 0,
        writerNotReadyCount: Int = 0
    ) {
        self.takeId = takeId
        self.segmentURL = segmentURL
        self.timingURL = timingURL
        self.totalSizeBytes = totalSizeBytes
        self.videoFrames = videoFrames
        self.audioSamples = audioSamples
        self.droppedFrames = droppedFrames
        self.writerNotReadyCount = writerNotReadyCount
    }
}

public enum CameraSourceError: Error, LocalizedError, Equatable {
    case permissionDenied(String)
    case insufficientStorage(requiredBytes: Int64, freeBytes: Int64)
    case thermalTooHigh(ThermalLevel)
    case batteryTooLow(Int)
    case lowPowerModeEnabled
    case notPrepared
    case alreadyRecording(String)
    case internalFailure(String)

    public var errorDescription: String? {
        switch self {
        case .permissionDenied(let p): return "Permission denied: \(p)"
        case .insufficientStorage(let req, let free):
            return "Insufficient storage: need \(req / (1024 * 1024)) MB, have \(free / (1024 * 1024)) MB"
        case .thermalTooHigh(let level): return "Phone is too hot (\(level.rawValue)) — wait for cool-down"
        case .batteryTooLow(let pct): return "Battery is \(pct)% — charge to at least 10% or plug in"
        case .lowPowerModeEnabled: return "Low Power Mode is enabled — turn it off before recording"
        case .notPrepared: return "Camera source is not prepared"
        case .alreadyRecording(let id): return "Already recording take \(id)"
        case .internalFailure(let msg): return msg
        }
    }
}

public struct CameraSettings: Codable, Equatable, Sendable {
    public let exposureBiasEv: Double?
    public let exposureMode: String?
    public let iso: Double?
    public let shutterSec: Double?
    public let focusMode: String?
    public let lensPosition: Double?
    public let whiteBalanceMode: String?

    public init(
        exposureBiasEv: Double? = nil,
        exposureMode: String? = nil,
        iso: Double? = nil,
        shutterSec: Double? = nil,
        focusMode: String? = nil,
        lensPosition: Double? = nil,
        whiteBalanceMode: String? = nil
    ) {
        self.exposureBiasEv = exposureBiasEv
        self.exposureMode = exposureMode
        self.iso = iso
        self.shutterSec = shutterSec
        self.focusMode = focusMode
        self.lensPosition = lensPosition
        self.whiteBalanceMode = whiteBalanceMode
    }
}

/// Abstract camera pipeline (PLAN.md Section 5.3).
/// Allows testing the full app and protocol lifecycle on iOS Simulator & macOS via `SyntheticCameraSource`.
public protocol CameraSource: AnyObject, Sendable {
    var isSimulated: Bool { get }
    func currentHealth() -> DeviceHealthPayload
    func capabilities() -> DeviceCapabilities
    func applyCameraSettings(_ settings: CameraSettings)
    func setPreviewCallback(_ callback: (@Sendable (Data) -> Void)?)
    func setMotionDetectedCallback(_ callback: (@Sendable (String) -> Void)?)
    func setSegmentCompletedCallback(_ callback: (@Sendable (CompletedSegment) -> Void)?)
    func startPreview()
    func stopPreview()
    func startWatching(takeId: String) async throws
    func stopWatching()
    func prepare(takeId: String, plannedMinutes: Int, bitrateMbps: Int) async throws
    func arm(takeId: String) async throws
    func startRecording(takeId: String) async throws
    func stopRecording(takeId: String) async throws -> RecordedTakeArtifact
}

public extension CameraSource {
    func applyCameraSettings(_ settings: CameraSettings) {}
    func setPreviewCallback(_ callback: (@Sendable (Data) -> Void)?) {}
    func setMotionDetectedCallback(_ callback: (@Sendable (String) -> Void)?) {}
    func setSegmentCompletedCallback(_ callback: (@Sendable (CompletedSegment) -> Void)?) {}
    func startPreview() {}
    func stopPreview() {}
    func startWatching(takeId: String) async throws {}
    func stopWatching() {}
}

/// Generates deterministic timecode frames, sync chirps metadata, and timing logs without real camera hardware.
public final class SyntheticCameraSource: CameraSource, @unchecked Sendable {
    public let isSimulated = true
    private let lock = NSLock()
    private let outputDir: URL
    private var activeTakeId: String?
    private var preparedTakeId: String?
    private var armedTakeId: String?
    private var startUptimeNs: UInt64 = 0
    private var injectedHealth: DeviceHealthPayload
    private var injectPrepareFailure: CameraSourceError?
    private var injectStartFailure: CameraSourceError?

    public init(
        outputDirectory: URL,
        health: DeviceHealthPayload = DeviceHealthPayload(
            batteryPercent: 95,
            isCharging: true,
            lowPowerMode: false,
            thermalState: .nominal,
            freeBytes: 20 * 1024 * 1024 * 1024
        )
    ) {
        self.outputDir = outputDirectory
        self.injectedHealth = health
        try? FileManager.default.createDirectory(at: outputDirectory, withIntermediateDirectories: true)
    }

    public func setHealth(_ health: DeviceHealthPayload) {
        lock.lock()
        defer { lock.unlock() }
        injectedHealth = health
    }

    public func setFaults(prepareFailure: CameraSourceError? = nil, startFailure: CameraSourceError? = nil) {
        lock.lock()
        defer { lock.unlock() }
        injectPrepareFailure = prepareFailure
        injectStartFailure = startFailure
    }

    public func currentHealth() -> DeviceHealthPayload {
        lock.lock()
        defer { lock.unlock() }
        return injectedHealth
    }

    public func capabilities() -> DeviceCapabilities {
        let h = currentHealth()
        return DeviceCapabilities(
            model: "SyntheticSimulatorCamera",
            iosVersion: "simulator",
            maxFreeBytes: h.freeBytes,
            supportedBitratesMbps: [8, 12],
            isSimulated: true
        )
    }

    public func prepare(takeId: String, plannedMinutes: Int, bitrateMbps: Int) async throws {
        let (fault, health) = withLock { (injectPrepareFailure, injectedHealth) }

        if let fault = fault { throw fault }
        if health.lowPowerMode { throw CameraSourceError.lowPowerModeEnabled }
        if health.thermalState == .serious || health.thermalState == .critical {
            throw CameraSourceError.thermalTooHigh(health.thermalState)
        }
        if !health.isCharging && health.batteryPercent < 10 {
            throw CameraSourceError.batteryTooLow(health.batteryPercent)
        }
        // Estimate take size + 250 MB reserve (owner-approved testing threshold)
        let bytesPerSec = Int64(bitrateMbps * 1_000_000 / 8) + 96_000
        let requiredBytes = bytesPerSec * Int64(plannedMinutes * 60) + (250 * 1024 * 1024)
        if health.freeBytes < requiredBytes {
            throw CameraSourceError.insufficientStorage(requiredBytes: requiredBytes, freeBytes: health.freeBytes)
        }

        withLock { preparedTakeId = takeId }
    }

    public func arm(takeId: String) async throws {
        try withLock {
            guard preparedTakeId == takeId else { throw CameraSourceError.notPrepared }
            armedTakeId = takeId
        }
    }

    public func startRecording(takeId: String) async throws {
        try withLock {
            if let fault = injectStartFailure { throw fault }
            if activeTakeId == takeId { return } // Idempotent
            if let existing = activeTakeId, existing != takeId {
                throw CameraSourceError.alreadyRecording(existing)
            }
            activeTakeId = takeId
            startUptimeNs = ClockSync.uptimeNs()
            // Write crash-recovery marker just like real recorder
            let marker = outputDir.appendingPathComponent("\(takeId).recording")
            try? Data(takeId.utf8).write(to: marker, options: .atomic)
        }
    }

    private func withLock<T>(_ body: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }

    public func stopRecording(takeId: String) async throws -> RecordedTakeArtifact {
        let started: UInt64 = try withLock {
            guard activeTakeId == takeId else {
                throw CameraSourceError.internalFailure("Take \(takeId) is not actively recording")
            }
            let s = startUptimeNs
            activeTakeId = nil
            armedTakeId = nil
            preparedTakeId = nil
            return s
        }

        let elapsedNs = ClockSync.uptimeNs() &- started
        let elapsedSec = max(0.1, Double(elapsedNs) / 1_000_000_000.0)
        let videoFrames = max(1, Int(elapsedSec * 30.0))
        let audioSamples = max(1, Int(elapsedSec * 48_000.0))

        let takeDir = outputDir.appendingPathComponent(takeId, isDirectory: true)
        try FileManager.default.createDirectory(at: takeDir, withIntermediateDirectories: true)

        let segURL = takeDir.appendingPathComponent("seg-001.mov")
        let timingURL = takeDir.appendingPathComponent("timing.jsonl")

        var syntheticPayload = "MCS-SYNTH-TIMECODE take=\(takeId) frames=\(videoFrames) samples=\(audioSamples)\n"
        for i in 0..<min(videoFrames, 60) {
            syntheticPayload += String(format: "TC %04d 00:00:%02d:%02d\n", i, i / 30, i % 30)
        }
        let segData = Data(syntheticPayload.utf8)
        try segData.write(to: segURL, options: .atomic)

        var timingLines: [String] = []
        timingLines.append("{\"event\":\"start\",\"takeId\":\"\(takeId)\",\"uptimeNs\":\(started)}")
        timingLines.append("{\"event\":\"summary\",\"videoFrames\":\(videoFrames),\"audioSamples\":\(audioSamples),\"droppedFrames\":0,\"writerNotReady\":0}")
        try timingLines.joined(separator: "\n").data(using: .utf8)!.write(to: timingURL, options: .atomic)

        let marker = outputDir.appendingPathComponent("\(takeId).recording")
        try? FileManager.default.removeItem(at: marker)

        return RecordedTakeArtifact(
            takeId: takeId,
            segmentURL: segURL,
            timingURL: timingURL,
            totalSizeBytes: Int64(segData.count),
            videoFrames: videoFrames,
            audioSamples: audioSamples,
            droppedFrames: 0,
            writerNotReadyCount: 0
        )
    }
}
