import Foundation

public let currentProtocolVersion = "1.0"
public let currentProtocolMajor = 1

public enum MessageType: String, Codable, CaseIterable, Sendable {
    case HELLO
    case CAPABILITIES
    case STATE_SNAPSHOT
    case HEARTBEAT
    case CLOCK_PING
    case CLOCK_PONG
    case PREPARE
    case READY
    case NOT_READY
    case ARM
    case START_AT
    case STARTED
    case HEALTH
    case SLATE
    case STOP_AT
    case FINALIZED
    case INTERRUPTED
    case FAILED
    case UPLOAD_ALLOWED
    case VERIFIED
    case ABORT
    case IDENTIFY
    case SET_CAMERA
    case PREVIEW_START
    case PREVIEW_STOP
    case WATCH
    case MOTION_DETECTED
    case ACK
}

public enum ConnectionState: String, Codable, Sendable {
    case UNPAIRED
    case PAIRED_OFFLINE
    case ONLINE
}

public enum TakeState: String, Codable, Sendable {
    case IDLE
    case PREPARING
    case READY
    case ARMED
    case WATCHING
    case RECORDING
    case FINALIZING
    case RECORDED
    case UPLOADING
    case UPLOADED
    case VERIFIED
    case NOT_READY
    case INTERRUPTED
    case FAILED
    case ABORTED
    case RECOVERED
}

public enum ThermalLevel: String, Codable, Sendable {
    case nominal
    case fair
    case serious
    case critical
}

public enum ProtocolValidationError: Error, LocalizedError, Equatable {
    case missingOrInvalidVersion(String)
    case incompatibleMajorVersion(received: String, expectedMajor: Int)
    case emptyField(String)
    case unknownMessageType(String)
    case malformedJSON

    public var errorDescription: String? {
        switch self {
        case .missingOrInvalidVersion(let v):
            return "Invalid or missing protocolVersion '\(v)'"
        case .incompatibleMajorVersion(let received, let expected):
            return "Incompatible protocol version '\(received)' (expected major \(expected))"
        case .emptyField(let name):
            return "Required field '\(name)' must be non-empty"
        case .unknownMessageType(let type):
            return "Unknown message type '\(type)'"
        case .malformedJSON:
            return "Malformed protocol message JSON"
        }
    }
}

public func isProtocolCompatible(_ version: String, expectedMajor: Int = currentProtocolMajor) -> Bool {
    let parts = version.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 2,
          let major = Int(parts[0]),
          Int(parts[1]) != nil,
          !parts[0].isEmpty, !parts[1].isEmpty else {
        return false
    }
    return major == expectedMajor
}

/// JSON value wrapper for flexible `payload` objects while preserving full Codable fidelity.
public enum JSONValue: Codable, Equatable, Sendable {
    case string(String)
    case int(Int)
    case double(Double)
    case bool(Bool)
    case array([JSONValue])
    case object([String: JSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let i = try? container.decode(Int.self) {
            self = .int(i)
        } else if let d = try? container.decode(Double.self) {
            self = .double(d)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let a = try? container.decode([JSONValue].self) {
            self = .array(a)
        } else if let o = try? container.decode([String: JSONValue].self) {
            self = .object(o)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .int(let i): try container.encode(i)
        case .double(let d): try container.encode(d)
        case .bool(let b): try container.encode(b)
        case .array(let a): try container.encode(a)
        case .object(let o): try container.encode(o)
        case .null: try container.encodeNil()
        }
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var intValue: Int? {
        if case .int(let i) = self { return i }
        return nil
    }

    public var doubleValue: Double? {
        switch self {
        case .double(let d): return d
        case .int(let i): return Double(i)
        default: return nil
        }
    }

    public var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }
}

/// Canonical protocol message matching `packages/protocol/schemas/message.schema.json`.
/// Unknown top-level fields are safely ignored by Swift's Codable decoder.
public struct ProtocolMessage: Codable, Equatable, Sendable {
    public let protocolVersion: String
    public let messageId: String
    public let type: MessageType
    public let deviceId: String
    public let takeId: String?
    public let inReplyTo: String?
    public let seq: Int?
    public let payload: [String: JSONValue]?

    public init(
        protocolVersion: String = currentProtocolVersion,
        messageId: String = UUID().uuidString,
        type: MessageType,
        deviceId: String,
        takeId: String? = nil,
        inReplyTo: String? = nil,
        seq: Int? = nil,
        payload: [String: JSONValue]? = nil
    ) {
        self.protocolVersion = protocolVersion
        self.messageId = messageId
        self.type = type
        self.deviceId = deviceId
        self.takeId = takeId
        self.inReplyTo = inReplyTo
        self.seq = seq
        self.payload = payload
    }

    /// Strict decoder matching the Ajv schema validator + major-version gate.
    public static func decodeValidated(from data: Data) throws -> ProtocolMessage {
        guard let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw ProtocolValidationError.malformedJSON
        }
        guard let version = raw["protocolVersion"] as? String else {
            throw ProtocolValidationError.missingOrInvalidVersion("")
        }
        guard version.range(of: "^[0-9]+\\.[0-9]+$", options: .regularExpression) != nil else {
            throw ProtocolValidationError.missingOrInvalidVersion(version)
        }
        guard isProtocolCompatible(version) else {
            throw ProtocolValidationError.incompatibleMajorVersion(received: version, expectedMajor: currentProtocolMajor)
        }
        guard let messageId = raw["messageId"] as? String, !messageId.isEmpty else {
            throw ProtocolValidationError.emptyField("messageId")
        }
        guard let typeStr = raw["type"] as? String, MessageType(rawValue: typeStr) != nil else {
            throw ProtocolValidationError.unknownMessageType((raw["type"] as? String) ?? "")
        }
        guard let deviceId = raw["deviceId"] as? String, !deviceId.isEmpty else {
            throw ProtocolValidationError.emptyField("deviceId")
        }
        if let takeId = raw["takeId"] as? String, takeId.isEmpty {
            throw ProtocolValidationError.emptyField("takeId")
        }
        return try JSONDecoder().decode(ProtocolMessage.self, from: data)
    }

    public func encodeJSON() throws -> Data {
        try JSONEncoder().encode(self)
    }
}

public struct PairingQRData: Codable, Equatable, Sendable {
    public let host: String
    public let port: Int
    public let token: String
    public let expiresAt: String
    public let protocolVersion: String

    public init(host: String, port: Int, token: String, expiresAt: String, protocolVersion: String = currentProtocolVersion) {
        self.host = host
        self.port = port
        self.token = token
        self.expiresAt = expiresAt
        self.protocolVersion = protocolVersion
    }
}

public struct DeviceCapabilities: Codable, Equatable, Sendable {
    public let model: String
    public let iosVersion: String
    public let maxFreeBytes: Int64
    public let supportedBitratesMbps: [Int]
    public let isSimulated: Bool

    public init(model: String, iosVersion: String, maxFreeBytes: Int64, supportedBitratesMbps: [Int] = [8, 12], isSimulated: Bool = false) {
        self.model = model
        self.iosVersion = iosVersion
        self.maxFreeBytes = maxFreeBytes
        self.supportedBitratesMbps = supportedBitratesMbps
        self.isSimulated = isSimulated
    }
}

public struct DeviceHealthPayload: Codable, Equatable, Sendable {
    public let batteryPercent: Int
    public let isCharging: Bool
    public let lowPowerMode: Bool
    public let thermalState: ThermalLevel
    public let freeBytes: Int64
    public let droppedFrames: Int
    public let writerNotReadyCount: Int

    public init(
        batteryPercent: Int,
        isCharging: Bool,
        lowPowerMode: Bool,
        thermalState: ThermalLevel,
        freeBytes: Int64,
        droppedFrames: Int = 0,
        writerNotReadyCount: Int = 0
    ) {
        self.batteryPercent = batteryPercent
        self.isCharging = isCharging
        self.lowPowerMode = lowPowerMode
        self.thermalState = thermalState
        self.freeBytes = freeBytes
        self.droppedFrames = droppedFrames
        self.writerNotReadyCount = writerNotReadyCount
    }
}
