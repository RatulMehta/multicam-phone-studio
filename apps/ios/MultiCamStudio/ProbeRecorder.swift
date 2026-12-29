import Foundation
import AVFoundation
import CoreMedia
import UIKit

struct ProbeTakeSummary: Identifiable {
    let id: String
    let folderURL: URL
    let videoURL: URL
    let timingURL: URL
    let status: String
    let fileSizeBytes: Int64
    let durationSec: Double
    let isPlayable: Bool
}

struct ProbeFormatReport {
    var ok: Bool = false
    var deviceName: String = "—"
    var dimensions: String = "—"
    var pixelFormat: String = "—"
    var fpsRange: String = "—"
    var hdrEnabled: Bool = false
    var colorSpace: String = "—"
    var stabilization: String = "—"
    var audioRoute: String = "—"
    var audioSampleRate: Double = 0
    var audioChannels: Int = 0
    var mismatchReason: String?
}

final class ProbeRecorder: NSObject, ObservableObject {
    @Published var isRecording = false
    @Published var isConfigured = false
    @Published var statusMessage = "Idle"
    @Published var formatReport = ProbeFormatReport()
    @Published var videoFramesWritten: Int64 = 0
    @Published var audioSamplesWritten: Int64 = 0
    @Published var droppedFrames: Int64 = 0
    @Published var writerNotReadyCount: Int64 = 0
    @Published var currentFileBytes: Int64 = 0
    @Published var elapsedSeconds: Double = 0
    @Published var healthAlert: String?
    @Published var takes: [ProbeTakeSummary] = []
    @Published var thermalState: String = BootInfo.thermalLabel(ProcessInfo.processInfo.thermalState)
    @Published var batteryLevel: Float = -1
    @Published var batteryState: String = "unknown"
    @Published var freeDiskBytes: Int64 = BootInfo.freeDiskBytes()

    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "com.multicamstudio.session")
    private let videoQueue = DispatchQueue(label: "com.multicamstudio.video", qos: .userInteractive)
    private let audioQueue = DispatchQueue(label: "com.multicamstudio.audio", qos: .userInteractive)

    private var videoOutput: AVCaptureVideoDataOutput?
    private var audioOutput: AVCaptureAudioDataOutput?
    private var assetWriter: AVAssetWriter?
    private var videoInput: AVAssetWriterInput?
    private var audioInput: AVAssetWriterInput?
    private var timingLogger: TimingLogger?
    private var currentTakeDir: URL?
    private var currentVideoURL: URL?
    private var markerURL: URL?

    private var writerStarted = false
    private var isStopping = false
    private var firstVideoPTS: CMTime = .invalid
    private var firstVideoHostTime: Double = 0
    private var lastVideoHostTime: Double = 0
    private var firstAudioHostTime: Double = 0
    private var lastAudioHostTime: Double = 0
    private var videoFramesCounter: Int64 = 0
    private var audioSamplesCounter: Int64 = 0
    private var droppedFramesCounter: Int64 = 0
    private var writerNotReadyCounter: Int64 = 0
    private var lastVideoFramesSnapshot: Int64 = 0
    private var lastAudioSamplesSnapshot: Int64 = 0
    private var lastFileBytesSnapshot: Int64 = 0
    private var lastProgressTime: Date = Date()
    private var startWallDate: Date?
    private var healthTimer: Timer?
    private var bitrateMbps: Int = 12
    private var autoStopTimer: Timer?
    private var crashTimer: Timer?
    private var bgTask: UIBackgroundTaskIdentifier = .invalid
    private var captureClock: CMClock?

    private var takesRoot: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        return docs.appendingPathComponent("probe-takes", isDirectory: true)
    }

    func dumpDiagnosticStatus(extra: [String: Any] = [:]) {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        var payload: [String: Any] = [
            "timestamp": ISO8601DateFormatter().string(from: Date()),
            "launchArgs": ProcessInfo.processInfo.arguments,
            "cameraAuth": AVCaptureDevice.authorizationStatus(for: .video).rawValue,
            "micAuth": AVCaptureDevice.authorizationStatus(for: .audio).rawValue,
            "statusMessage": statusMessage,
            "isConfigured": isConfigured,
            "isRecording": isRecording,
            "formatOk": formatReport.ok,
            "deviceName": formatReport.deviceName,
            "dimensions": formatReport.dimensions,
            "pixelFormat": formatReport.pixelFormat,
            "fpsRange": formatReport.fpsRange,
            "hdrEnabled": formatReport.hdrEnabled,
            "colorSpace": formatReport.colorSpace,
            "stabilization": formatReport.stabilization,
            "audioRoute": formatReport.audioRoute,
            "audioSampleRate": formatReport.audioSampleRate,
            "audioChannels": formatReport.audioChannels,
            "mismatchReason": formatReport.mismatchReason ?? "",
            "healthAlert": healthAlert ?? "",
            "videoFramesWritten": videoFramesWritten,
            "audioSamplesWritten": audioSamplesWritten,
            "droppedFrames": droppedFrames,
            "writerNotReadyCount": writerNotReadyCount,
            "idleTimerDisabled": UIApplication.shared.isIdleTimerDisabled,
        ]
        for (k, v) in extra { payload[k] = v }
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: .prettyPrinted) {
            try? data.write(to: docs.appendingPathComponent("probe-last-status.json"))
        }
    }

    override init() {
        super.init()
        UIDevice.current.isBatteryMonitoringEnabled = true
        updateDeviceVitals()
        try? FileManager.default.createDirectory(at: takesRoot, withIntermediateDirectories: true)
        scanTakesAndRecover()
        registerNotifications()
    }

    private func registerNotifications() {
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(handleThermalChange), name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
        nc.addObserver(self, selector: #selector(handleDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(handleCaptureInterrupted(_:)), name: .AVCaptureSessionWasInterrupted, object: session)
        nc.addObserver(self, selector: #selector(handleCaptureError(_:)), name: .AVCaptureSessionRuntimeError, object: session)
    }

    @objc private func handleThermalChange() {
        DispatchQueue.main.async {
            self.thermalState = BootInfo.thermalLabel(ProcessInfo.processInfo.thermalState)
        }
        timingLogger?.log(["event": "thermal_change", "thermalState": BootInfo.thermalLabel(ProcessInfo.processInfo.thermalState)])
    }

    @objc private func handleDidEnterBackground() {
        guard isRecording else { return }
        beginBgTask()
        timingLogger?.log(["event": "app_did_enter_background"])
        stopRecording(reason: "backgrounded")
    }

    @objc private func handleCaptureInterrupted(_ note: Notification) {
        guard isRecording else { return }
        let reasonVal = (note.userInfo?[AVCaptureSessionInterruptionReasonKey] as? Int) ?? -1
        beginBgTask()
        timingLogger?.log(["event": "session_interrupted", "reasonCode": reasonVal])
        stopRecording(reason: "interrupted_\(reasonVal)")
    }

    @objc private func handleCaptureError(_ note: Notification) {
        let err = (note.userInfo?[AVCaptureSessionErrorKey] as? Error)?.localizedDescription ?? "unknown"
        timingLogger?.log(["event": "session_runtime_error", "error": err])
        DispatchQueue.main.async {
            self.healthAlert = "Capture error: \(err)"
        }
    }

    private func beginBgTask() {
        if bgTask == .invalid {
            bgTask = UIApplication.shared.beginBackgroundTask(withName: "FinishProbeRecording") { [weak self] in
                self?.endBgTask()
            }
        }
    }

    private func endBgTask() {
        if bgTask != .invalid {
            UIApplication.shared.endBackgroundTask(bgTask)
            bgTask = .invalid
        }
    }

    func updateDeviceVitals() {
        thermalState = BootInfo.thermalLabel(ProcessInfo.processInfo.thermalState)
        batteryLevel = UIDevice.current.batteryLevel
        switch UIDevice.current.batteryState {
        case .charging: batteryState = "charging"
        case .full: batteryState = "full"
        case .unplugged: batteryState = "unplugged"
        case .unknown: batteryState = "unknown"
        @unknown default: batteryState = "unknown"
        }
        freeDiskBytes = BootInfo.freeDiskBytes()
    }

    func requestPermissionsAndConfigure(bitrateMbps: Int = 12, completion: @escaping (Bool) -> Void) {
        self.bitrateMbps = bitrateMbps
        AVCaptureDevice.requestAccess(for: .video) { vidOK in
            guard vidOK else {
                DispatchQueue.main.async {
                    self.statusMessage = "Camera permission denied"
                    self.dumpDiagnosticStatus(extra: ["phase": "camera_denied"])
                    completion(false)
                }
                return
            }
            AVCaptureDevice.requestAccess(for: .audio) { audOK in
                guard audOK else {
                    DispatchQueue.main.async {
                        self.statusMessage = "Microphone permission denied"
                        self.dumpDiagnosticStatus(extra: ["phase": "mic_denied"])
                        completion(false)
                    }
                    return
                }
                self.sessionQueue.async {
                    let ok = self.configureSession()
                    DispatchQueue.main.async {
                        self.isConfigured = ok
                        self.dumpDiagnosticStatus(extra: ["phase": "post_configure"])
                        completion(ok)
                    }
                }
            }
        }
    }

    private func configureAudioSession() -> (ok: Bool, route: String, rate: Double, channels: Int, err: String?) {
        let avs = AVAudioSession.sharedInstance()
        var step = "init"
        do {
            step = "setCategory"
            try avs.setCategory(.playAndRecord, mode: .videoRecording, options: [])
            step = "setPreferredSampleRate"
            try avs.setPreferredSampleRate(48_000)
            if #available(iOS 14.5, *) {
                step = "setPrefersNoInterruptionsFromSystemAlerts"
                try? avs.setPrefersNoInterruptionsFromSystemAlerts(true)
            }
            if let builtIn = avs.availableInputs?.first(where: { $0.portType == .builtInMic }) {
                step = "setPreferredInput"
                try avs.setPreferredInput(builtIn)
            }
            step = "setActive"
            try avs.setActive(true)
            if avs.inputNumberOfChannels != 1 && avs.maximumInputNumberOfChannels >= 1 {
                step = "setPreferredInputNumberOfChannels"
                try? avs.setPreferredInputNumberOfChannels(1)
            }
            let actualRate = avs.sampleRate
            let actualCh = avs.inputNumberOfChannels
            let route = avs.currentRoute.inputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",")
            let rateOK = abs(actualRate - 48_000) < 1.0
            let isBuiltIn = avs.currentRoute.inputs.contains(where: { $0.portType == .builtInMic })
            if !rateOK || !isBuiltIn {
                return (false, route, actualRate, actualCh, "Audio mismatch: rate=\(actualRate) ch=\(actualCh) route=\(route)")
            }
            return (true, route, actualRate, actualCh, nil)
        } catch {
            return (false, "error", 0, 0, "Audio session error at \(step): \(error.localizedDescription)")
        }
    }

    private func configureSession() -> Bool {
        var report = ProbeFormatReport()
        // Section 6.2: MUST disable auto audio session config BEFORE adding mic input
        session.automaticallyConfiguresApplicationAudioSession = false
        session.automaticallyConfiguresCaptureDeviceForWideColor = false

        let audioCheck = configureAudioSession()
        report.audioRoute = audioCheck.route
        report.audioSampleRate = audioCheck.rate
        report.audioChannels = audioCheck.channels
        if !audioCheck.ok {
            report.mismatchReason = audioCheck.err
            DispatchQueue.main.async {
                self.formatReport = report
                self.statusMessage = audioCheck.err ?? "Audio mismatch"
            }
            return false
        }

        session.beginConfiguration()
        for input in session.inputs { session.removeInput(input) }
        for output in session.outputs { session.removeOutput(output) }

        guard let videoDevice = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) else {
            session.commitConfiguration()
            report.mismatchReason = "Rear wide camera not found"
            DispatchQueue.main.async {
                self.formatReport = report
                self.statusMessage = report.mismatchReason ?? "Camera error"
            }
            return false
        }
        report.deviceName = videoDevice.localizedName

        // Explicit format search: 1920x1080, 420v (8-bit video range), supports 30 fps
        let targetPixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        let candidates = videoDevice.formats.filter { fmt in
            let desc = fmt.formatDescription
            let dims = CMVideoFormatDescriptionGetDimensions(desc)
            let mediaSub = CMFormatDescriptionGetMediaSubType(desc)
            let supports30 = fmt.videoSupportedFrameRateRanges.contains { r in
                r.minFrameRate <= 30.0 && r.maxFrameRate >= 30.0
            }
            return dims.width == 1920 && dims.height == 1080 && mediaSub == targetPixelFormat && supports30
        }
        // Prefer sRGB-capable, non-HDR / standard format
        guard let chosenFormat = candidates.first(where: { $0.supportedColorSpaces.contains(.sRGB) }) ?? candidates.first else {
            session.commitConfiguration()
            report.mismatchReason = "No 1920x1080 420v 30fps format found"
            DispatchQueue.main.async {
                self.formatReport = report
                self.statusMessage = report.mismatchReason ?? "Format mismatch"
            }
            return false
        }

        do {
            try videoDevice.lockForConfiguration()
            videoDevice.activeFormat = chosenFormat
            videoDevice.automaticallyAdjustsVideoHDREnabled = false
            if videoDevice.activeFormat.isVideoHDRSupported {
                videoDevice.isVideoHDREnabled = false
            }
            if chosenFormat.supportedColorSpaces.contains(.sRGB) {
                videoDevice.activeColorSpace = .sRGB
            }
            let frameDuration = CMTime(value: 1, timescale: 30)
            videoDevice.activeVideoMinFrameDuration = frameDuration
            videoDevice.activeVideoMaxFrameDuration = frameDuration
            if videoDevice.isLowLightBoostEnabled {
                videoDevice.automaticallyEnablesLowLightBoostWhenAvailable = false
            }
            videoDevice.unlockForConfiguration()
        } catch {
            session.commitConfiguration()
            report.mismatchReason = "Camera lock failed: \(error.localizedDescription)"
            DispatchQueue.main.async {
                self.formatReport = report
                self.statusMessage = report.mismatchReason ?? "Config error"
            }
            return false
        }

        guard let videoInputDev = try? AVCaptureDeviceInput(device: videoDevice), session.canAddInput(videoInputDev) else {
            session.commitConfiguration()
            report.mismatchReason = "Cannot add video input"
            DispatchQueue.main.async {
                self.formatReport = report
                self.statusMessage = report.mismatchReason ?? "Input error"
            }
            return false
        }
        session.addInput(videoInputDev)

        guard let audioDevice = AVCaptureDevice.default(for: .audio),
              let audioInputDev = try? AVCaptureDeviceInput(device: audioDevice),
              session.canAddInput(audioInputDev) else {
            session.commitConfiguration()
            report.mismatchReason = "Cannot add microphone input"
            DispatchQueue.main.async {
                self.formatReport = report
                self.statusMessage = report.mismatchReason ?? "Audio input error"
            }
            return false
        }
        session.addInput(audioInputDev)

        let vOut = AVCaptureVideoDataOutput()
        vOut.alwaysDiscardsLateVideoFrames = false
        vOut.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: targetPixelFormat]
        vOut.setSampleBufferDelegate(self, queue: videoQueue)
        guard session.canAddOutput(vOut) else {
            session.commitConfiguration()
            report.mismatchReason = "Cannot add video output"
            DispatchQueue.main.async { self.formatReport = report }
            return false
        }
        session.addOutput(vOut)
        if let vConn = vOut.connection(with: .video) {
            if vConn.isVideoStabilizationSupported {
                vConn.preferredVideoStabilizationMode = .off
                report.stabilization = "\(vConn.activeVideoStabilizationMode.rawValue)"
            } else {
                report.stabilization = "unsupported(off)"
            }
            if vConn.isVideoOrientationSupported {
                vConn.videoOrientation = .landscapeRight
            }
        }

        let aOut = AVCaptureAudioDataOutput()
        aOut.setSampleBufferDelegate(self, queue: audioQueue)
        guard session.canAddOutput(aOut) else {
            session.commitConfiguration()
            report.mismatchReason = "Cannot add audio output"
            DispatchQueue.main.async { self.formatReport = report }
            return false
        }
        session.addOutput(aOut)
        session.commitConfiguration()

        // Read back actual configured values
        let activeDesc = videoDevice.activeFormat.formatDescription
        let dims = CMVideoFormatDescriptionGetDimensions(activeDesc)
        let sub = CMFormatDescriptionGetMediaSubType(activeDesc)
        let subStr = fourCC(sub)
        report.dimensions = "\(dims.width)x\(dims.height)"
        report.pixelFormat = subStr
        let minFPS = 1.0 / videoDevice.activeVideoMaxFrameDuration.seconds
        let maxFPS = 1.0 / videoDevice.activeVideoMinFrameDuration.seconds
        report.fpsRange = String(format: "%.2f–%.2f", minFPS, maxFPS)
        report.hdrEnabled = videoDevice.isVideoHDREnabled
        report.colorSpace = videoDevice.activeColorSpace == .sRGB ? "sRGB" : "\(videoDevice.activeColorSpace.rawValue)"

        if #available(iOS 15.4, *) {
            captureClock = session.synchronizationClock
        } else {
            captureClock = session.masterClock
        }

        let ok = dims.width == 1920 && dims.height == 1080 && sub == targetPixelFormat && !report.hdrEnabled && abs(minFPS - 30.0) < 0.2 && abs(maxFPS - 30.0) < 0.2
        report.ok = ok
        if !ok {
            report.mismatchReason = "Readback mismatch: \(report.dimensions) \(subStr) HDR=\(report.hdrEnabled) fps=\(report.fpsRange)"
        }

        videoOutput = vOut
        audioOutput = aOut
        DispatchQueue.main.async {
            self.formatReport = report
            self.statusMessage = ok ? "Ready (format verified)" : (report.mismatchReason ?? "Format mismatch")
        }
        return ok
    }

    func startRecording(durationSeconds: Double? = nil, crashAfterSeconds: Double? = nil) {
        guard !isRecording else { return }
        if !isConfigured {
            requestPermissionsAndConfigure(bitrateMbps: bitrateMbps) { ok in
                if ok { self.startRecording(durationSeconds: durationSeconds, crashAfterSeconds: crashAfterSeconds) }
            }
            return
        }

        sessionQueue.async {
            let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
            let takeId = "probe-\(stamp)"
            let takeDir = self.takesRoot.appendingPathComponent(takeId, isDirectory: true)
            let videoURL = takeDir.appendingPathComponent("seg-001.mov")
            let timingURL = takeDir.appendingPathComponent("timing.jsonl")
            let markerURL = takeDir.appendingPathComponent(".recording")
            do {
                try FileManager.default.createDirectory(at: takeDir, withIntermediateDirectories: true)
                try Data("recording".utf8).write(to: markerURL)
                let logger = try TimingLogger(url: timingURL, bootId: BootInfo.bootIdentifier())
                self.timingLogger = logger

                let writer = try AVAssetWriter(outputURL: videoURL, fileType: .mov)
                writer.movieFragmentInterval = CMTime(seconds: 10, preferredTimescale: 600)

                let vSettings: [String: Any] = [
                    AVVideoCodecKey: AVVideoCodecType.h264,
                    AVVideoWidthKey: 1920,
                    AVVideoHeightKey: 1080,
                    AVVideoCompressionPropertiesKey: [
                        AVVideoAverageBitRateKey: self.bitrateMbps * 1_000_000,
                        AVVideoExpectedSourceFrameRateKey: 30,
                        AVVideoMaxKeyFrameIntervalKey: 30,
                        AVVideoMaxKeyFrameIntervalDurationKey: 1.0,
                        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                        AVVideoAllowFrameReorderingKey: false,
                    ],
                    AVVideoColorPropertiesKey: [
                        AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
                        AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
                        AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
                    ],
                ]
                let vIn = AVAssetWriterInput(mediaType: .video, outputSettings: vSettings)
                vIn.expectsMediaDataInRealTime = true
                guard writer.canAdd(vIn) else {
                    throw NSError(domain: "MultiCamProbe", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot add video writer input"])
                }
                writer.add(vIn)

                let aSettings: [String: Any] = [
                    AVFormatIDKey: kAudioFormatLinearPCM,
                    AVSampleRateKey: 48_000,
                    AVNumberOfChannelsKey: 1,
                    AVLinearPCMBitDepthKey: 16,
                    AVLinearPCMIsBigEndianKey: false,
                    AVLinearPCMIsFloatKey: false,
                    AVLinearPCMIsNonInterleaved: false,
                ]
                let aIn = AVAssetWriterInput(mediaType: .audio, outputSettings: aSettings)
                aIn.expectsMediaDataInRealTime = true
                guard writer.canAdd(aIn) else {
                    throw NSError(domain: "MultiCamProbe", code: 2, userInfo: [NSLocalizedDescriptionKey: "Cannot add audio writer input"])
                }
                writer.add(aIn)

                self.currentTakeDir = takeDir
                self.currentVideoURL = videoURL
                self.markerURL = markerURL
                self.assetWriter = writer
                self.videoInput = vIn
                self.audioInput = aIn
                self.writerStarted = false
                self.isStopping = false
                self.firstVideoPTS = .invalid
                self.firstVideoHostTime = 0
                self.lastVideoHostTime = 0
                self.firstAudioHostTime = 0
                self.lastAudioHostTime = 0
                self.videoFramesCounter = 0
                self.audioSamplesCounter = 0
                self.droppedFramesCounter = 0
                self.writerNotReadyCounter = 0
                self.lastVideoFramesSnapshot = 0
                self.lastAudioSamplesSnapshot = 0
                self.lastFileBytesSnapshot = 0
                self.lastProgressTime = Date()
                self.startWallDate = Date()

                // Pre-warm AVAssetWriter before starting capture session to avoid startup OutOfBuffers drops on A9
                writer.startWriting()

                logger.log([
                    "event": "take_start",
                    "takeId": takeId,
                    "bitrateMbps": self.bitrateMbps,
                    "dimensions": self.formatReport.dimensions,
                    "pixelFormat": self.formatReport.pixelFormat,
                    "fpsRange": self.formatReport.fpsRange,
                    "audioRoute": self.formatReport.audioRoute,
                    "audioSampleRate": self.formatReport.audioSampleRate,
                    "hdrEnabled": self.formatReport.hdrEnabled,
                    "colorSpace": self.formatReport.colorSpace,
                    "stabilization": self.formatReport.stabilization,
                    "idleTimerDisabled": true,
                    "model": UIDevice.current.model,
                    "systemVersion": UIDevice.current.systemVersion,
                    "deviceName": UIDevice.current.name,
                ])

                DispatchQueue.main.async {
                    UIApplication.shared.isIdleTimerDisabled = true
                    self.videoFramesWritten = 0
                    self.audioSamplesWritten = 0
                    self.droppedFrames = 0
                    self.writerNotReadyCount = 0
                    self.currentFileBytes = 0
                    self.elapsedSeconds = 0
                    self.healthAlert = nil
                    self.isRecording = true
                    self.statusMessage = "Recording \(takeId)"
                    self.startHealthTimer()
                    if let d = durationSeconds, d > 0 {
                        self.autoStopTimer = Timer.scheduledTimer(withTimeInterval: d, repeats: false) { [weak self] _ in
                            self?.stopRecording(reason: "duration_reached")
                        }
                    }
                    if let c = crashAfterSeconds, c > 0 {
                        self.crashTimer = Timer.scheduledTimer(withTimeInterval: c, repeats: false) { [weak self] _ in
                            self?.timingLogger?.log(["event": "debug_intentional_crash"])
                            self?.timingLogger?.flush()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                                fatalError("MultiCamStudio debug crash test (--probe-crash-after)")
                            }
                        }
                    }
                }

                if !self.session.isRunning {
                    self.session.startRunning()
                }
            } catch {
                DispatchQueue.main.async {
                    self.statusMessage = "Start failed: \(error.localizedDescription)"
                }
            }
        }
    }

    func stopRecording(reason: String = "manual") {
        sessionQueue.async {
            guard !self.isStopping, self.assetWriter != nil else { return }
            self.isStopping = true
            DispatchQueue.main.async {
                self.healthTimer?.invalidate()
                self.healthTimer = nil
                self.autoStopTimer?.invalidate()
                self.autoStopTimer = nil
                self.crashTimer?.invalidate()
                self.crashTimer = nil
                self.statusMessage = "Finalizing (\(reason))..."
            }

            if self.session.isRunning {
                self.session.stopRunning()
            }

            guard let writer = self.assetWriter else {
                self.endBgTask()
                return
            }
            let takeDir = self.currentTakeDir
            let marker = self.markerURL
            let logger = self.timingLogger
            let videoURL = self.currentVideoURL

            let finalizeBlock = {
                let statusStr: String
                if writer.status == .completed {
                    statusStr = "RECORDED"
                } else {
                    let errCode = (writer.error as NSError?)?.code ?? -1
                    statusStr = errCode == -11847 ? "RECOVERED" : "FAILED(\(errCode))"
                }
                if statusStr != "FAILED" {
                    if let marker = marker {
                        try? FileManager.default.removeItem(at: marker)
                    }
                }
                let vCount = self.videoFramesCounter
                let aCount = self.audioSamplesCounter
                let dCount = self.droppedFramesCounter
                let wnrCount = self.writerNotReadyCounter
                logger?.log([
                    "event": "take_end",
                    "reason": reason,
                    "writerStatus": writer.status.rawValue,
                    "writerError": writer.error?.localizedDescription ?? "",
                    "status": statusStr,
                    "videoFramesWritten": vCount,
                    "audioSamplesWritten": aCount,
                    "droppedFrames": dCount,
                    "writerNotReadyCount": wnrCount,
                    "firstVideoHostTime": self.firstVideoHostTime,
                    "lastVideoHostTime": self.lastVideoHostTime,
                    "firstAudioHostTime": self.firstAudioHostTime,
                    "lastAudioHostTime": self.lastAudioHostTime,
                ])
                logger?.close()
                if let takeDir = takeDir, let videoURL = videoURL {
                    let meta: [String: Any] = [
                        "status": statusStr,
                        "reason": reason,
                        "videoFramesWritten": vCount,
                        "audioSamplesWritten": aCount,
                        "droppedFrames": dCount,
                        "writerNotReadyCount": wnrCount,
                        "fileSizeBytes": self.fileSize(videoURL),
                        "idleTimerDisabled": UIApplication.shared.isIdleTimerDisabled,
                    ]
                    if let data = try? JSONSerialization.data(withJSONObject: meta, options: .prettyPrinted) {
                        try? data.write(to: takeDir.appendingPathComponent("device.json"))
                    }
                }
                self.assetWriter = nil
                self.videoInput = nil
                self.audioInput = nil
                self.timingLogger = nil
                DispatchQueue.main.async {
                    self.videoFramesWritten = vCount
                    self.audioSamplesWritten = aCount
                    self.droppedFrames = dCount
                    self.writerNotReadyCount = wnrCount
                    self.isRecording = false
                    self.statusMessage = "\(statusStr) (\(reason))"
                    self.scanTakesAndRecover()
                    self.dumpDiagnosticStatus(extra: ["phase": "finalized", "finalStatus": statusStr, "reason": reason])
                    self.endBgTask()
                }
            }

            if self.writerStarted && writer.status == .writing {
                self.videoInput?.markAsFinished()
                self.audioInput?.markAsFinished()
                writer.finishWriting(completionHandler: finalizeBlock)
            } else {
                finalizeBlock()
            }
        }
    }

    private func startHealthTimer() {
        healthTimer?.invalidate()
        healthTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            guard let self = self, self.isRecording else { return }
            self.updateDeviceVitals()
            if let start = self.startWallDate {
                self.elapsedSeconds = Date().timeIntervalSince(start)
            }
            let bytes = self.currentVideoURL.map(self.fileSize) ?? 0
            self.currentFileBytes = bytes
            let vCount = self.videoFramesCounter
            let aCount = self.audioSamplesCounter
            let dCount = self.droppedFramesCounter
            let wnrCount = self.writerNotReadyCounter
            self.videoFramesWritten = vCount
            self.audioSamplesWritten = aCount
            self.droppedFrames = dCount
            self.writerNotReadyCount = wnrCount
            let madeProgress = (vCount > self.lastVideoFramesSnapshot)
                || (aCount > self.lastAudioSamplesSnapshot)
                || (bytes > self.lastFileBytesSnapshot)
            if madeProgress {
                self.lastProgressTime = Date()
                self.healthAlert = nil
            } else if Date().timeIntervalSince(self.lastProgressTime) >= 3.0 {
                self.healthAlert = "STALLED: no frames/bytes in last 3s"
            }
            self.lastVideoFramesSnapshot = vCount
            self.lastAudioSamplesSnapshot = aCount
            self.lastFileBytesSnapshot = bytes

            self.timingLogger?.log([
                "event": "tick",
                "elapsedSec": self.elapsedSeconds,
                "videoFrameIndex": vCount,
                "videoHostTime": self.lastVideoHostTime,
                "audioSampleIndex": aCount,
                "audioHostTime": self.lastAudioHostTime,
                "droppedFrames": dCount,
                "writerNotReadyCount": wnrCount,
                "fileSizeBytes": bytes,
                "thermalState": self.thermalState,
                "batteryLevel": self.batteryLevel,
                "batteryState": self.batteryState,
                "freeDiskBytes": self.freeDiskBytes,
                "idleTimerDisabled": UIApplication.shared.isIdleTimerDisabled,
            ])
            self.timingLogger?.flush()
        }
    }

    func scanTakesAndRecover() {
        let fm = FileManager.default
        guard let entries = try? fm.contentsOfDirectory(at: takesRoot, includingPropertiesForKeys: nil) else { return }
        var list: [ProbeTakeSummary] = []
        for dir in entries.sorted(by: { $0.lastPathComponent > $1.lastPathComponent }) {
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue else { continue }
            let videoURL = dir.appendingPathComponent("seg-001.mov")
            let timingURL = dir.appendingPathComponent("timing.jsonl")
            let markerURL = dir.appendingPathComponent(".recording")
            let metaURL = dir.appendingPathComponent("device.json")
            let size = fileSize(videoURL)
            let asset = AVURLAsset(url: videoURL)
            let playable = asset.isPlayable
            let dur = asset.duration.isNumeric ? asset.duration.seconds : 0
            var status = "UNKNOWN"
            if fm.fileExists(atPath: markerURL.path) {
                status = playable ? "RECOVERED" : "UNREADABLE"
                let recMeta: [String: Any] = [
                    "status": status,
                    "recoveredAt": ISO8601DateFormatter().string(from: Date()),
                    "isPlayable": playable,
                    "durationSec": dur,
                    "fileSizeBytes": size,
                ]
                if let d = try? JSONSerialization.data(withJSONObject: recMeta, options: .prettyPrinted) {
                    try? d.write(to: dir.appendingPathComponent("recovery.json"))
                }
                if playable {
                    try? fm.removeItem(at: markerURL)
                }
            } else if let data = try? Data(contentsOf: metaURL),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let s = obj["status"] as? String {
                status = s
            } else if let data = try? Data(contentsOf: dir.appendingPathComponent("recovery.json")),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let s = obj["status"] as? String {
                status = s
            }
            list.append(ProbeTakeSummary(
                id: dir.lastPathComponent,
                folderURL: dir,
                videoURL: videoURL,
                timingURL: timingURL,
                status: status,
                fileSizeBytes: size,
                durationSec: dur,
                isPlayable: playable
            ))
        }
        DispatchQueue.main.async {
            self.takes = list
        }
    }

    private func fileSize(_ url: URL) -> Int64 {
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attrs?[.size] as? Int64) ?? 0
    }

    private func fourCC(_ code: FourCharCode) -> String {
        let bytes: [UInt8] = [
            UInt8((code >> 24) & 0xff),
            UInt8((code >> 16) & 0xff),
            UInt8((code >> 8) & 0xff),
            UInt8(code & 0xff),
        ]
        return String(bytes: bytes, encoding: .ascii) ?? "\(code)"
    }

    private func convertToHostSeconds(_ pts: CMTime) -> Double {
        let hostClock = CMClockGetHostTimeClock()
        if let srcClock = captureClock {
            return CMSyncConvertTime(pts, from: srcClock, to: hostClock).seconds
        }
        return pts.seconds
    }
}

extension ProbeRecorder: AVCaptureVideoDataOutputSampleBufferDelegate, AVCaptureAudioDataOutputSampleBufferDelegate {
    func captureOutput(_ output: AVCaptureOutput, didDrop sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        if output === videoOutput {
            let reason = CMGetAttachment(sampleBuffer, key: kCMSampleBufferAttachmentKey_DroppedFrameReason, attachmentModeOut: nil) as? String ?? "unknown"
            droppedFramesCounter += 1
            timingLogger?.log(["event": "dropped_frame", "reason": reason])
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let writer = assetWriter, !isStopping else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let hostSec = convertToHostSeconds(pts)

        if output === videoOutput {
            if !writerStarted {
                if writer.status == .unknown {
                    writer.startWriting()
                }
                writer.startSession(atSourceTime: pts)
                writerStarted = true
                firstVideoPTS = pts
                firstVideoHostTime = hostSec
                timingLogger?.log(["event": "first_video_frame", "ptsSec": pts.seconds, "hostTime": hostSec])
            }
            guard let vIn = videoInput else { return }
            if vIn.isReadyForMoreMediaData {
                if vIn.append(sampleBuffer) {
                    lastVideoHostTime = hostSec
                    videoFramesCounter += 1
                } else {
                    timingLogger?.log(["event": "video_append_failed", "error": writer.error?.localizedDescription ?? ""])
                }
            } else {
                writerNotReadyCounter += 1
                timingLogger?.log(["event": "video_writer_not_ready", "ptsSec": pts.seconds])
            }
        } else if output === audioOutput {
            // Section 6.3: Write only audio stamped at or after first video frame
            guard writerStarted, firstVideoPTS.isValid, CMTimeCompare(pts, firstVideoPTS) >= 0 else { return }
            guard let aIn = audioInput else { return }
            let samples = Int64(CMSampleBufferGetNumSamples(sampleBuffer))
            if aIn.isReadyForMoreMediaData {
                if aIn.append(sampleBuffer) {
                    if firstAudioHostTime == 0 {
                        firstAudioHostTime = hostSec
                        timingLogger?.log(["event": "first_audio_sample", "ptsSec": pts.seconds, "hostTime": hostSec, "numSamples": samples])
                    }
                    lastAudioHostTime = hostSec
                    audioSamplesCounter += samples
                } else {
                    timingLogger?.log(["event": "audio_append_failed", "error": writer.error?.localizedDescription ?? ""])
                }
            } else {
                writerNotReadyCounter += 1
                timingLogger?.log(["event": "audio_writer_not_ready", "ptsSec": pts.seconds])
            }
        }
    }
}
