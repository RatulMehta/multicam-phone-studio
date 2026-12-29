import AVFoundation
import CaptureCore
import Foundation
import SwiftUI
import UIKit

enum StudioScreen: String, CaseIterable, Identifiable {
    case permissions = "Permissions"
    case pair = "Pair"
    case standby = "Standby"
    case recording = "Recording"
    case transferring = "Transfer"
    case takes = "Takes"
    case probe = "Probe"

    var id: String { rawValue }
}

@MainActor
final class StudioViewModel: ObservableObject {
    @Published var currentScreen: StudioScreen = .standby
    @Published var connectionState: ConnectionState = .UNPAIRED
    @Published var cameraName: String = UIDevice.current.name
    @Published var macHost: String = "10.0.0.208"
    @Published var macPort: String = "8420"
    @Published var pairingCode: String = ""
    @Published var statusMessage: String = "Ready"
    @Published var errorMessage: String?

    @Published var cameraAuth: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .video)
    @Published var micAuth: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .audio)

    @Published var activeTake: TakeRecord?
    @Published var takes: [TakeRecord] = []
    @Published var elapsedSeconds: Double = 0
    @Published var dimBlackView: Bool = false
    @Published var uploadProgress: Double = 0
    @Published var uploadStatus: String = "Idle"
    @Published var identifyFlashing: Bool = false

    let deviceId: String
    private let docsDir: URL
    private let store: TakeStore
    private let camera: CameraSource
    private let client: CoordinatorClient
    private let controller: CoordinatorController
    private var secret: String?
    private var savedBrightness: CGFloat = UIScreen.main.brightness
    private var elapsedTimer: Timer?
    private var recordStartDate: Date?
    private var recordingTakeId: String?
    private var uploadTask: Task<Void, Never>?
    private var segmentUploadTask: Task<Void, Never>?
    private var uploadedTakeIds: Set<String> = []
    private var uploadedSegmentNames: [String: Set<String>] = [:]

    init() {
        let fm = FileManager.default
        docsDir = fm.urls(for: .documentDirectory, in: .userDomainMask).first ?? fm.temporaryDirectory

        if let storedId = UserDefaults.standard.string(forKey: "mcs.deviceId") {
            deviceId = storedId
        } else {
            let newId = "ios-\(UUID().uuidString.prefix(8).lowercased())"
            UserDefaults.standard.set(newId, forKey: "mcs.deviceId")
            deviceId = newId
        }

        store = TakeStore(storageDirectory: docsDir)
        #if targetEnvironment(simulator)
        camera = SyntheticCameraSource(outputDirectory: docsDir.appendingPathComponent("Takes", isDirectory: true))
        #else
        camera = RealCameraSource(outputDirectory: docsDir.appendingPathComponent("Takes", isDirectory: true))
        #endif

        client = CoordinatorClient()
        controller = CoordinatorController(deviceId: deviceId, camera: camera, store: store)
        secret = KeychainHelper.load(key: "coordinatorSecret")

        if let savedHost = UserDefaults.standard.string(forKey: "mcs.macHost") {
            macHost = savedHost
        }
        if let savedPort = UserDefaults.standard.string(forKey: "mcs.macPort") {
            macPort = savedPort
        }
        if let savedName = UserDefaults.standard.string(forKey: "mcs.cameraName") {
            cameraName = savedName
        }

        wireCallbacks()
        refreshTakes()

        if secret != nil {
            connectionState = .PAIRED_OFFLINE
        }
    }

    private func wireCallbacks() {
        Self.installCallbacks(
            viewModel: self,
            camera: camera,
            controller: controller,
            client: client,
            traceFileURL: docsDir.appendingPathComponent("last-trace.txt")
        )
    }

    /// Created in a `nonisolated` scope so Swift never inserts `@MainActor` runtime
    /// executor assertions when `CoordinatorController` or `URLSessionWebSocketTask`
    /// invokes these callbacks from background threads.
    nonisolated private static func installCallbacks(
        viewModel: StudioViewModel,
        camera: CameraSource,
        controller: CoordinatorController,
        client: CoordinatorClient,
        traceFileURL: URL
    ) {
        camera.setSegmentCompletedCallback { [weak viewModel] segment in
            Task { @MainActor in
                viewModel?.enqueueCompletedSegment(segment)
            }
        }
        let traceLock = NSLock()
        controller.onTrace = { step in
            let line = "\(ISO8601DateFormatter().string(from: Date())) \(step)\n"
            guard let data = line.data(using: .utf8) else { return }
            traceLock.lock()
            defer { traceLock.unlock() }
            if FileManager.default.fileExists(atPath: traceFileURL.path),
               let fh = try? FileHandle(forWritingTo: traceFileURL) {
                fh.seekToEndOfFile()
                fh.write(data)
                try? fh.close()
            } else {
                try? data.write(to: traceFileURL, options: .atomic)
            }
        }
        controller.onSend = { [weak client] msg in
            client?.send(msg)
        }
        controller.onIdentify = { [weak viewModel] duration in
            Task { @MainActor in
                guard let viewModel = viewModel else { return }
                viewModel.identifyFlashing = true
                try? await Task.sleep(nanoseconds: UInt64(max(0.5, duration) * 1_000_000_000))
                viewModel.identifyFlashing = false
            }
        }
        controller.onStateChanged = { [weak viewModel] rec in
            Task { @MainActor in
                guard let viewModel = viewModel else { return }
                viewModel.activeTake = rec
                viewModel.refreshTakes()
                switch rec.state {
                case .RECORDING:
                    viewModel.startRecordingUI(takeId: rec.takeId)
                case .INTERRUPTED:
                    // Keep the recording screen active while a take is still open so returning
                    // from backgrounding, Instagram, or a call never drops back to "Reconnecting".
                    viewModel.startRecordingUI(takeId: rec.takeId)
                case .RECORDED:
                    viewModel.stopRecordingUI()
                    viewModel.autoUploadTake(rec)
                case .ABORTED, .FAILED:
                    viewModel.stopRecordingUI()
                default:
                    break
                }
            }
        }

        client.onConnectionStateChange = { [weak viewModel] state in
            Task { @MainActor in
                guard let viewModel = viewModel else { return }
                viewModel.connectionState = state
                if state == .ONLINE {
                    viewModel.sendHelloAndSnapshot()
                }
            }
        }
        client.onMessage = { [weak controller] msg in
            Task {
                await controller?.handle(msg)
            }
        }

        let previewSessionConfig = URLSessionConfiguration.ephemeral
        previewSessionConfig.timeoutIntervalForRequest = 2.0
        previewSessionConfig.timeoutIntervalForResource = 2.0
        let previewSession = URLSession(configuration: previewSessionConfig)
        let previewLock = NSLock()
        var previewInFlight = false
        let previewDeviceId = viewModel.deviceId

        controller.camera.setPreviewCallback { jpegData in
            previewLock.lock()
            if previewInFlight {
                previewLock.unlock()
                return
            }
            previewInFlight = true
            previewLock.unlock()

            guard let host = UserDefaults.standard.string(forKey: "mcs.macHost"),
                  !host.trimmingCharacters(in: .whitespaces).isEmpty,
                  let port = UserDefaults.standard.string(forKey: "mcs.macPort"),
                  let portInt = Int(port),
                  let secret = KeychainHelper.load(key: "coordinatorSecret"),
                  let url = URL(string: "http://\(host.trimmingCharacters(in: .whitespaces)):\(portInt)/api/device/preview") else {
                previewLock.lock()
                previewInFlight = false
                previewLock.unlock()
                return
            }

            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")
            req.setValue(previewDeviceId, forHTTPHeaderField: "x-device-id")
            req.setValue(secret, forHTTPHeaderField: "x-device-secret")
            req.httpBody = jpegData
            let task = previewSession.dataTask(with: req) { _, _, _ in
                previewLock.lock()
                previewInFlight = false
                previewLock.unlock()
            }
            task.resume()
        }
    }

    func requestPermissions() {
        AVCaptureDevice.requestAccess(for: .video) { granted in
            Task { @MainActor in
                self.cameraAuth = AVCaptureDevice.authorizationStatus(for: .video)
                self.statusMessage = granted ? "Camera allowed" : "Camera denied — fix in Settings"
            }
        }
        AVCaptureDevice.requestAccess(for: .audio) { granted in
            Task { @MainActor in
                self.micAuth = AVCaptureDevice.authorizationStatus(for: .audio)
                self.statusMessage = granted ? "Microphone allowed" : "Microphone denied — fix in Settings"
            }
        }
    }

    func handlePairingURL(_ url: URL) {
        guard url.scheme == "multicamstudio",
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = comps.queryItems else {
            return
        }
        let dict = Dictionary(uniqueKeysWithValues: items.compactMap { item -> (String, String)? in
            guard let v = item.value else { return nil }
            return (item.name, v)
        })
        if let h = dict["host"], !h.isEmpty { macHost = h }
        if let p = dict["port"], !p.isEmpty { macPort = p }
        if let t = dict["token"], !t.isEmpty {
            pairingCode = t
            currentScreen = .pair
            pairAndConnect()
        }
    }

    func pairAndConnect() {
        errorMessage = nil
        guard let portInt = Int(macPort), !macHost.trimmingCharacters(in: .whitespaces).isEmpty else {
            errorMessage = "Enter a valid Mac IP/host and port"
            return
        }
        let token = pairingCode.trimmingCharacters(in: .whitespaces)
        guard !token.isEmpty else {
            errorMessage = "Enter the pairing code from the dashboard"
            return
        }

        let qr = PairingQRData(
            host: macHost.trimmingCharacters(in: .whitespaces),
            port: portInt,
            token: token,
            expiresAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(300))
        )
        Task {
            do {
                statusMessage = "Pairing with \(qr.host):\(qr.port)…"
                let res = try await client.pair(
                    qr: qr,
                    deviceId: deviceId,
                    name: cameraName,
                    capabilities: camera.capabilities()
                )
                self.secret = res.secret
                KeychainHelper.save(key: "coordinatorSecret", value: res.secret)
                UserDefaults.standard.set(qr.host, forKey: "mcs.macHost")
                UserDefaults.standard.set(macPort, forKey: "mcs.macPort")
                UserDefaults.standard.set(res.name, forKey: "mcs.cameraName")
                self.cameraName = res.name
                if let wsURL = URL(string: res.wsUrl) {
                    self.client.connect(wsURL: wsURL, deviceId: self.deviceId, secret: res.secret)
                }
                self.statusMessage = "Paired as \(res.name)"
                self.currentScreen = .standby
            } catch {
                self.errorMessage = error.localizedDescription
                self.statusMessage = "Pairing failed"
            }
        }
    }

    func reconnectIfPaired() {
        let activeSecret = secret ?? KeychainHelper.load(key: "coordinatorSecret")
        guard let resolvedSecret = activeSecret,
              let portInt = Int(macPort),
              !macHost.trimmingCharacters(in: .whitespaces).isEmpty,
              let wsURL = URL(string: "ws://\(macHost.trimmingCharacters(in: .whitespaces)):\(portInt)/ws/device") else {
            currentScreen = .pair
            return
        }
        self.secret = resolvedSecret
        client.connect(wsURL: wsURL, deviceId: deviceId, secret: resolvedSecret)
        statusMessage = "Connecting to \(macHost):\(portInt)…"
    }

    func handleAppBecameActive() {
        UIApplication.shared.isIdleTimerDisabled = true
        if let activeId = controller.currentActiveTakeId() {
            startRecordingUI(takeId: activeId)
        } else if let take = activeTake, take.state == .RECORDING || take.state == .INTERRUPTED {
            startRecordingUI(takeId: take.takeId)
        }
        let activeSecret = secret ?? KeychainHelper.load(key: "coordinatorSecret")
        guard activeSecret != nil else { return }
        if connectionState != .ONLINE || activeTake?.state != .RECORDING {
            reconnectIfPaired()
        } else {
            client.reconnectNow()
        }
    }

    func sendHelloAndSnapshot() {
        let traceURL = docsDir.appendingPathComponent("last-trace.txt")
        let lastTrace = (try? String(contentsOf: traceURL, encoding: .utf8)) ?? ""
        var payload: [String: JSONValue] = [
            "name": .string(cameraName),
            "isSimulated": .bool(camera.isSimulated),
            "appVersion": .string("0.2.0")
        ]
        if !lastTrace.isEmpty {
            payload["lastTrace"] = .string(String(lastTrace.suffix(1500)))
        }
        client.send(ProtocolMessage(
            type: .HELLO,
            deviceId: deviceId,
            payload: payload
        ))
        client.send(store.snapshotMessage(deviceId: deviceId, activeTakeId: controller.currentActiveTakeId()))

        if let recentRecorded = store.all().last(where: { $0.state == .RECORDED && !uploadedTakeIds.contains($0.takeId) }) {
            autoUploadTake(recentRecorded)
        }
    }

    func enqueueCompletedSegment(_ segment: CompletedSegment) {
        let filename = segment.segmentURL.lastPathComponent
        if uploadedSegmentNames[segment.takeId]?.contains(filename) == true { return }
        guard let secret = secret,
              let portInt = Int(macPort),
              !macHost.trimmingCharacters(in: .whitespaces).isEmpty,
              let baseURL = URL(string: "http://\(macHost.trimmingCharacters(in: .whitespaces)):\(portInt)") else {
            return
        }

        let previous = segmentUploadTask
        let currentDeviceId = deviceId
        let uploader = ChunkedUploader(baseURL: baseURL, deviceId: currentDeviceId, deviceSecret: secret)

        segmentUploadTask = Task { @MainActor [weak self] in
            if let previous = previous {
                await previous.value
            }
            guard let self = self else { return }
            guard FileManager.default.fileExists(atPath: segment.segmentURL.path) else { return }
            let fileSize = (try? FileManager.default.attributesOfItem(atPath: segment.segmentURL.path)[.size] as? NSNumber)?.int64Value ?? 0
            if fileSize <= 0 {
                // Interrupted/empty segment (e.g. phone or FaceTime call right at rotation):
                // drop the empty stub so later segments keep syncing and stitching isn't blocked.
                try? FileManager.default.removeItem(at: segment.segmentURL)
                var set = self.uploadedSegmentNames[segment.takeId] ?? []
                set.insert(filename)
                self.uploadedSegmentNames[segment.takeId] = set
                self.uploadStatus = "Skipped empty \(filename)"
                return
            }

            let maxRetries = 6
            for attempt in 1...maxRetries {
                if Task.isCancelled { return }
                do {
                    self.uploadStatus = "Syncing \(filename)…"
                    _ = try await uploader.uploadFile(
                        sessionId: segment.takeId,
                        fileURL: segment.segmentURL,
                        remoteFilename: filename,
                        rollingSegment: true,
                        isFinal: segment.isFinal
                    )
                    var set = self.uploadedSegmentNames[segment.takeId] ?? []
                    set.insert(filename)
                    self.uploadedSegmentNames[segment.takeId] = set
                    // Delete local segment ONLY after coordinator verifies whole-file SHA-256.
                    try? FileManager.default.removeItem(at: segment.segmentURL)
                    self.uploadStatus = "Synced \(filename) ✓"
                    return
                } catch UploadError.emptyFile {
                    try? FileManager.default.removeItem(at: segment.segmentURL)
                    var set = self.uploadedSegmentNames[segment.takeId] ?? []
                    set.insert(filename)
                    self.uploadedSegmentNames[segment.takeId] = set
                    self.uploadStatus = "Skipped empty \(filename)"
                    return
                } catch UploadError.pausedWhileRecording {
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                } catch {
                    if attempt < maxRetries {
                        let delayNs = UInt64(min(8, attempt * 2)) * 1_000_000_000
                        try? await Task.sleep(nanoseconds: delayNs)
                    } else {
                        // Keep segment on disk so autoUploadTake retries it when recording ends.
                        self.uploadStatus = "Buffered \(filename) locally (will retry)"
                    }
                }
            }
        }
    }

    func autoUploadTake(_ record: TakeRecord) {
        guard !uploadedTakeIds.contains(record.takeId) else { return }
        guard let secret = secret,
              let portInt = Int(macPort),
              !macHost.trimmingCharacters(in: .whitespaces).isEmpty,
              let baseURL = URL(string: "http://\(macHost.trimmingCharacters(in: .whitespaces)):\(portInt)") else {
            uploadStatus = "Cannot upload — not paired"
            return
        }

        let takeDir = docsDir
            .appendingPathComponent("Takes", isDirectory: true)
            .appendingPathComponent(record.takeId, isDirectory: true)
        let timingName = record.timingFilename ?? "timing.jsonl"
        let fallbackSegName = record.segmentFilename ?? "seg-001.mov"

        uploadedTakeIds.insert(record.takeId)
        let previousTask = uploadTask
        let pendingSegmentTask = segmentUploadTask
        let currentDeviceId = deviceId
        let uploader = ChunkedUploader(baseURL: baseURL, deviceId: currentDeviceId, deviceSecret: secret)

        uploadTask = Task { @MainActor [weak self] in
            if let previousTask = previousTask {
                await previousTask.value
            }
            if let pendingSegmentTask = pendingSegmentTask {
                await pendingSegmentTask.value
            }
            guard let self = self else { return }

            let alreadyUploaded = self.uploadedSegmentNames[record.takeId] ?? []
            let dirEntries = (try? FileManager.default.contentsOfDirectory(atPath: takeDir.path)) ?? []
            var remainingSegments: [String] = []
            for entry in dirEntries.filter({ $0.hasPrefix("seg-") && $0.hasSuffix(".mov") && !alreadyUploaded.contains($0) }).sorted() {
                let url = takeDir.appendingPathComponent(entry)
                let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value ?? 0
                if size <= 0 {
                    try? FileManager.default.removeItem(at: url)
                    var set = self.uploadedSegmentNames[record.takeId] ?? []
                    set.insert(entry)
                    self.uploadedSegmentNames[record.takeId] = set
                    continue
                }
                remainingSegments.append(entry)
            }
            var filesToUpload = remainingSegments
            if filesToUpload.isEmpty,
               !alreadyUploaded.contains(fallbackSegName),
               FileManager.default.fileExists(atPath: takeDir.appendingPathComponent(fallbackSegName).path) {
                filesToUpload.append(fallbackSegName)
            }
            let lastMovName = filesToUpload.last
            if FileManager.default.fileExists(atPath: takeDir.appendingPathComponent(timingName).path) {
                filesToUpload.append(timingName)
            }

            if filesToUpload.isEmpty {
                self.uploadProgress = 1.0
                self.uploadStatus = "Uploaded \(record.takeId) ✓"
                return
            }

            let totalFiles = Double(filesToUpload.count)
            self.uploadProgress = 0
            self.uploadStatus = "Uploading \(record.takeId)…"

            for (index, filename) in filesToUpload.enumerated() {
                let fileURL = takeDir.appendingPathComponent(filename)
                let isMov = filename.hasSuffix(".mov")
                let isFinalMov = isMov && (filename == lastMovName)
                var succeeded = false
                let maxRetries = 10

                for attempt in 1...maxRetries {
                    if Task.isCancelled { return }
                    do {
                        self.uploadStatus = "Uploading \(filename) (\(index + 1)/\(filesToUpload.count))…"
                        _ = try await uploader.uploadFile(
                            sessionId: record.takeId,
                            fileURL: fileURL,
                            remoteFilename: filename,
                            rollingSegment: isMov,
                            isFinal: isMov ? isFinalMov : true,
                            onProgress: { [weak self] sent, total in
                                let fileFrac = total > 0 ? Double(sent) / Double(total) : 1.0
                                let overall = (Double(index) + fileFrac) / totalFiles
                                Task { @MainActor in
                                    self?.uploadProgress = min(1.0, max(0.0, overall))
                                }
                            }
                        )
                        if isMov {
                            var set = self.uploadedSegmentNames[record.takeId] ?? []
                            set.insert(filename)
                            self.uploadedSegmentNames[record.takeId] = set
                            try? FileManager.default.removeItem(at: fileURL)
                        }
                        succeeded = true
                        break
                    } catch UploadError.pausedWhileRecording {
                        self.uploadStatus = "Waiting for other phone to finish (\(attempt)/\(maxRetries))…"
                        try? await Task.sleep(nanoseconds: 3_000_000_000)
                    } catch {
                        self.uploadedTakeIds.remove(record.takeId)
                        self.uploadStatus = "Upload failed for \(filename): \(error.localizedDescription)"
                        return
                    }
                }

                if !succeeded {
                    self.uploadedTakeIds.remove(record.takeId)
                    self.uploadStatus = "Upload timed out waiting for recording to end"
                    return
                }
            }

            self.uploadProgress = 1.0
            self.uploadStatus = "Uploaded \(record.takeId) ✓"
        }
    }

    func holdToStopActiveTake() {
        guard let takeId = controller.currentActiveTakeId() ?? activeTake?.takeId else { return }
        Task {
            await controller.handle(ProtocolMessage(type: .STOP_AT, deviceId: deviceId, takeId: takeId))
            statusMessage = "Stopped locally via Hold-to-Stop"
        }
    }

    func refreshTakes() {
        takes = store.all()
    }

    func currentHealth() -> DeviceHealthPayload {
        camera.currentHealth()
    }

    func openSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    private func startRecordingUI(takeId: String) {
        if recordingTakeId != takeId || recordStartDate == nil {
            savedBrightness = UIScreen.main.brightness
            recordingTakeId = takeId
            recordStartDate = Date()
            elapsedSeconds = 0
        }
        UIApplication.shared.isIdleTimerDisabled = true
        currentScreen = .recording
        if let start = recordStartDate {
            elapsedSeconds = Date().timeIntervalSince(start)
        }
        if elapsedTimer == nil {
            elapsedTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
                Task { @MainActor in
                    guard let self = self, let start = self.recordStartDate else { return }
                    self.elapsedSeconds = Date().timeIntervalSince(start)
                }
            }
        }
    }

    private func stopRecordingUI() {
        elapsedTimer?.invalidate()
        elapsedTimer = nil
        recordStartDate = nil
        recordingTakeId = nil
        dimBlackView = false
        UIScreen.main.brightness = savedBrightness
        currentScreen = .standby
    }
}
