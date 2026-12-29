import AVFoundation
import CoreAudio
import Foundation

// MARK: - CoreAudio Device Helpers

struct InputDeviceInfo {
    let id: AudioDeviceID
    let name: String
    let inputChannels: UInt32
    let sampleRate: Double
}

func getAudioStringProperty(deviceID: AudioDeviceID, selector: AudioObjectPropertySelector) -> String? {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var cfString: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &cfString)
    guard status == noErr, let str = cfString?.takeRetainedValue() else { return nil }
    return str as String
}

func getInputChannelCount(deviceID: AudioDeviceID) -> UInt32 {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: kAudioDevicePropertyScopeInput,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &size) == noErr, size > 0 else {
        return 0
    }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    let bufferListPtr = raw.assumingMemoryBound(to: AudioBufferList.self)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, bufferListPtr) == noErr else {
        return 0
    }
    let buffers = UnsafeMutableAudioBufferListPointer(bufferListPtr)
    return buffers.reduce(0) { $0 + $1.mNumberChannels }
}

func getNominalSampleRate(deviceID: AudioDeviceID) -> Double {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyNominalSampleRate,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var rate: Double = 0
    var size = UInt32(MemoryLayout<Double>.size)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &rate) == noErr else {
        return 48000
    }
    return rate
}

func listInputDevices() -> [InputDeviceInfo] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else {
        return []
    }
    let count = Int(size) / MemoryLayout<AudioDeviceID>.size
    var ids = [AudioDeviceID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else {
        return []
    }

    var result: [InputDeviceInfo] = []
    for id in ids {
        let channels = getInputChannelCount(deviceID: id)
        guard channels > 0 else { continue }
        let name = getAudioStringProperty(deviceID: id, selector: kAudioObjectPropertyName) ?? "Device \(id)"
        let rate = getNominalSampleRate(deviceID: id)
        result.append(InputDeviceInfo(id: id, name: name, inputChannels: channels, sampleRate: rate))
    }
    return result
}

func resolveDevice(query: String, devices: [InputDeviceInfo]) -> InputDeviceInfo? {
    if query.isEmpty || query.lowercased() == "default" {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var defaultID: AudioDeviceID = 0
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        if AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &defaultID) == noErr {
            return devices.first { $0.id == defaultID }
        }
        return devices.first
    }
    if let exact = devices.first(where: { $0.name == query }) {
        return exact
    }
    if let ci = devices.first(where: { $0.name.lowercased() == query.lowercased() }) {
        return ci
    }
    if let partial = devices.first(where: { $0.name.lowercased().contains(query.lowercased()) }) {
        return partial
    }
    return nil
}

func logErr(_ msg: String) {
    let data = Data((msg + "\n").utf8)
    FileHandle.standardError.write(data)
}

// MARK: - CLI Parsing

var deviceQuery = ""
var outputPath = ""
var targetSampleRate: Double = 48000
var listOnly = false

let args = CommandLine.arguments
var i = 1
while i < args.count {
    switch args[i] {
    case "--list":
        listOnly = true
    case "--device":
        if i + 1 < args.count { deviceQuery = args[i + 1]; i += 1 }
    case "--output":
        if i + 1 < args.count { outputPath = args[i + 1]; i += 1 }
    case "--sample-rate":
        if i + 1 < args.count, let r = Double(args[i + 1]), r > 0 { targetSampleRate = r; i += 1 }
    default:
        break
    }
    i += 1
}

let inputDevices = listInputDevices()

if listOnly {
    for (idx, d) in inputDevices.enumerated() {
        print("[\(idx)] \(d.name) (id=\(d.id), ch=\(d.inputChannels), sr=\(Int(d.sampleRate)))")
    }
    exit(0)
}

guard !outputPath.isEmpty else {
    logErr("ERROR: --output <path.wav> is required")
    exit(2)
}

guard let selectedDevice = resolveDevice(query: deviceQuery, devices: inputDevices) else {
    logErr("ERROR: Audio input device not found for '\(deviceQuery)'. Available:")
    for d in inputDevices {
        logErr("  - \(d.name) (ch=\(d.inputChannels), sr=\(Int(d.sampleRate)))")
    }
    exit(3)
}

// MARK: - Native AVAudioEngine Capture (no ffmpeg avfoundation / no aresample=async=1)

let engine = AVAudioEngine()
let inputNode = engine.inputNode

// Bind inputNode explicitly to the selected CoreAudio device BEFORE reading its format.
var devID = selectedDevice.id
guard let audioUnit = inputNode.audioUnit else {
    logErr("ERROR: Could not access inputNode audioUnit")
    exit(4)
}
let setStatus = AudioUnitSetProperty(
    audioUnit,
    kAudioOutputUnitProperty_CurrentDevice,
    kAudioUnitScope_Global,
    0,
    &devID,
    UInt32(MemoryLayout<AudioDeviceID>.size)
)
if setStatus != noErr {
    logErr("ERROR: Failed to select CoreAudio device '\(selectedDevice.name)' (OSStatus \(setStatus))")
    exit(4)
}

let hwFormat = inputNode.outputFormat(forBus: 0)
let outChannels = min(max(selectedDevice.inputChannels, 1), 2)

guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
    logErr("ERROR: Invalid hardware format for '\(selectedDevice.name)': \(hwFormat)")
    exit(5)
}

// Target output WAV format: 16-bit signed linear PCM at targetSampleRate (default 48 kHz)
let fileSettings: [String: Any] = [
    AVFormatIDKey: kAudioFormatLinearPCM,
    AVSampleRateKey: targetSampleRate,
    AVNumberOfChannelsKey: Int(outChannels),
    AVLinearPCMBitDepthKey: 16,
    AVLinearPCMIsFloatKey: false,
    AVLinearPCMIsBigEndianKey: false,
    AVLinearPCMIsNonInterleaved: false,
]

let outputURL = URL(fileURLWithPath: outputPath)
try? FileManager.default.removeItem(at: outputURL)

guard let outFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: targetSampleRate,
    channels: AVAudioChannelCount(outChannels),
    interleaved: true
) else {
    logErr("ERROR: Could not create output AVAudioFormat")
    exit(5)
}

let needsConverter = (hwFormat.sampleRate != targetSampleRate)
    || (hwFormat.channelCount != outChannels)
    || (hwFormat.commonFormat != .pcmFormatInt16)
    || (!hwFormat.isInterleaved)

let converter: AVAudioConverter? = needsConverter ? AVAudioConverter(from: hwFormat, to: outFormat) : nil
if needsConverter && converter == nil {
    logErr("ERROR: Could not create AVAudioConverter from \(hwFormat) to \(outFormat)")
    exit(5)
}

var audioFile: AVAudioFile?
do {
    audioFile = try AVAudioFile(
        forWriting: outputURL,
        settings: fileSettings,
        commonFormat: .pcmFormatInt16,
        interleaved: true
    )
} catch {
    logErr("ERROR: Could not open output WAV '\(outputPath)': \(error)")
    exit(6)
}

let writeQueue = DispatchQueue(label: "com.multicam.audio.write")
var framesWritten: Int64 = 0
var writeErrorCount: Int = 0
var isStopping = false

inputNode.installTap(onBus: 0, bufferSize: 4096, format: hwFormat) { buffer, _ in
    guard buffer.frameLength > 0 else { return }

    if let converter = converter {
        let ratio = targetSampleRate / hwFormat.sampleRate
        let outCap = max(AVAudioFrameCount(Double(buffer.frameLength) * ratio + 64), 1024)
        guard let converted = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: outCap) else { return }

        var supplied = false
        var convErr: NSError?
        let status = converter.convert(to: converted, error: &convErr) { _, outStatus in
            if supplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            outStatus.pointee = .haveData
            return buffer
        }
        if status == .error {
            writeErrorCount += 1
            if writeErrorCount <= 5 {
                logErr("WARN: convert error: \(convErr?.localizedDescription ?? "unknown")")
            }
            return
        }
        guard converted.frameLength > 0 else { return }
        writeQueue.async {
            guard !isStopping, let file = audioFile else { return }
            do {
                try file.write(from: converted)
                framesWritten += Int64(converted.frameLength)
            } catch {
                writeErrorCount += 1
                if writeErrorCount <= 5 {
                    logErr("WARN: write error: \(error)")
                }
            }
        }
    } else {
        writeQueue.async {
            guard !isStopping, let file = audioFile else { return }
            do {
                try file.write(from: buffer)
                framesWritten += Int64(buffer.frameLength)
            } catch {
                writeErrorCount += 1
                if writeErrorCount <= 5 {
                    logErr("WARN: write error: \(error)")
                }
            }
        }
    }
}

engine.prepare()
do {
    try engine.start()
} catch {
    logErr("ERROR: Failed to start AVAudioEngine: \(error)")
    exit(7)
}

logErr(
    "RECORDING_STARTED device=\"\(selectedDevice.name)\" id=\(selectedDevice.id) "
    + "hwRate=\(Int(hwFormat.sampleRate)) hwCh=\(hwFormat.channelCount) "
    + "outRate=\(Int(targetSampleRate)) outCh=\(outChannels) output=\"\(outputPath)\""
)
fflush(stderr)

// MARK: - Clean Shutdown (SIGTERM, SIGINT, or stdin 'q' / EOF)

var didShutdown = false
func shutdown() {
    guard !didShutdown else { return }
    didShutdown = true
    inputNode.removeTap(onBus: 0)
    engine.stop()
    writeQueue.sync {
        isStopping = true
        audioFile = nil
    }
    let duration = Double(framesWritten) / targetSampleRate
    logErr(
        String(
            format: "RECORDING_STOPPED frames=%lld duration=%.3fs errors=%d",
            framesWritten,
            duration,
            writeErrorCount
        )
    )
    fflush(stderr)
    exit(0)
}

signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)

let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
termSource.setEventHandler { shutdown() }
termSource.resume()

let intSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
intSource.setEventHandler { shutdown() }
intSource.resume()

let stdinSource = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
stdinSource.setEventHandler {
    var buf = [UInt8](repeating: 0, count: 64)
    let n = read(STDIN_FILENO, &buf, buf.count)
    if n <= 0 {
        shutdown()
        return
    }
    if let text = String(bytes: buf.prefix(n), encoding: .utf8), text.contains("q") {
        shutdown()
    }
}
stdinSource.resume()

dispatchMain()
