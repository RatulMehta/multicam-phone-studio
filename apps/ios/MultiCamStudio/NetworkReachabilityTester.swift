import Foundation

final class NetworkReachabilityTester: ObservableObject {
    @Published var httpResult = "Not tested"
    @Published var wsResult = "Not tested"
    @Published var testing = false

    func run(macURLString: String) {
        let trimmed = macURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let baseURL = URL(string: trimmed) else {
            httpResult = "Invalid URL: \(trimmed)"
            return
        }
        testing = true
        httpResult = "Testing..."
        wsResult = "Testing..."

        let cfg = URLSessionConfiguration.default
        cfg.waitsForConnectivity = true
        cfg.timeoutIntervalForRequest = 8
        cfg.timeoutIntervalForResource = 10
        let session = URLSession(configuration: cfg)

        let healthURL = baseURL.appendingPathComponent("health")
        session.dataTask(with: healthURL) { data, resp, err in
            let httpStatus: String
            if let err = err {
                httpStatus = "FAIL: \(err.localizedDescription)"
            } else if let http = resp as? HTTPURLResponse {
                let body = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                httpStatus = "HTTP \(http.statusCode): \(body.prefix(120))"
            } else {
                httpStatus = "Unexpected response"
            }
            DispatchQueue.main.async {
                self.httpResult = httpStatus
            }
            self.writeResultFile(http: httpStatus, ws: self.wsResult)
        }.resume()

        var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        comps?.scheme = (baseURL.scheme == "https") ? "wss" : "ws"
        comps?.path = "/ws/probe"
        if let wsURL = comps?.url {
            let task = session.webSocketTask(with: wsURL)
            task.resume()
            task.send(.string("{\"type\":\"PROBE_PING\"}")) { err in
                if let err = err {
                    DispatchQueue.main.async {
                        self.wsResult = "FAIL: \(err.localizedDescription)"
                        self.testing = false
                        self.writeResultFile(http: self.httpResult, ws: self.wsResult)
                    }
                    task.cancel(with: .normalClosure, reason: nil)
                    return
                }
                task.receive { res in
                    let msg: String
                    switch res {
                    case .success(let m):
                        switch m {
                        case .string(let s): msg = "OK: \(s.prefix(120))"
                        case .data(let d): msg = "OK: \(d.count) bytes"
                        @unknown default: msg = "OK"
                        }
                    case .failure(let e):
                        msg = "FAIL: \(e.localizedDescription)"
                    }
                    DispatchQueue.main.async {
                        self.wsResult = msg
                        self.testing = false
                        self.writeResultFile(http: self.httpResult, ws: self.wsResult)
                    }
                    task.cancel(with: .normalClosure, reason: nil)
                }
            }
        }
    }

    private func writeResultFile(http: String, ws: String) {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        let url = docs.appendingPathComponent("probe-network.json")
        let obj: [String: Any] = [
            "timestamp": ISO8601DateFormatter().string(from: Date()),
            "http": http,
            "ws": ws,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: obj, options: .prettyPrinted) {
            try? data.write(to: url)
        }
    }
}
