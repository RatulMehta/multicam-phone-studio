import Foundation

struct ProbeLaunchConfig {
    let macURL: String?
    let autoStart: Bool
    let durationSeconds: Double?
    let crashAfterSeconds: Double?
    let bitrateMbps: Int

    static func current() -> ProbeLaunchConfig {
        let args = ProcessInfo.processInfo.arguments
        func value(after flag: String) -> String? {
            guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
            return args[idx + 1]
        }
        let macURL = value(after: "--probe-mac-url")
        let autoStart = args.contains("--probe-autostart")
        let duration = value(after: "--probe-duration").flatMap(Double.init)
        let crashAfter = value(after: "--probe-crash-after").flatMap(Double.init)
        let bitrate = value(after: "--probe-bitrate-mbps").flatMap(Int.init) ?? 12
        return ProbeLaunchConfig(
            macURL: macURL,
            autoStart: autoStart,
            durationSeconds: duration,
            crashAfterSeconds: crashAfter,
            bitrateMbps: bitrate == 8 ? 8 : 12
        )
    }
}

enum BootInfo {
    static func bootIdentifier() -> String {
        var tv = timeval()
        var size = MemoryLayout<timeval>.stride
        var mib: [Int32] = [CTL_KERN, KERN_BOOTTIME]
        let rc = sysctl(&mib, 2, &tv, &size, nil, 0)
        if rc == 0 {
            return "\(tv.tv_sec).\(tv.tv_usec)"
        }
        return "unknown"
    }

    static func freeDiskBytes() -> Int64 {
        let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        do {
            let vals = try url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey])
            if let important = vals.volumeAvailableCapacityForImportantUsage {
                return important
            }
            if let avail = vals.volumeAvailableCapacity {
                return Int64(avail)
            }
        } catch {}
        return -1
    }

    static func thermalLabel(_ state: ProcessInfo.ThermalState) -> String {
        switch state {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "unknown"
        }
    }
}
