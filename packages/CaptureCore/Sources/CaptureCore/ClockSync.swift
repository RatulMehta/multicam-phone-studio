import Foundation

/// Tracks monotonic host time vs. coordinator monotonic time (Mac nanoseconds).
/// Never compares wall clocks (PLAN.md Section 4.2).
public final class ClockSync: @unchecked Sendable {
    private let lock = NSLock()
    private var bestRttNs: UInt64 = .max
    /// macTimeNs ≈ phoneUptimeNs + offsetNs
    private var offsetNs: Int64 = 0
    private var hasMeasurement = false

    public init() {}

    public static func uptimeNs() -> UInt64 {
        DispatchTime.now().uptimeNanoseconds
    }

    /// Updates clock offset using a lowest-RTT sample from CLOCK_PING / CLOCK_PONG.
    public func recordSample(macSendNs: Int64, phoneReceiveNs: UInt64, phoneSendNs: UInt64, macReceiveNs: Int64) {
        let rtt = max(0, (macReceiveNs - macSendNs) - Int64(phoneSendNs &- phoneReceiveNs))
        let rttU = UInt64(rtt)
        let midpointMac = macSendNs + (macReceiveNs - macSendNs) / 2
        let midpointPhone = Int64(phoneReceiveNs &+ (phoneSendNs &- phoneReceiveNs) / 2)
        let sampleOffset = midpointMac - midpointPhone

        lock.lock()
        defer { lock.unlock() }
        if !hasMeasurement || rttU < bestRttNs {
            bestRttNs = rttU
            offsetNs = sampleOffset
            hasMeasurement = true
        }
    }

    /// Sets offset directly (useful in tests and simulator).
    public func setOffsetForTesting(offsetNs: Int64, rttNs: UInt64 = 2_000_000) {
        lock.lock()
        defer { lock.unlock() }
        self.offsetNs = offsetNs
        self.bestRttNs = rttNs
        self.hasMeasurement = true
    }

    public func estimatedMacNowNs(phoneNowNs: UInt64 = ClockSync.uptimeNs()) -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        return Int64(phoneNowNs) &+ offsetNs
    }

    public func localDelaySeconds(untilMacTimeNs targetMacNs: Int64, phoneNowNs: UInt64 = ClockSync.uptimeNs()) -> Double {
        let nowMac = estimatedMacNowNs(phoneNowNs: phoneNowNs)
        let diffNs = targetMacNs - nowMac
        return Double(diffNs) / 1_000_000_000.0
    }

    /// Returns true if a `START_AT` command is still within its validity window (default 30s).
    public func isStartCommandValid(macStartTimeNs: Int64, validForSec: Double = 30.0, phoneNowNs: UInt64 = ClockSync.uptimeNs()) -> Bool {
        let nowMac = estimatedMacNowNs(phoneNowNs: phoneNowNs)
        let latenessSec = Double(nowMac - macStartTimeNs) / 1_000_000_000.0
        return latenessSec <= validForSec
    }

    public var isSynced: Bool {
        lock.lock()
        defer { lock.unlock() }
        return hasMeasurement
    }

    public var bestRttMs: Double? {
        lock.lock()
        defer { lock.unlock() }
        return hasMeasurement ? Double(bestRttNs) / 1_000_000.0 : nil
    }
}
