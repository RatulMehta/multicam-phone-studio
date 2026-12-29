import Foundation

public struct PairingResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let deviceId: String
    public let name: String
    public let secret: String
    public let protocolVersion: String
    public let wsUrl: String
}

/// Handles QR pairing (`POST /api/device/pair`) and WebSocket messaging to the Mac coordinator.
public final class CoordinatorClient: @unchecked Sendable {
    public var onMessage: ((ProtocolMessage) -> Void)?
    public var onConnectionStateChange: ((ConnectionState) -> Void)?

    private let session: URLSession
    private var webSocketTask: URLSessionWebSocketTask?
    private var pingTimer: DispatchSourceTimer?
    private var reconnectWorkItem: DispatchWorkItem?
    private let reconnectQueue = DispatchQueue(label: "com.multicamstudio.coordinator.reconnect")
    private let lock = NSLock()
    private var currentWSURL: URL?
    private var deviceId: String?
    private var secret: String?
    private var shouldStayConnected = false
    private var reconnectAttempt = 0
    private var receiveLoopRunning = false

    public init(session: URLSession? = nil) {
        if let session = session {
            self.session = session
        } else {
            let cfg = URLSessionConfiguration.default
            cfg.waitsForConnectivity = true
            cfg.timeoutIntervalForRequest = 15
            self.session = URLSession(configuration: cfg)
        }
    }

    public func pair(qr: PairingQRData, deviceId: String, name: String, capabilities: DeviceCapabilities) async throws -> PairingResult {
        guard isProtocolCompatible(qr.protocolVersion) else {
            throw ProtocolValidationError.incompatibleMajorVersion(received: qr.protocolVersion, expectedMajor: currentProtocolMajor)
        }
        let url = URL(string: "http://\(qr.host):\(qr.port)/api/device/pair")!
        let capData = try JSONEncoder().encode(capabilities)
        let capObj = try JSONSerialization.jsonObject(with: capData)
        let body: [String: Any] = [
            "token": qr.token,
            "deviceId": deviceId,
            "name": name,
            "protocolVersion": currentProtocolVersion,
            "isSimulated": capabilities.isSimulated,
            "capabilities": capObj
        ]
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String ?? "Pairing failed"
            throw NSError(domain: "CoordinatorClient", code: (resp as? HTTPURLResponse)?.statusCode ?? -1, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        return try JSONDecoder().decode(PairingResult.self, from: data)
    }

    public func connect(wsURL: URL, deviceId: String, secret: String) {
        lock.lock()
        self.currentWSURL = wsURL
        self.deviceId = deviceId
        self.secret = secret
        self.shouldStayConnected = true
        self.reconnectAttempt = 0
        self.reconnectWorkItem?.cancel()
        self.reconnectWorkItem = nil
        lock.unlock()
        openSocket()
    }

    public func reconnectNow() {
        lock.lock()
        let canReconnect = self.shouldStayConnected && self.currentWSURL != nil && self.deviceId != nil && self.secret != nil
        self.reconnectAttempt = 0
        self.reconnectWorkItem?.cancel()
        self.reconnectWorkItem = nil
        lock.unlock()
        if canReconnect {
            openSocket()
        }
    }

    public func disconnect() {
        lock.lock()
        self.shouldStayConnected = false
        self.reconnectAttempt = 0
        self.reconnectWorkItem?.cancel()
        self.reconnectWorkItem = nil
        lock.unlock()
        cancelActiveSocket()
        onConnectionStateChange?(.PAIRED_OFFLINE)
    }

    private func openSocket() {
        cancelActiveSocket()
        lock.lock()
        guard let wsURL = self.currentWSURL,
              let deviceId = self.deviceId,
              let secret = self.secret,
              self.shouldStayConnected else {
            lock.unlock()
            return
        }
        lock.unlock()

        var req = URLRequest(url: wsURL)
        req.setValue(deviceId, forHTTPHeaderField: "x-device-id")
        req.setValue(secret, forHTTPHeaderField: "x-device-secret")

        let task = session.webSocketTask(with: req)
        lock.lock()
        self.webSocketTask = task
        lock.unlock()
        task.resume()
        onConnectionStateChange?(.ONLINE)
        startReceiveLoop(task: task)
        startPingTimer(task: task)
    }

    private func cancelActiveSocket() {
        lock.lock()
        self.pingTimer?.cancel()
        self.pingTimer = nil
        self.receiveLoopRunning = false
        let oldTask = self.webSocketTask
        self.webSocketTask = nil
        lock.unlock()
        oldTask?.cancel(with: .goingAway, reason: nil)
    }

    private func startPingTimer(task: URLSessionWebSocketTask) {
        let timer = DispatchSource.makeTimerSource(queue: reconnectQueue)
        timer.schedule(deadline: .now() + 15, repeating: 15)
        timer.setEventHandler { [weak self, weak task] in
            guard let self = self, let task = task else { return }
            self.lock.lock()
            let isCurrent = self.webSocketTask === task
            self.lock.unlock()
            guard isCurrent else { return }
            task.sendPing { [weak self, weak task] error in
                guard error != nil, let self = self, let task = task else { return }
                self.handleSocketFailure(task: task)
            }
        }
        lock.lock()
        self.pingTimer?.cancel()
        self.pingTimer = timer
        lock.unlock()
        timer.resume()
    }

    private func handleSocketFailure(task: URLSessionWebSocketTask) {
        lock.lock()
        guard self.webSocketTask === task else {
            lock.unlock()
            return
        }
        self.receiveLoopRunning = false
        self.pingTimer?.cancel()
        self.pingTimer = nil
        self.webSocketTask = nil
        let stayConnected = self.shouldStayConnected
        lock.unlock()

        onConnectionStateChange?(.PAIRED_OFFLINE)
        if stayConnected {
            scheduleReconnect()
        }
    }

    private func scheduleReconnect() {
        lock.lock()
        guard self.shouldStayConnected else {
            lock.unlock()
            return
        }
        self.reconnectWorkItem?.cancel()
        let attempt = self.reconnectAttempt
        self.reconnectAttempt = min(attempt + 1, 5)
        let delays: [Double] = [0.5, 1.0, 2.0, 4.0, 5.0]
        let delay = delays[min(attempt, delays.count - 1)]
        let item = DispatchWorkItem { [weak self] in
            self?.openSocket()
        }
        self.reconnectWorkItem = item
        lock.unlock()
        reconnectQueue.asyncAfter(deadline: .now() + delay, execute: item)
    }

    public func send(_ message: ProtocolMessage) {
        lock.lock()
        let task = self.webSocketTask
        lock.unlock()
        guard let task = task,
              let data = try? message.encodeJSON(),
              let text = String(data: data, encoding: .utf8) else {
            return
        }
        task.send(.string(text)) { _ in }
    }

    private func startReceiveLoop(task: URLSessionWebSocketTask) {
        lock.lock()
        guard self.webSocketTask === task else {
            lock.unlock()
            return
        }
        self.receiveLoopRunning = true
        lock.unlock()

        task.receive { [weak self, weak task] result in
            guard let self = self, let task = task else { return }
            self.lock.lock()
            let active = self.receiveLoopRunning && self.webSocketTask === task
            self.lock.unlock()
            guard active else { return }

            switch result {
            case .success(let message):
                self.lock.lock()
                self.reconnectAttempt = 0
                self.lock.unlock()
                if case .string(let text) = message, let data = text.data(using: .utf8) {
                    if let decoded = try? ProtocolMessage.decodeValidated(from: data) {
                        self.onMessage?(decoded)
                    }
                }
                self.startReceiveLoop(task: task)
            case .failure:
                self.handleSocketFailure(task: task)
            }
        }
    }
}
