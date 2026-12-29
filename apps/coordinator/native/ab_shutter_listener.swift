import Foundation
import IOKit.hid

// Listens exclusively to the AB Shutter 3 Bluetooth LE HID button
// (Vendor ID 0x248A, Product ID 0x8266, Consumer Control Volume Up)
// and prints "TRIGGER" (and POSTs to /api/remote/toggle) on each button press.
// Using kIOHIDOptionsTypeSeizeDevice prevents macOS from changing system volume.

let targetVendorId = 0x248A
let targetProductId = 0x8266
let coordinatorURL = ProcessInfo.processInfo.environment["MCS_COORDINATOR_URL"] ?? "http://127.0.0.1:8420"
var lastTriggerTime: TimeInterval = 0
let debounceSeconds: TimeInterval = 0.65

func sendToggle() {
    guard let url = URL(string: "\(coordinatorURL)/api/remote/toggle") else { return }
    var req = URLRequest(url: url)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "content-type")
    req.httpBody = #"{"source":"AB Shutter 3"}"#.data(using: .utf8)
    let task = URLSession.shared.dataTask(with: req) { data, resp, err in
        if let err = err {
            fputs("ERROR post_toggle: \(err.localizedDescription)\n", stderr)
            fflush(stderr)
        } else if let http = resp as? HTTPURLResponse {
            fputs("TRIGGERED http=\(http.statusCode)\n", stdout)
            fflush(stdout)
        }
    }
    task.resume()
}

let manager = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
let matching: [String: Any] = [
    kIOHIDVendorIDKey as String: targetVendorId,
    kIOHIDProductIDKey as String: targetProductId,
]
IOHIDManagerSetDeviceMatching(manager, matching as CFDictionary)

let valueCallback: IOHIDValueCallback = { _, _, _, value in
    let elem = IOHIDValueGetElement(value)
    let usagePage = IOHIDElementGetUsagePage(elem)
    let usage = IOHIDElementGetUsage(elem)
    let intVal = IOHIDValueGetIntegerValue(value)

    // Press event (non-zero) on Consumer Control Volume Up (0x0C, 0xE9)
    // or any key-down button press from the AB Shutter 3
    if intVal == 1 && (
        (usagePage == 0x0C && (usage == 0xE9 || usage == 0xEA)) ||
        (usagePage == 0x07 && (usage == 0x28 || usage == 0x2C)) // Enter / Space
    ) {
        let now = Date().timeIntervalSince1970
        if now - lastTriggerTime >= debounceSeconds {
            lastTriggerTime = now
            fputs("PRESS page=0x\(String(usagePage, radix: 16)) usage=0x\(String(usage, radix: 16))\n", stdout)
            fflush(stdout)
            sendToggle()
        }
    }
}

let matchCallback: IOHIDDeviceCallback = { _, _, _, device in
    let openSeize = IOHIDDeviceOpen(device, IOOptionBits(kIOHIDOptionsTypeSeizeDevice))
    if openSeize == kIOReturnSuccess {
        fputs("CONNECTED seized=true\n", stdout)
    } else {
        let openShared = IOHIDDeviceOpen(device, IOOptionBits(kIOHIDOptionsTypeNone))
        fputs("CONNECTED seized=false seizeErr=\(openSeize) sharedRes=\(openShared)\n", stdout)
    }
    fflush(stdout)
}

let removeCallback: IOHIDDeviceCallback = { _, _, _, _ in
    fputs("DISCONNECTED\n", stdout)
    fflush(stdout)
}

IOHIDManagerRegisterDeviceMatchingCallback(manager, matchCallback, nil)
IOHIDManagerRegisterDeviceRemovalCallback(manager, removeCallback, nil)
IOHIDManagerRegisterInputValueCallback(manager, valueCallback, nil)

// Open manager with seize option so macOS Volume Up doesn't adjust system volume
let openRes = IOHIDManagerOpen(manager, IOOptionBits(kIOHIDOptionsTypeSeizeDevice))
if openRes != kIOReturnSuccess {
    let fallbackRes = IOHIDManagerOpen(manager, IOOptionBits(kIOHIDOptionsTypeNone))
    fputs("MANAGER_OPEN seized=false seizeErr=\(openRes) fallbackRes=\(fallbackRes)\n", stdout)
} else {
    fputs("MANAGER_OPEN seized=true\n", stdout)
}
fflush(stdout)

IOHIDManagerScheduleWithRunLoop(manager, CFRunLoopGetCurrent(), CFRunLoopMode.defaultMode.rawValue)
CFRunLoopRun()
