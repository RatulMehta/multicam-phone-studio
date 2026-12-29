# MultiCam Studio — User Guide

## Starting a Session
1. Connect your Mac and all three iPhones to the same Wi-Fi network (not a guest network, with ProtonVPN and Tailscale off).
2. Open Terminal and run:
   ```bash
   cd "/Users/ratulmehta/Documents/Main Folder/Projects/MultiCam Studio"
   ./mcs start
   ```
3. Open `http://127.0.0.1:8420` in your browser.

## Recording Safely
- Keep all phones **plugged into chargers** and unlocked. The app disables Auto-Lock automatically while active.
- Use **Dim Black Screen** during recording to reduce heat and save battery; tap anywhere to wake the screen.
- Check thermal status before starting a second take. Wait for **nominal** if a phone shows `serious` or `critical`.
- If a phone loses Wi-Fi mid-take, it keeps recording locally. Reconnect it after stopping and it will upload automatically.
- To stop a single phone manually in an emergency, press and hold **Hold 2s to Stop** on that phone.

## Reinstalling Every 7 Days (Free Apple ID)
- Free signing profiles expire every 7 days. Reinstall over the top from Xcode 16.4 (`apps/ios/MultiCamStudio.xcodeproj`).
- **Do not delete the app** from a phone until all takes are transferred and verified — deleting the app deletes its stored recordings.

## Where Recordings Live
- Mac recordings folder: `~/Movies/MultiCam Studio/` (outside iCloud Documents).
- Originals are locked read-only (`0444`) after SHA-256 verification.
- Backup copy by cable: open Finder → select the iPhone → **Files** → **MultiCam Studio**.

## Running Checks & Automated Tests
- Preflight / health check: `./mcs doctor`
- Full automated test suite (TypeScript + Python + Swift): `npm test` (plus `cd packages/CaptureCore && swift test`).
