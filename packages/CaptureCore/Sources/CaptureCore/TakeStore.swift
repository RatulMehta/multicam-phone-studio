import Foundation

public struct TakeRecord: Codable, Equatable, Sendable {
    public let takeId: String
    public var state: TakeState
    public var reason: String?
    public var plannedMinutes: Int
    public var bitrateMbps: Int
    public var startedAtMacNs: Int64?
    public var stoppedAtMacNs: Int64?
    public var segmentFilename: String?
    public var timingFilename: String?
    public var fileSizeBytes: Int64?
    public var updatedAt: Date

    public init(
        takeId: String,
        state: TakeState,
        reason: String? = nil,
        plannedMinutes: Int = 45,
        bitrateMbps: Int = 12,
        startedAtMacNs: Int64? = nil,
        stoppedAtMacNs: Int64? = nil,
        segmentFilename: String? = nil,
        timingFilename: String? = nil,
        fileSizeBytes: Int64? = nil,
        updatedAt: Date = Date()
    ) {
        self.takeId = takeId
        self.state = state
        self.reason = reason
        self.plannedMinutes = plannedMinutes
        self.bitrateMbps = bitrateMbps
        self.startedAtMacNs = startedAtMacNs
        self.stoppedAtMacNs = stoppedAtMacNs
        self.segmentFilename = segmentFilename
        self.timingFilename = timingFilename
        self.fileSizeBytes = fileSizeBytes
        self.updatedAt = updatedAt
    }
}

/// Persistent per-take store owned by the phone (PLAN.md Section 4.1 & 4.5).
/// Writes atomically on every state transition so restarts & crashes never lose take state.
public final class TakeStore: @unchecked Sendable {
    private let fileURL: URL
    private let lock = NSLock()
    private var records: [String: TakeRecord] = [:]

    public init(storageDirectory: URL) {
        try? FileManager.default.createDirectory(at: storageDirectory, withIntermediateDirectories: true)
        self.fileURL = storageDirectory.appendingPathComponent("take-store.json")
        self.load()
    }

    private func load() {
        guard let data = try? Data(contentsOf: fileURL),
              let decoded = try? JSONDecoder().decode([String: TakeRecord].self, from: data) else {
            return
        }
        records = decoded
    }

    private func saveLocked() {
        if let data = try? JSONEncoder().encode(records) {
            try? data.write(to: fileURL, options: .atomic)
        }
    }

    @discardableResult
    public func upsert(_ record: TakeRecord) -> TakeRecord {
        lock.lock()
        defer { lock.unlock() }
        var updated = record
        updated.updatedAt = Date()
        records[record.takeId] = updated
        saveLocked()
        return updated
    }

    @discardableResult
    public func transition(takeId: String, to state: TakeState, reason: String? = nil) -> TakeRecord {
        lock.lock()
        defer { lock.unlock() }
        var rec = records[takeId] ?? TakeRecord(takeId: takeId, state: state)
        rec.state = state
        rec.reason = reason
        rec.updatedAt = Date()
        records[takeId] = rec
        saveLocked()
        return rec
    }

    public func get(takeId: String) -> TakeRecord? {
        lock.lock()
        defer { lock.unlock() }
        return records[takeId]
    }

    public func all() -> [TakeRecord] {
        lock.lock()
        defer { lock.unlock() }
        return Array(records.values).sorted { $0.updatedAt < $1.updatedAt }
    }

    /// Marks any leftover `RECORDING` / `ARMED` / `FINALIZING` takes from a killed process as `RECOVERED`.
    @discardableResult
    public func recoverInterruptedTakes() -> [TakeRecord] {
        lock.lock()
        defer { lock.unlock() }
        var recovered: [TakeRecord] = []
        for (id, var rec) in records {
            if rec.state == .RECORDING || rec.state == .ARMED || rec.state == .FINALIZING {
                rec.state = .RECOVERED
                rec.reason = "recovered_after_restart"
                rec.updatedAt = Date()
                records[id] = rec
                recovered.append(rec)
            }
        }
        if !recovered.isEmpty {
            saveLocked()
        }
        return recovered
    }

    /// Builds a `STATE_SNAPSHOT` payload to send immediately on reconnect.
    public func snapshotMessage(deviceId: String, activeTakeId: String?) -> ProtocolMessage {
        lock.lock()
        defer { lock.unlock() }
        let takeItems: [JSONValue] = records.values.sorted { $0.updatedAt < $1.updatedAt }.map { rec in
            var obj: [String: JSONValue] = [
                "takeId": .string(rec.takeId),
                "state": .string(rec.state.rawValue)
            ]
            if let reason = rec.reason {
                obj["reason"] = .string(reason)
            }
            return .object(obj)
        }
        var payload: [String: JSONValue] = [
            "takes": .array(takeItems)
        ]
        if let active = activeTakeId {
            payload["activeTakeId"] = .string(active)
        }
        return ProtocolMessage(
            type: .STATE_SNAPSHOT,
            deviceId: deviceId,
            takeId: activeTakeId,
            payload: payload
        )
    }
}
