import SwiftUI
import UIKit

/// Preserved Stage 0 hardware probe screen (CLI install, format, and reachability tests).
struct ProbeView: View {
    @StateObject private var recorder = ProbeRecorder()
    @StateObject private var netTest = NetworkReachabilityTester()
    @State private var macURL = "http://10.0.0.208:8420"
    @State private var didRunLaunchArgs = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                headerRow
                formatCard
                controlsCard
                networkCard
                takesCard
            }
            .padding(14)
        }
        .background(Color.black.ignoresSafeArea())
        .foregroundColor(.white)
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = true
            guard !didRunLaunchArgs else { return }
            didRunLaunchArgs = true
            let cfg = ProbeLaunchConfig.current()
            recorder.dumpDiagnosticStatus(extra: ["phase": "on_appear", "autoStart": cfg.autoStart])
            if let url = cfg.macURL {
                macURL = url
                netTest.run(macURLString: url)
            }
            if cfg.autoStart {
                recorder.requestPermissionsAndConfigure(bitrateMbps: cfg.bitrateMbps) { ok in
                    if ok {
                        recorder.startRecording(
                            durationSeconds: cfg.durationSeconds,
                            crashAfterSeconds: cfg.crashAfterSeconds
                        )
                    }
                }
            }
        }
    }

    private var headerRow: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("MultiCam Studio — Stage 0 Probe")
                    .font(.headline)
                Text("\(UIDevice.current.name) • iOS \(UIDevice.current.systemVersion) • Thermal: \(recorder.thermalState)")
                    .font(.caption)
                    .foregroundColor(.gray)
            }
            Spacer()
            Text(recorder.isRecording ? "RECORDING" : "STANDBY")
                .font(.caption.bold())
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(recorder.isRecording ? Color.red : Color.gray.opacity(0.35))
                .cornerRadius(6)
        }
    }

    private var formatCard: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Status: \(recorder.statusMessage)")
                .font(.subheadline.bold())
                .foregroundColor(recorder.formatReport.ok ? .green : .orange)
            if let alert = recorder.healthAlert {
                Text(alert)
                    .font(.subheadline.bold())
                    .foregroundColor(.red)
            }
            Text("Video: \(recorder.formatReport.dimensions) \(recorder.formatReport.pixelFormat) \(recorder.formatReport.fpsRange) fps | HDR=\(recorder.formatReport.hdrEnabled ? "ON" : "OFF") | \(recorder.formatReport.colorSpace) | Stab=\(recorder.formatReport.stabilization)")
                .font(.caption)
            Text("Audio: \(recorder.formatReport.audioRoute) | \(Int(recorder.formatReport.audioSampleRate)) Hz | \(recorder.formatReport.audioChannels) ch")
                .font(.caption)
            Text(String(format: "Battery: %.0f%% (%@) | Free: %.2f GB | IdleTimerOff: %@",
                        recorder.batteryLevel >= 0 ? recorder.batteryLevel * 100 : -1,
                        recorder.batteryState,
                        Double(recorder.freeDiskBytes) / 1_073_741_824.0,
                        UIApplication.shared.isIdleTimerDisabled ? "YES" : "NO"))
                .font(.caption)
                .foregroundColor(.gray)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(white: 0.12))
        .cornerRadius(8)
    }

    private var controlsCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Button("Configure & Verify") {
                    recorder.requestPermissionsAndConfigure() { _ in }
                }
                .buttonStyle(.bordered)
                .disabled(recorder.isRecording)

                if recorder.isRecording {
                    Button("Stop Recording") {
                        recorder.stopRecording(reason: "manual")
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.red)
                } else {
                    Button("Start Recording") {
                        recorder.startRecording()
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.green)
                }
            }
            HStack(spacing: 16) {
                Text(String(format: "Elapsed: %.1fs", recorder.elapsedSeconds))
                Text("Frames: \(recorder.videoFramesWritten)")
                Text("Audio samples: \(recorder.audioSamplesWritten)")
                Text("Drops: \(recorder.droppedFrames)")
                    .foregroundColor(recorder.droppedFrames > 0 ? .red : .green)
                Text(String(format: "Size: %.2f MB", Double(recorder.currentFileBytes) / 1_048_576.0))
            }
            .font(.caption.monospacedDigit())
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(white: 0.12))
        .cornerRadius(8)
    }

    private var networkCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Mac HTTP/WS Reachability (Stage 0)")
                .font(.subheadline.bold())
            HStack {
                TextField("http://10.0.0.208:8420", text: $macURL)
                    .textFieldStyle(.roundedBorder)
                    .autocapitalization(.none)
                    .disableAutocorrection(true)
                    .foregroundColor(.black)
                Button("Test") {
                    netTest.run(macURLString: macURL)
                }
                .buttonStyle(.bordered)
                .disabled(netTest.testing)
            }
            Text("HTTP: \(netTest.httpResult)").font(.caption).foregroundColor(netTest.httpResult.contains("HTTP 200") ? .green : .orange)
            Text("WS: \(netTest.wsResult)").font(.caption).foregroundColor(netTest.wsResult.hasPrefix("OK") ? .green : .orange)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(white: 0.12))
        .cornerRadius(8)
    }

    private var takesCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Takes on device (\(recorder.takes.count))")
                    .font(.subheadline.bold())
                Spacer()
                Button("Refresh") {
                    recorder.scanTakesAndRecover()
                }
                .font(.caption)
            }
            ForEach(recorder.takes) { take in
                HStack {
                    Text(take.id).font(.caption.monospaced())
                    Spacer()
                    Text(take.status).font(.caption.bold())
                        .foregroundColor(take.status == "RECORDED" ? .green : (take.status == "RECOVERED" ? .yellow : .red))
                    Text(String(format: "%.1fs / %.1f MB", take.durationSec, Double(take.fileSizeBytes) / 1_048_576.0))
                        .font(.caption)
                        .foregroundColor(.gray)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(white: 0.12))
        .cornerRadius(8)
    }
}
