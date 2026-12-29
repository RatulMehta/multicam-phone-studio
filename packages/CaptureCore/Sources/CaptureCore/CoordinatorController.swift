import Foundation

/// Orchestrates `TakeStore`, `CameraSource`, `ClockSync`, and protocol commands with zero UI coupling.
public final class CoordinatorController: @unchecked Sendable {
    public let deviceId: String
    public let camera: CameraSource
    public let store: TakeStore
    public let clock: ClockSync

    public var onSend: ((ProtocolMessage) -> Void)?
    public var onIdentify: ((Double) -> Void)?
    public var onSlate: ((String) -> Void)?
    public var onStateChanged: ((TakeRecord) -> Void)?
    public var onTrace: ((String) -> Void)?

    private let lock = NSLock()
    private var processedStartTakeIds = Set<String>()
    private var activeTakeId: String?

    public init(deviceId: String, camera: CameraSource, store: TakeStore, clock: ClockSync = ClockSync()) {
        self.deviceId = deviceId
        self.camera = camera
        self.store = store
        self.clock = clock
        _ = store.recoverInterruptedTakes()
        camera.setMotionDetectedCallback { [weak self] takeId in
            guard let self = self else { return }
            self.onTrace?("motion_detected:\(takeId)")
            self.onSend?(ProtocolMessage(
                type: .MOTION_DETECTED,
                deviceId: self.deviceId,
                takeId: takeId
            ))
        }
    }

    public func currentActiveTakeId() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return activeTakeId
    }

    public func handle(_ message: ProtocolMessage) async {
        onTrace?("recv:\(message.type.rawValue):\(message.takeId ?? "-")")
        // Send ACK for actionable commands
        switch message.type {
        case .PREPARE, .ARM, .WATCH, .START_AT, .STOP_AT, .ABORT, .IDENTIFY, .SET_CAMERA, .PREVIEW_START, .PREVIEW_STOP, .SLATE, .UPLOAD_ALLOWED:
            onTrace?("ack_send_start:\(message.type.rawValue)")
            onSend?(ProtocolMessage(
                type: .ACK,
                deviceId: deviceId,
                takeId: message.takeId,
                inReplyTo: message.messageId
            ))
            onTrace?("ack_send_done:\(message.type.rawValue)")
        default:
            break
        }

        switch message.type {
        case .CLOCK_PING:
            onTrace?("clock_ping_start")
            let rx = ClockSync.uptimeNs()
            let macSend = message.payload?["macSendNs"]?.stringValue.flatMap(Int64.init) ?? 0
            let tx = ClockSync.uptimeNs()
            onSend?(ProtocolMessage(
                type: .CLOCK_PONG,
                deviceId: deviceId,
                takeId: message.takeId,
                inReplyTo: message.messageId,
                payload: [
                    "macSendNs": .string(String(macSend)),
                    "phoneRxNs": .string(String(rx)),
                    "phoneTxNs": .string(String(tx))
                ]
            ))
            onTrace?("clock_ping_done")

        case .PREPARE:
            guard let takeId = message.takeId else { return }
            let planned = message.payload?["plannedMinutes"]?.intValue ?? 45
            let bitrate = message.payload?["bitrateMbps"]?.intValue ?? 12
            onTrace?("prepare_upsert_start:\(takeId)")
            let rec = store.upsert(TakeRecord(takeId: takeId, state: .PREPARING, plannedMinutes: planned, bitrateMbps: bitrate))
            onTrace?("prepare_onStateChanged_start:\(takeId)")
            onStateChanged?(rec)
            onTrace?("prepare_camera_start:\(takeId)")
            do {
                try await camera.prepare(takeId: takeId, plannedMinutes: planned, bitrateMbps: bitrate)
                onTrace?("prepare_camera_ok:\(takeId)")
                let ready = store.transition(takeId: takeId, to: .READY)
                onStateChanged?(ready)
                onSend?(ProtocolMessage(type: .READY, deviceId: deviceId, takeId: takeId))
                onTrace?("prepare_ready_sent:\(takeId)")
            } catch {
                let reason = error.localizedDescription
                onTrace?("prepare_camera_err:\(reason)")
                let notReady = store.transition(takeId: takeId, to: .NOT_READY, reason: reason)
                onStateChanged?(notReady)
                onSend?(ProtocolMessage(
                    type: .NOT_READY,
                    deviceId: deviceId,
                    takeId: takeId,
                    payload: ["reason": .string(reason)]
                ))
                onTrace?("prepare_not_ready_sent:\(takeId)")
            }

        case .ARM:
            guard let takeId = message.takeId else { return }
            do {
                try await camera.arm(takeId: takeId)
                let armed = store.transition(takeId: takeId, to: .ARMED)
                onStateChanged?(armed)
            } catch {
                let failed = store.transition(takeId: takeId, to: .FAILED, reason: error.localizedDescription)
                onStateChanged?(failed)
                onSend?(ProtocolMessage(
                    type: .FAILED,
                    deviceId: deviceId,
                    takeId: takeId,
                    payload: ["reason": .string(error.localizedDescription)]
                ))
            }

        case .WATCH:
            guard let takeId = message.takeId else { return }
            do {
                camera.stopPreview()
                try await camera.startWatching(takeId: takeId)
                lock.lock()
                activeTakeId = takeId
                lock.unlock()
                let watching = store.transition(takeId: takeId, to: .WATCHING)
                onStateChanged?(watching)
            } catch {
                let failed = store.transition(takeId: takeId, to: .FAILED, reason: error.localizedDescription)
                onStateChanged?(failed)
                onSend?(ProtocolMessage(
                    type: .FAILED,
                    deviceId: deviceId,
                    takeId: takeId,
                    payload: ["reason": .string(error.localizedDescription)]
                ))
            }

        case .START_AT:
            guard let takeId = message.takeId else { return }
            // Idempotent START_AT: second START_AT for same takeId does nothing (PLAN.md Section 4.2)
            lock.lock()
            if processedStartTakeIds.contains(takeId) {
                lock.unlock()
                return
            }
            processedStartTakeIds.insert(takeId)
            lock.unlock()

            let macStartNs = message.payload?["macStartTimeNs"]?.stringValue.flatMap(Int64.init) ?? clock.estimatedMacNowNs()
            let validFor = message.payload?["validForSec"]?.doubleValue ?? 30.0
            if !clock.isStartCommandValid(macStartTimeNs: macStartNs, validForSec: validFor) {
                let aborted = store.transition(takeId: takeId, to: .ABORTED, reason: "start_at_expired")
                onStateChanged?(aborted)
                onSend?(ProtocolMessage(
                    type: .FAILED,
                    deviceId: deviceId,
                    takeId: takeId,
                    payload: ["reason": .string("START_AT expired beyond \(Int(validFor))s window")]
                ))
                return
            }

            do {
                camera.stopPreview()
                camera.stopWatching()
                try await camera.startRecording(takeId: takeId)
                lock.lock()
                activeTakeId = takeId
                lock.unlock()
                var rec = store.transition(takeId: takeId, to: .RECORDING)
                rec.startedAtMacNs = clock.estimatedMacNowNs()
                store.upsert(rec)
                onStateChanged?(rec)
                onSend?(ProtocolMessage(
                    type: .STARTED,
                    deviceId: deviceId,
                    takeId: takeId,
                    payload: ["startedAtMacNs": .string(String(rec.startedAtMacNs ?? 0))]
                ))
            } catch {
                let failed = store.transition(takeId: takeId, to: .FAILED, reason: error.localizedDescription)
                onStateChanged?(failed)
                onSend?(ProtocolMessage(
                    type: .FAILED,
                    deviceId: deviceId,
                    takeId: takeId,
                    payload: ["reason": .string(error.localizedDescription)]
                ))
            }

        case .STOP_AT:
            guard let takeId = message.takeId else { return }
            await finalizeTake(takeId: takeId, endState: .RECORDED, reason: nil)

        case .ABORT:
            guard let takeId = message.takeId else { return }
            await finalizeTake(takeId: takeId, endState: .ABORTED, reason: "aborted")

        case .IDENTIFY:
            let sec = message.payload?["durationSec"]?.doubleValue ?? 2.0
            onIdentify?(sec)

        case .SET_CAMERA:
            let p = message.payload
            let settings = CameraSettings(
                exposureBiasEv: p?["exposureBiasEv"]?.doubleValue,
                exposureMode: p?["exposureMode"]?.stringValue,
                iso: p?["iso"]?.doubleValue,
                shutterSec: p?["shutterSec"]?.doubleValue,
                focusMode: p?["focusMode"]?.stringValue,
                lensPosition: p?["lensPosition"]?.doubleValue,
                whiteBalanceMode: p?["whiteBalanceMode"]?.stringValue
            )
            camera.applyCameraSettings(settings)

        case .PREVIEW_START:
            if currentActiveTakeId() == nil {
                camera.startPreview()
            }

        case .PREVIEW_STOP:
            camera.stopPreview()

        case .SLATE:
            let kind = message.payload?["slateKind"]?.stringValue ?? "start"
            onSlate?(kind)

        default:
            break
        }
    }

    private func finalizeTake(takeId: String, endState: TakeState, reason: String?) async {
        camera.stopWatching()
        let current = store.get(takeId: takeId)
        if current?.state == .WATCHING {
            lock.lock()
            if activeTakeId == takeId { activeTakeId = nil }
            lock.unlock()
            let done = store.transition(takeId: takeId, to: endState == .ABORTED ? .ABORTED : .IDLE, reason: reason)
            onStateChanged?(done)
            return
        }
        let finalizing = store.transition(takeId: takeId, to: .FINALIZING)
        onStateChanged?(finalizing)
        do {
            let artifact = try await camera.stopRecording(takeId: takeId)
            lock.lock()
            if activeTakeId == takeId { activeTakeId = nil }
            lock.unlock()
            var rec = store.transition(takeId: takeId, to: endState, reason: reason)
            rec.stoppedAtMacNs = clock.estimatedMacNowNs()
            rec.segmentFilename = artifact.segmentURL.lastPathComponent
            rec.timingFilename = artifact.timingURL.lastPathComponent
            rec.fileSizeBytes = artifact.totalSizeBytes
            store.upsert(rec)
            onStateChanged?(rec)
            onSend?(ProtocolMessage(
                type: .FINALIZED,
                deviceId: deviceId,
                takeId: takeId,
                payload: [
                    "segmentFilename": .string(artifact.segmentURL.lastPathComponent),
                    "totalSizeBytes": .int(Int(artifact.totalSizeBytes)),
                    "videoFrames": .int(artifact.videoFrames),
                    "audioSamples": .int(artifact.audioSamples)
                ]
            ))
        } catch {
            lock.lock()
            if activeTakeId == takeId { activeTakeId = nil }
            lock.unlock()
            let rec = store.transition(takeId: takeId, to: endState, reason: reason ?? error.localizedDescription)
            onStateChanged?(rec)
        }
    }
}
