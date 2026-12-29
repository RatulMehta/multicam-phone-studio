import Foundation
import AVFoundation
import CoreMedia
import Darwin

final class TimingLogger {
    private let fileHandle: FileHandle
    private let queue = DispatchQueue(label: "com.multicamstudio.timing-log")
    private let encoder = JSONEncoder()
    private let bootId: String
    private var lineCount = 0

    init(url: URL, bootId: String) throws {
        self.bootId = bootId
        FileManager.default.createFile(atPath: url.path, contents: nil)
        self.fileHandle = try FileHandle(forWritingTo: url)
    }

    func log(_ dict: [String: Any]) {
        var payload = dict
        payload["bootId"] = bootId
        payload["hostTimeSec"] = CMClockGetTime(CMClockGetHostTimeClock()).seconds
        payload["machContinuousNs"] = mach_continuous_time_ns()
        queue.async { [weak self] in
            guard let self = self else { return }
            if let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
               let newline = "\n".data(using: .utf8) {
                self.fileHandle.write(data)
                self.fileHandle.write(newline)
                self.lineCount += 1
            }
        }
    }

    func flush() {
        queue.async { [weak self] in
            try? self?.fileHandle.synchronize()
        }
    }

    func close() {
        queue.sync {
            try? self.fileHandle.synchronize()
            try? self.fileHandle.close()
        }
    }

    private func mach_continuous_time_ns() -> UInt64 {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        let ticks = mach_continuous_time()
        guard info.denom != 0 else { return ticks }
        return (ticks &* UInt64(info.numer)) / UInt64(info.denom)
    }
}
