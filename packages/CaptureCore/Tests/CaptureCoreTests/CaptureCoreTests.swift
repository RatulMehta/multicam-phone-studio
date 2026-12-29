import XCTest
@testable import CaptureCore

final class CaptureCoreTests: XCTestCase {
    private func protocolExamplesDir() -> URL {
        // Tests run from packages/CaptureCore; walk up to packages/protocol/examples
        let here = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // CaptureCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // CaptureCore
            .deletingLastPathComponent() // packages
        return here.appendingPathComponent("protocol/examples")
    }

    private func makeTempDir(_ name: String) -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("CaptureCoreTests-\(name)-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func testValidProtocolExamplesDecode() throws {
        let url = protocolExamplesDir().appendingPathComponent("valid-messages.json")
        let data = try Data(contentsOf: url)
        let array = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(array.count, 4)

        for item in array {
            let itemData = try JSONSerialization.data(withJSONObject: item)
            let msg = try ProtocolMessage.decodeValidated(from: itemData)
            XCTAssertFalse(msg.messageId.isEmpty)
            XCTAssertFalse(msg.deviceId.isEmpty)
            XCTAssertTrue(isProtocolCompatible(msg.protocolVersion))
        }
    }

    func testInvalidProtocolExamplesRejected() throws {
        let url = protocolExamplesDir().appendingPathComponent("invalid-messages.json")
        let data = try Data(contentsOf: url)
        let array = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(array.count, 4)

        for item in array {
            let name = (item["name"] as? String) ?? "unknown"
            let rawMsg = try XCTUnwrap(item["msg"] as? [String: Any])
            let msgData = try JSONSerialization.data(withJSONObject: rawMsg)
            XCTAssertThrowsError(try ProtocolMessage.decodeValidated(from: msgData), "Expected failure for invalid example: \(name)")
        }
    }

    func testTakeStorePersistenceAndCrashRecovery() {
        let dir = makeTempDir("takestore")
        defer { try? FileManager.default.removeItem(at: dir) }

        let store1 = TakeStore(storageDirectory: dir)
        store1.upsert(TakeRecord(takeId: "take-001", state: .RECORDING, plannedMinutes: 30, bitrateMbps: 12))
        store1.upsert(TakeRecord(takeId: "take-002", state: .VERIFIED, plannedMinutes: 45, bitrateMbps: 8))

        // Simulate app restart
        let store2 = TakeStore(storageDirectory: dir)
        let recovered = store2.recoverInterruptedTakes()
        XCTAssertEqual(recovered.count, 1)
        XCTAssertEqual(recovered.first?.takeId, "take-001")
        XCTAssertEqual(store2.get(takeId: "take-001")?.state, .RECOVERED)
        XCTAssertEqual(store2.get(takeId: "take-002")?.state, .VERIFIED)

        let snap = store2.snapshotMessage(deviceId: "cam-test", activeTakeId: nil)
        XCTAssertEqual(snap.type, .STATE_SNAPSHOT)
    }

    func testClockSyncAndStartExpiryGuard() {
        let clock = ClockSync()
        let basePhone: UInt64 = 1_000_000_000_000
        let macOffset: Int64 = 5_000_000_000
        clock.recordSample(
            macSendNs: Int64(basePhone) + macOffset,
            phoneReceiveNs: basePhone + 2_000_000,
            phoneSendNs: basePhone + 3_000_000,
            macReceiveNs: Int64(basePhone) + macOffset + 5_000_000
        )
        XCTAssertTrue(clock.isSynced)
        XCTAssertNotNil(clock.bestRttMs)

        let nowMac = clock.estimatedMacNowNs(phoneNowNs: basePhone + 10_000_000)
        XCTAssertTrue(clock.isStartCommandValid(macStartTimeNs: nowMac - 5_000_000_000, validForSec: 30.0, phoneNowNs: basePhone + 10_000_000))
        XCTAssertFalse(clock.isStartCommandValid(macStartTimeNs: nowMac - 35_000_000_000, validForSec: 30.0, phoneNowNs: basePhone + 10_000_000))
    }

    func testFullLifecycleAndIdempotentStartAt() async throws {
        let dir = makeTempDir("lifecycle")
        defer { try? FileManager.default.removeItem(at: dir) }

        let camera = SyntheticCameraSource(outputDirectory: dir)
        let store = TakeStore(storageDirectory: dir)
        let clock = ClockSync()
        clock.setOffsetForTesting(offsetNs: 0)
        let controller = CoordinatorController(deviceId: "cam-sim-ios", camera: camera, store: store, clock: clock)

        var sent: [ProtocolMessage] = []
        controller.onSend = { sent.append($0) }

        let takeId = "take-life-1"
        await controller.handle(ProtocolMessage(
            type: .PREPARE,
            deviceId: "cam-sim-ios",
            takeId: takeId,
            payload: ["plannedMinutes": .int(30), "bitrateMbps": .int(12)]
        ))
        XCTAssertEqual(store.get(takeId: takeId)?.state, .READY)
        XCTAssertTrue(sent.contains { $0.type == .READY && $0.takeId == takeId })

        await controller.handle(ProtocolMessage(type: .ARM, deviceId: "cam-sim-ios", takeId: takeId))
        XCTAssertEqual(store.get(takeId: takeId)?.state, .ARMED)

        let startNs = String(clock.estimatedMacNowNs())
        await controller.handle(ProtocolMessage(
            type: .START_AT,
            deviceId: "cam-sim-ios",
            takeId: takeId,
            payload: ["macStartTimeNs": .string(startNs), "validForSec": .int(30)]
        ))
        // Duplicate START_AT must be ignored (only one STARTED emitted)
        await controller.handle(ProtocolMessage(
            type: .START_AT,
            deviceId: "cam-sim-ios",
            takeId: takeId,
            payload: ["macStartTimeNs": .string(startNs), "validForSec": .int(30)]
        ))
        XCTAssertEqual(sent.filter { $0.type == .STARTED }.count, 1)
        XCTAssertEqual(store.get(takeId: takeId)?.state, .RECORDING)

        await controller.handle(ProtocolMessage(type: .STOP_AT, deviceId: "cam-sim-ios", takeId: takeId))
        XCTAssertEqual(store.get(takeId: takeId)?.state, .RECORDED)
        XCTAssertTrue(sent.contains { $0.type == .FINALIZED && $0.takeId == takeId })
    }

    func testPrepareBlocksLowPowerAndHighThermal() async {
        let dir = makeTempDir("faults")
        defer { try? FileManager.default.removeItem(at: dir) }

        let camera = SyntheticCameraSource(outputDirectory: dir)
        camera.setHealth(DeviceHealthPayload(
            batteryPercent: 80,
            isCharging: true,
            lowPowerMode: false,
            thermalState: .serious,
            freeBytes: 20 * 1024 * 1024 * 1024
        ))
        let store = TakeStore(storageDirectory: dir)
        let controller = CoordinatorController(deviceId: "cam-hot", camera: camera, store: store)

        var sent: [ProtocolMessage] = []
        controller.onSend = { sent.append($0) }

        await controller.handle(ProtocolMessage(
            type: .PREPARE,
            deviceId: "cam-hot",
            takeId: "take-hot",
            payload: ["plannedMinutes": .int(30), "bitrateMbps": .int(12)]
        ))
        XCTAssertEqual(store.get(takeId: "take-hot")?.state, .NOT_READY)
        XCTAssertTrue(sent.contains { $0.type == .NOT_READY && $0.takeId == "take-hot" })
    }

    func testExpiredStartAtRejected() async {
        let dir = makeTempDir("expired")
        defer { try? FileManager.default.removeItem(at: dir) }

        let camera = SyntheticCameraSource(outputDirectory: dir)
        let store = TakeStore(storageDirectory: dir)
        let clock = ClockSync()
        clock.setOffsetForTesting(offsetNs: 0)
        let controller = CoordinatorController(deviceId: "cam-exp", camera: camera, store: store, clock: clock)

        var sent: [ProtocolMessage] = []
        controller.onSend = { sent.append($0) }

        let staleStartNs = String(clock.estimatedMacNowNs() - 60_000_000_000)
        await controller.handle(ProtocolMessage(
            type: .START_AT,
            deviceId: "cam-exp",
            takeId: "take-exp",
            payload: ["macStartTimeNs": .string(staleStartNs), "validForSec": .int(30)]
        ))
        XCTAssertEqual(store.get(takeId: "take-exp")?.state, .ABORTED)
        XCTAssertTrue(sent.contains { $0.type == .FAILED && $0.takeId == "take-exp" })
    }

    func testChunkedUploaderSha256() throws {
        let dir = makeTempDir("sha")
        defer { try? FileManager.default.removeItem(at: dir) }

        let sample = Data("MultiCam Studio SHA-256 verification test payload".utf8)
        let fileURL = dir.appendingPathComponent("test.bin")
        try sample.write(to: fileURL)

        let dataSha = ChunkedUploader.sha256Hex(of: sample)
        let fileSha = try ChunkedUploader.sha256Hex(ofFile: fileURL)
        XCTAssertEqual(dataSha, fileSha)
        XCTAssertEqual(dataSha.count, 64)
    }
}
