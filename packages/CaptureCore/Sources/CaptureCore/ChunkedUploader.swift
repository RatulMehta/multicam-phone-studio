import CryptoKit
import Foundation

public enum UploadError: Error, LocalizedError, Equatable {
    case unauthorized
    case pausedWhileRecording
    case macDiskLow(String)
    case rejected(statusCode: Int, message: String)
    case fileNotFound(String)
    case emptyFile(String)
    case invalidResponse

    public var errorDescription: String? {
        switch self {
        case .unauthorized: return "Device authentication rejected by coordinator"
        case .pausedWhileRecording: return "Uploads are paused while a take is armed or recording"
        case .macDiskLow(let msg): return "Mac disk space low: \(msg)"
        case .rejected(let code, let msg): return "Upload rejected (\(code)): \(msg)"
        case .fileNotFound(let p): return "File not found: \(p)"
        case .emptyFile(let name): return "Skipped empty file: \(name)"
        case .invalidResponse: return "Invalid HTTP response from coordinator"
        }
    }
}

public struct UploadResult: Equatable, Sendable {
    public let sessionId: String
    public let filename: String
    public let sha256: String
    public let totalSizeBytes: Int64
    public let alreadyComplete: Bool

    public init(sessionId: String, filename: String, sha256: String, totalSizeBytes: Int64, alreadyComplete: Bool) {
        self.sessionId = sessionId
        self.filename = filename
        self.sha256 = sha256
        self.totalSizeBytes = totalSizeBytes
        self.alreadyComplete = alreadyComplete
    }
}

/// Resumable 16 MB chunked uploader matching `apps/coordinator/src/transfer.ts`.
public final class ChunkedUploader: @unchecked Sendable {
    public static let defaultChunkSize = 16 * 1024 * 1024

    private let baseURL: URL
    private let deviceId: String
    private let deviceSecret: String
    private let session: URLSession

    public init(baseURL: URL, deviceId: String, deviceSecret: String, session: URLSession? = nil) {
        self.baseURL = baseURL
        self.deviceId = deviceId
        self.deviceSecret = deviceSecret
        if let session = session {
            self.session = session
        } else {
            let cfg = URLSessionConfiguration.default
            cfg.waitsForConnectivity = true
            cfg.timeoutIntervalForRequest = 30
            self.session = URLSession(configuration: cfg)
        }
    }

    public static func sha256Hex(of data: Data) -> String {
        let digest = SHA256.hash(data: data)
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    public static func sha256Hex(ofFile url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = try handle.read(upToCount: 4 * 1024 * 1024) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    public func uploadFile(
        sessionId: String,
        fileURL: URL,
        remoteFilename: String? = nil,
        rollingSegment: Bool = false,
        isFinal: Bool = true,
        chunkSize: Int = ChunkedUploader.defaultChunkSize,
        onProgress: ((Int64, Int64) -> Void)? = nil
    ) async throws -> UploadResult {
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            throw UploadError.fileNotFound(fileURL.path)
        }
        let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        let totalSize = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        let filename = remoteFilename ?? fileURL.lastPathComponent
        if totalSize <= 0 {
            throw UploadError.emptyFile(filename)
        }
        let wholeSha = try Self.sha256Hex(ofFile: fileURL)

        // 1. POST /api/upload/init
        var initPayload: [String: Any] = [
            "sessionId": sessionId,
            "filename": filename,
            "totalSizeBytes": totalSize
        ]
        if rollingSegment {
            initPayload["rollingSegment"] = true
        }
        let initBody = try JSONSerialization.data(withJSONObject: initPayload)
        var initReq = URLRequest(url: baseURL.appendingPathComponent("api/upload/init"))
        initReq.httpMethod = "POST"
        initReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        initReq.setValue(deviceId, forHTTPHeaderField: "x-device-id")
        initReq.setValue(deviceSecret, forHTTPHeaderField: "x-device-secret")
        initReq.httpBody = initBody

        let (initData, initResp) = try await session.data(for: initReq)
        guard let initHTTP = initResp as? HTTPURLResponse else { throw UploadError.invalidResponse }
        try Self.checkStatus(initHTTP.statusCode, data: initData)

        let initJSON = (try? JSONSerialization.jsonObject(with: initData) as? [String: Any]) ?? [:]
        if (initJSON["alreadyComplete"] as? Bool) == true {
            onProgress?(totalSize, totalSize)
            return UploadResult(sessionId: sessionId, filename: filename, sha256: wholeSha, totalSizeBytes: totalSize, alreadyComplete: true)
        }

        let serverChunkSize = (initJSON["chunkSizeBytes"] as? Int) ?? chunkSize
        let effectiveChunk = max(1, min(chunkSize, serverChunkSize))
        var offset = (initJSON["nextOffsetBytes"] as? NSNumber)?.int64Value ?? 0
        onProgress?(offset, totalSize)

        // 2. PUT /api/upload/chunk from exact resume offset
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(offset))

        while offset < totalSize {
            let chunk = try handle.read(upToCount: effectiveChunk) ?? Data()
            if chunk.isEmpty { break }
            let chunkSha = Self.sha256Hex(of: chunk)

            var components = URLComponents(url: baseURL.appendingPathComponent("api/upload/chunk"), resolvingAgainstBaseURL: false)!
            var items = [
                URLQueryItem(name: "sessionId", value: sessionId),
                URLQueryItem(name: "filename", value: filename),
                URLQueryItem(name: "offset", value: String(offset))
            ]
            if rollingSegment {
                items.append(URLQueryItem(name: "rollingSegment", value: "1"))
            }
            components.queryItems = items
            var req = URLRequest(url: components.url!)
            req.httpMethod = "PUT"
            req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            req.setValue(deviceId, forHTTPHeaderField: "x-device-id")
            req.setValue(deviceSecret, forHTTPHeaderField: "x-device-secret")
            req.setValue(chunkSha, forHTTPHeaderField: "x-chunk-sha256")
            req.httpBody = chunk

            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse else { throw UploadError.invalidResponse }
            try Self.checkStatus(http.statusCode, data: data)

            let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            offset = (json["nextOffsetBytes"] as? NSNumber)?.int64Value ?? (offset + Int64(chunk.count))
            onProgress?(offset, totalSize)
        }

        // 3. POST /api/upload/complete
        let completeBody = try JSONSerialization.data(withJSONObject: [
            "sessionId": sessionId,
            "filename": filename,
            "sha256": wholeSha,
            "totalSizeBytes": totalSize,
            "isFinal": isFinal
        ])
        var completeReq = URLRequest(url: baseURL.appendingPathComponent("api/upload/complete"))
        completeReq.httpMethod = "POST"
        completeReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        completeReq.setValue(deviceId, forHTTPHeaderField: "x-device-id")
        completeReq.setValue(deviceSecret, forHTTPHeaderField: "x-device-secret")
        completeReq.httpBody = completeBody

        let (completeData, completeResp) = try await session.data(for: completeReq)
        guard let completeHTTP = completeResp as? HTTPURLResponse else { throw UploadError.invalidResponse }
        try Self.checkStatus(completeHTTP.statusCode, data: completeData)

        return UploadResult(sessionId: sessionId, filename: filename, sha256: wholeSha, totalSizeBytes: totalSize, alreadyComplete: false)
    }

    private static func checkStatus(_ code: Int, data: Data) throws {
        if (200..<300).contains(code) { return }
        let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let msg = (json["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: code)
        switch code {
        case 401: throw UploadError.unauthorized
        case 409: throw UploadError.pausedWhileRecording
        case 507: throw UploadError.macDiskLow(msg)
        default: throw UploadError.rejected(statusCode: code, message: msg)
        }
    }
}
