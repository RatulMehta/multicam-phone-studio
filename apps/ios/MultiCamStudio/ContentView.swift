import CaptureCore
import SwiftUI
import UIKit

struct ContentView: View {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var vm = StudioViewModel()
    @State private var didCheckLaunchArgs = false
    @State private var showQRScanner = false
    @State private var showManualPair = false
    @State private var showSettingsSheet = false
    @State private var holdProgress: CGFloat = 0
    @State private var holdTimer: Timer?

    private let bgBlack = Color.black
    private let cardSurface = Color(red: 28/255, green: 28/255, blue: 30/255)
    private let elevatedSurface = Color(red: 44/255, green: 44/255, blue: 46/255)
    private let hairline = Color(red: 56/255, green: 56/255, blue: 58/255)
    private let accentBlue = Color(red: 10/255, green: 132/255, blue: 255/255)
    private let statusGreen = Color(red: 48/255, green: 209/255, blue: 88/255)
    private let statusRed = Color(red: 255/255, green: 69/255, blue: 58/255)
    private let statusAmber = Color(red: 255/255, green: 214/255, blue: 10/255)

    var body: some View {
        ZStack {
            bgBlack.ignoresSafeArea()

            if vm.identifyFlashing {
                Color.white.ignoresSafeArea()
                    .overlay(
                        VStack(spacing: 8) {
                            Text(vm.cameraName)
                                .font(.largeTitle.bold())
                            Text("IDENTIFY")
                                .font(.caption.weight(.semibold))
                                .tracking(2)
                        }
                        .foregroundColor(.black)
                    )
            } else if vm.dimBlackView && vm.currentScreen == .recording {
                bgBlack.ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture {
                        vm.dimBlackView = false
                        UIScreen.main.brightness = 0.6
                    }
                    .overlay(
                        Text("Recording · Tap to wake screen")
                            .font(.footnote)
                            .foregroundColor(Color(white: 0.35))
                    )
            } else {
                VStack(spacing: 0) {
                    headerBar
                    Rectangle().fill(hairline).frame(height: 1)

                    Group {
                        switch vm.currentScreen {
                        case .recording:
                            recordingConsole
                        case .transferring:
                            transferConsole
                        case .probe:
                            ProbeView()
                        case .pair, .permissions:
                            pairConsole
                        case .standby, .takes:
                            standbyConsole
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                    Rectangle().fill(hairline).frame(height: 1)
                    footerBar
                }
                .foregroundColor(.white)
            }
        }
        .preferredColorScheme(.dark)
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = true
            guard !didCheckLaunchArgs else { return }
            didCheckLaunchArgs = true
            let cfg = ProbeLaunchConfig.current()
            if cfg.autoStart || cfg.macURL != nil {
                vm.currentScreen = .probe
            } else if vm.connectionState != .UNPAIRED {
                vm.reconnectIfPaired()
            }
        }
        .onChange(of: scenePhase) { newPhase in
            if newPhase == .active && vm.currentScreen != .probe {
                vm.handleAppBecameActive()
            }
        }
        .onDisappear { cancelHoldStop() }
        .onOpenURL { url in vm.handlePairingURL(url) }
        .fullScreenCover(isPresented: $showQRScanner) {
            QRScannerSheet { url in vm.handlePairingURL(url) }
        }
        .sheet(isPresented: $showSettingsSheet) { settingsSheet }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "video.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(accentBlue)
                Text("MultiCam")
                    .font(.system(size: 17, weight: .semibold))
                Text(vm.cameraName)
                    .font(.system(size: 13))
                    .foregroundColor(Color(white: 0.6))
                    .lineLimit(1)
            }
            Spacer()
            statusPill
        }
        .padding(.horizontal, 16)
        .frame(height: 54)
        .background(bgBlack)
    }

    private var statusPill: some View {
        let isOnline = vm.connectionState == .ONLINE
        let isRec = vm.currentScreen == .recording
        let dotColor: Color = isRec ? statusRed : (isOnline ? statusGreen : statusAmber)
        let label = isRec ? "REC" : (isOnline ? "Online" : "Offline")
        return HStack(spacing: 6) {
            Circle().fill(dotColor).frame(width: 6, height: 6)
            Text(label).font(.system(size: 12, weight: .semibold))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(cardSurface)
        .overlay(RoundedRectangle(cornerRadius: 999).stroke(hairline, lineWidth: 1))
        .cornerRadius(999)
    }

    private var pairConsole: some View {
        ScrollView {
            VStack(spacing: 16) {
                VStack(spacing: 10) {
                    ZStack {
                        Circle().fill(accentBlue.opacity(0.14)).frame(width: 68, height: 68)
                        Image(systemName: "qrcode.viewfinder")
                            .font(.system(size: 28, weight: .medium))
                            .foregroundColor(accentBlue)
                    }
                    Text("Connect to your studio")
                        .font(.system(size: 22, weight: .semibold))
                    Text("Scan the QR code on your Mac dashboard to pair this iPhone over local Wi-Fi.")
                        .font(.system(size: 14))
                        .foregroundColor(Color(white: 0.62))
                        .multilineTextAlignment(.center)
                }
                .padding(.top, 12)

                Button {
                    showQRScanner = true
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "qrcode.viewfinder")
                        Text("Scan Pairing QR")
                    }
                    .font(.system(size: 16, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .frame(height: 50)
                    .background(accentBlue)
                    .foregroundColor(.white)
                    .cornerRadius(14)
                }

                Button {
                    withAnimation(.easeInOut(duration: 0.18)) { showManualPair.toggle() }
                } label: {
                    HStack {
                        Text("Enter code manually")
                            .font(.system(size: 14, weight: .medium))
                        Spacer()
                        Image(systemName: showManualPair ? "chevron.up" : "chevron.right")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundColor(Color(white: 0.55))
                    }
                    .padding(.horizontal, 14)
                    .frame(height: 46)
                    .background(cardSurface)
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(hairline, lineWidth: 1))
                    .cornerRadius(12)
                    .foregroundColor(.white)
                }

                if showManualPair {
                    VStack(spacing: 10) {
                        HStack(spacing: 10) {
                            TextField("Mac IP", text: $vm.macHost)
                                .keyboardType(.decimalPad)
                                .padding(12)
                                .background(elevatedSurface)
                                .cornerRadius(10)
                            TextField("Port", text: $vm.macPort)
                                .keyboardType(.numberPad)
                                .frame(width: 88)
                                .padding(12)
                                .background(elevatedSurface)
                                .cornerRadius(10)
                        }
                        TextField("Pairing Code", text: $vm.pairingCode)
                            .autocapitalization(.none)
                            .disableAutocorrection(true)
                            .padding(12)
                            .background(elevatedSurface)
                            .cornerRadius(10)
                        TextField("Camera Name", text: $vm.cameraName)
                            .padding(12)
                            .background(elevatedSurface)
                            .cornerRadius(10)
                        HStack(spacing: 10) {
                            Button("Pair & Connect") { vm.pairAndConnect() }
                                .frame(maxWidth: .infinity)
                                .frame(height: 44)
                                .background(accentBlue)
                                .foregroundColor(.white)
                                .cornerRadius(10)
                                .font(.system(size: 14, weight: .semibold))
                            Button("Reconnect") { vm.reconnectIfPaired() }
                                .frame(height: 44)
                                .padding(.horizontal, 14)
                                .background(elevatedSurface)
                                .foregroundColor(.white)
                                .cornerRadius(10)
                                .font(.system(size: 14, weight: .medium))
                        }
                    }
                    .padding(14)
                    .background(cardSurface)
                    .overlay(RoundedRectangle(cornerRadius: 14).stroke(hairline, lineWidth: 1))
                    .cornerRadius(14)
                }

                if let err = vm.errorMessage, !err.isEmpty {
                    Text(err).font(.system(size: 13)).foregroundColor(statusRed).frame(maxWidth: .infinity, alignment: .leading)
                }
                if !vm.statusMessage.isEmpty {
                    Text(vm.statusMessage).font(.system(size: 12)).foregroundColor(Color(white: 0.55)).frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(16)
        }
    }

    private var standbyConsole: some View {
        let health = vm.currentHealth()
        let isWarm = health.thermalState == .fair || health.thermalState == .serious || health.thermalState == .critical
        return VStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    HStack(spacing: 7) {
                        Circle().fill(vm.connectionState == .ONLINE ? statusGreen : statusAmber).frame(width: 7, height: 7)
                        Text(vm.connectionState == .ONLINE ? "Ready for take" : "Reconnecting")
                            .font(.system(size: 18, weight: .semibold))
                    }
                    Spacer()
                    Text("1080p · 30 fps")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundColor(Color(white: 0.62))
                }
                Text(vm.statusMessage.isEmpty ? "Waiting for Mac coordinator" : vm.statusMessage)
                    .font(.system(size: 13))
                    .foregroundColor(Color(white: 0.65))
                    .lineLimit(2)
                Rectangle().fill(hairline).frame(height: 1)
                HStack(spacing: 8) {
                    vitalPill(icon: "battery.100", text: "\(health.batteryPercent)%\(health.isCharging ? " ⚡︎" : "")", tint: Color(white: 0.85))
                    vitalPill(icon: "thermometer", text: isWarm ? "Warm" : "Cool", tint: isWarm ? statusAmber : Color(white: 0.85))
                    vitalPill(icon: "internaldrive", text: String(format: "%.1f GB", Double(health.freeBytes) / 1_073_741_824.0), tint: Color(white: 0.85))
                }
            }
            .padding(16)
            .background(cardSurface)
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(hairline, lineWidth: 1))
            .cornerRadius(16)

            HStack(spacing: 10) {
                Button { showQRScanner = true } label: {
                    Label("Scan QR", systemImage: "qrcode.viewfinder")
                        .font(.system(size: 14, weight: .semibold))
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(elevatedSurface)
                        .foregroundColor(.white)
                        .cornerRadius(12)
                }
                Button { showSettingsSheet = true } label: {
                    Label("Settings", systemImage: "slider.horizontal.3")
                        .font(.system(size: 14, weight: .semibold))
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(elevatedSurface)
                        .foregroundColor(.white)
                        .cornerRadius(12)
                }
            }

            Spacer()
        }
        .padding(16)
    }

    private var recordingConsole: some View {
        VStack(spacing: 24) {
            Spacer()
            HStack(spacing: 8) {
                Circle().fill(statusRed).frame(width: 8, height: 8)
                Text("RECORDING")
                    .font(.system(size: 12, weight: .bold))
                    .tracking(1.6)
                    .foregroundColor(statusRed)
                if let take = vm.activeTake {
                    Text("· \(take.takeId)")
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundColor(Color(white: 0.55))
                }
            }

            Text(formatElapsed(vm.elapsedSeconds))
                .font(.system(size: 56, weight: .semibold, design: .monospaced))
                .foregroundColor(.white)

            if vm.connectionState == .ONLINE {
                Text("Local capture active · Controlled from Mac")
                    .font(.system(size: 13))
                    .foregroundColor(Color(white: 0.58))
            } else {
                HStack(spacing: 6) {
                    Circle().fill(statusAmber).frame(width: 6, height: 6)
                    Text("Reconnecting to Mac · Local recording active")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundColor(statusAmber)
                }
            }

            Spacer()

            VStack(spacing: 12) {
                Button {
                    vm.dimBlackView = true
                    UIScreen.main.brightness = 0.01
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "moon.fill")
                        Text("Dim screen")
                    }
                    .font(.system(size: 15, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(elevatedSurface)
                    .foregroundColor(.white)
                    .cornerRadius(14)
                }

                ZStack(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 14).fill(cardSurface).frame(height: 52)
                    GeometryReader { geo in
                        RoundedRectangle(cornerRadius: 14)
                            .fill(statusRed.opacity(0.32))
                            .frame(width: geo.size.width * holdProgress, height: 52)
                    }
                    HStack {
                        Image(systemName: "stop.fill")
                        Text("Hold to Stop")
                    }
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundColor(statusRed)
                    .frame(maxWidth: .infinity)
                    .frame(height: 52)
                }
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(statusRed.opacity(0.55), lineWidth: 1))
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { _ in if holdTimer == nil { startHoldStop() } }
                        .onEnded { _ in cancelHoldStop() }
                )
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    private var transferConsole: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Transferring to Mac")
                .font(.system(size: 20, weight: .semibold))
            ProgressView(value: vm.uploadProgress).tint(accentBlue)
            Text(vm.uploadStatus.isEmpty ? "Uploading take files over local Wi-Fi…" : vm.uploadStatus)
                .font(.system(size: 13))
                .foregroundColor(Color(white: 0.62))
            Spacer()
        }
        .padding(16)
    }

    private var footerBar: some View {
        HStack(spacing: 6) {
            Image(systemName: "lock.fill").font(.system(size: 10))
            Text("Local connection. Nothing in the cloud.").font(.system(size: 11))
        }
        .foregroundColor(Color(white: 0.45))
        .frame(maxWidth: .infinity)
        .padding(.vertical, 10)
        .background(bgBlack)
    }

    private var settingsSheet: some View {
        NavigationView {
            Form {
                Section("Camera") {
                    TextField("Camera Name", text: $vm.cameraName)
                    Button("Reconnect to Mac") {
                        vm.reconnectIfPaired()
                        showSettingsSheet = false
                    }
                }
                Section("Coordinator") {
                    TextField("Mac IP", text: $vm.macHost)
                    TextField("Port", text: $vm.macPort)
                    Button("Refresh Takes (\(vm.takes.count))") { vm.refreshTakes() }
                    Button("Open Permissions") { vm.currentScreen = .permissions; showSettingsSheet = false }
                    Button("Open Diagnostic Probe") { vm.currentScreen = .probe; showSettingsSheet = false }
                }
                if !vm.takes.isEmpty {
                    Section("Takes on This Phone") {
                        ForEach(vm.takes, id: \.takeId) { rec in
                            HStack {
                                Text(rec.takeId).font(.caption.monospaced())
                                Spacer()
                                Text(rec.state.rawValue).font(.caption.bold())
                            }
                        }
                    }
                }
            }
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showSettingsSheet = false }
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    private func vitalPill(icon: String, text: String, tint: Color) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon).font(.system(size: 11))
            Text(text).font(.system(size: 12, weight: .medium)).monospacedDigit()
        }
        .foregroundColor(tint)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(elevatedSurface)
        .cornerRadius(999)
    }

    private func startHoldStop() {
        let start = Date()
        let duration: TimeInterval = 1.5
        holdTimer = Timer.scheduledTimer(withTimeInterval: 0.03, repeats: true) { timer in
            let progress = min(1.0, Date().timeIntervalSince(start) / duration)
            holdProgress = CGFloat(progress)
            if progress >= 1.0 {
                timer.invalidate()
                holdTimer = nil
                holdProgress = 0
                vm.holdToStopActiveTake()
            }
        }
    }

    private func cancelHoldStop() {
        holdTimer?.invalidate()
        holdTimer = nil
        withAnimation(.easeOut(duration: 0.12)) { holdProgress = 0 }
    }

    private func formatElapsed(_ sec: Double) -> String {
        let total = Int(max(0, sec))
        return String(format: "%02d:%02d:%02d", total / 3600, (total % 3600) / 60, total % 60)
    }
}
