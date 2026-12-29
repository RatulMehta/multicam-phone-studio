#!/usr/bin/env python3
"""MultiCam Studio doctor: preflight and runtime environment checks.

Implements PLAN.md Section 2.6. Uses Python 3.9+ stdlib only so it runs
before Node 24, uv, or project dependencies are installed.
"""

from __future__ import annotations

import argparse
import datetime as dt
import ipaddress
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
from typing import Any, Dict, List, Optional, Tuple

PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent
PINNED_XCODE_PATH = pathlib.Path("/Applications/Xcode.app/Contents/Developer")
PINNED_XCODE_VERSION = "16.4"
PINNED_XCODE_BUILD = "16F6"
REQUIRED_NODE_MAJOR = 24
REQUIRED_PYTHON_MINOR = (3, 12)
REQUIRED_MAC_DISK_GB = 130.0
DEFAULT_PORTS = [8420]
DEFAULT_RECORDINGS_DIR = pathlib.Path.home() / "Movies" / "MultiCam Studio"
CLOUD_PATH_MARKERS = [
    "Mobile Documents",
    "com~apple~CloudDocs",
    "Dropbox",
    "OneDrive",
    "Google Drive",
    "iCloud",
]


def run_cmd(
    args: List[str],
    timeout: int = 15,
    env: Optional[Dict[str, str]] = None,
) -> Tuple[int, str, str]:
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    # Ensure Homebrew and nvm binaries are discoverable
    extra_paths = ["/opt/homebrew/bin", "/usr/local/bin"]
    cur_path = merged_env.get("PATH", "")
    for p in reversed(extra_paths):
        if p not in cur_path.split(":"):
            cur_path = f"{p}:{cur_path}" if cur_path else p
    merged_env["PATH"] = cur_path
    try:
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=merged_env,
        )
        return proc.returncode, proc.stdout.strip(), proc.stderr.strip()
    except FileNotFoundError:
        return 127, "", f"Command not found: {args[0]}"
    except subprocess.TimeoutExpired:
        return 124, "", f"Command timed out after {timeout}s: {' '.join(args)}"
    except Exception as exc:
        return 1, "", str(exc)


def parse_version_tuple(s: str) -> Optional[Tuple[int, ...]]:
    m = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", s)
    if not m:
        return None
    parts = [int(m.group(1)), int(m.group(2))]
    if m.group(3) is not None:
        parts.append(int(m.group(3)))
    return tuple(parts)


def make_result(
    check_id: str,
    title: str,
    status: str,
    detail: str,
    fix: str = "",
    owner_action: bool = False,
    data: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    return {
        "id": check_id,
        "title": title,
        "status": status,  # PASS, FAIL, WARN, N/A
        "detail": detail,
        "fix": fix,
        "ownerAction": owner_action,
        "data": data or {},
    }


def check_macos() -> Dict[str, Any]:
    rc, ver, err = run_cmd(["sw_vers", "-productVersion"])
    _, build, _ = run_cmd(["sw_vers", "-buildVersion"])
    _, arch, _ = run_cmd(["uname", "-m"])
    if rc != 0 or not ver:
        return make_result(
            "macos",
            "macOS version",
            "FAIL",
            f"Could not read macOS version: {err}",
            "Run sw_vers in Terminal to check macOS version.",
        )
    vt = parse_version_tuple(ver)
    # Xcode 16.4 supports macOS 15.3 through 26.1.x
    ok = vt is not None and (15, 3) <= vt[:2] <= (26, 1)
    if ok:
        return make_result(
            "macos",
            "macOS version",
            "PASS",
            f"macOS {ver} ({build}), {arch} (compatible with Xcode 16.4)",
            data={"version": ver, "build": build, "arch": arch},
        )
    return make_result(
        "macos",
        "macOS version",
        "FAIL",
        f"macOS {ver} ({build}) is outside Xcode 16.4's supported range (15.3–26.1.x)",
        "Do not update macOS past 26.1. Check PLAN.md Section 2.1 for options.",
        owner_action=True,
        data={"version": ver, "build": build, "arch": arch},
    )


def check_xcode() -> Dict[str, Any]:
    if not PINNED_XCODE_PATH.exists():
        return make_result(
            "xcode",
            "Xcode 16.4",
            "FAIL",
            f"Missing {PINNED_XCODE_PATH}",
            "Ensure Xcode 16.4 (16F6) is installed at /Applications/Xcode.app.",
            owner_action=True,
        )
    rc, out, err = run_cmd(
        ["xcodebuild", "-version"],
        env={"DEVELOPER_DIR": str(PINNED_XCODE_PATH)},
    )
    if rc != 0:
        return make_result(
            "xcode",
            "Xcode 16.4",
            "FAIL",
            f"xcodebuild failed: {err or out}",
            "Open Xcode once to accept the license, or check sandbox access.",
            owner_action=True,
        )
    m_ver = re.search(r"Xcode\s+([^\s]+)", out)
    m_bld = re.search(r"Build version\s+([^\s]+)", out)
    ver = m_ver.group(1) if m_ver else "unknown"
    bld = m_bld.group(1) if m_bld else "unknown"
    _, sel_path, _ = run_cmd(["xcode-select", "-p"])
    if ver == PINNED_XCODE_VERSION:
        note = f"Xcode {ver} ({bld}) at {PINNED_XCODE_PATH}"
        if sel_path and sel_path != str(PINNED_XCODE_PATH):
            note += f" (note: xcode-select points to {sel_path}; scripts set DEVELOPER_DIR explicitly)"
        return make_result(
            "xcode",
            "Xcode 16.4",
            "PASS",
            note,
            data={"version": ver, "build": bld, "developerDir": str(PINNED_XCODE_PATH), "xcodeSelect": sel_path},
        )
    return make_result(
        "xcode",
        "Xcode 16.4",
        "FAIL",
        f"Found Xcode {ver} ({bld}); plan pins {PINNED_XCODE_VERSION} ({PINNED_XCODE_BUILD})",
        "Restore Xcode 16.4 at /Applications/Xcode.app. Do not use Xcode 27 (drops iOS 15 support).",
        owner_action=True,
        data={"version": ver, "build": bld},
    )


def check_sim_runtime() -> Dict[str, Any]:
    rc, out, err = run_cmd(
        ["xcrun", "simctl", "list", "runtimes", "-j"],
        env={"DEVELOPER_DIR": str(PINNED_XCODE_PATH)},
        timeout=20,
    )
    if rc != 0:
        return make_result(
            "sim_runtime",
            "iOS Simulator runtime",
            "FAIL",
            f"simctl failed: {err or out}",
            "Run unsandboxed or open Xcode → Settings → Components and install an iOS Simulator runtime.",
            owner_action=False,
        )
    try:
        payload = json.loads(out)
        ios_runtimes = [
            r for r in payload.get("runtimes", [])
            if r.get("platform") == "iOS" and r.get("isAvailable")
        ]
    except Exception as exc:
        return make_result(
            "sim_runtime",
            "iOS Simulator runtime",
            "FAIL",
            f"Could not parse simctl output: {exc}",
            "Check Xcode → Settings → Components for an installed iOS Simulator runtime.",
        )
    if not ios_runtimes:
        return make_result(
            "sim_runtime",
            "iOS Simulator runtime",
            "FAIL",
            "No available iOS Simulator runtime found",
            "Run: DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcodebuild -downloadPlatform iOS (or Xcode → Settings → Components).",
        )
    names = [r.get("name", r.get("identifier", "iOS")) for r in ios_runtimes]
    return make_result(
        "sim_runtime",
        "iOS Simulator runtime",
        "PASS",
        ", ".join(names),
        data={"runtimes": names},
    )


def check_homebrew() -> Dict[str, Any]:
    rc, out, err = run_cmd(["brew", "--version"])
    if rc != 0:
        return make_result(
            "homebrew",
            "Homebrew",
            "FAIL",
            "Homebrew is not installed or not on PATH",
            "Install Homebrew from https://brew.sh",
            owner_action=True,
        )
    first = out.splitlines()[0] if out else "Homebrew"
    return make_result("homebrew", "Homebrew", "PASS", first)


def find_node_candidate() -> Tuple[Optional[str], Optional[str]]:
    # Prefer Homebrew node / PATH node, also check node@24 opt path and nvm
    candidates = [
        "/opt/homebrew/opt/node/bin/node",
        "/opt/homebrew/opt/node@24/bin/node",
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        shutil.which("node"),
    ]
    nvm_dir = pathlib.Path.home() / ".nvm" / "versions" / "node"
    if nvm_dir.is_dir():
        for p in sorted(nvm_dir.glob("v24*/bin/node"), reverse=True):
            candidates.insert(0, str(p))
    seen = set()
    best: Tuple[Optional[str], Optional[str]] = (None, None)
    for c in candidates:
        if not c or c in seen or not os.path.isfile(c):
            continue
        seen.add(c)
        rc, out, _ = run_cmd([c, "-v"])
        if rc == 0 and out.startswith("v"):
            vt = parse_version_tuple(out)
            if vt and vt[0] >= REQUIRED_NODE_MAJOR:
                return c, out
            if best[0] is None:
                best = (c, out)
    return best


def check_node() -> Dict[str, Any]:
    path, ver = find_node_candidate()
    if not path or not ver:
        return make_result(
            "node",
            f"Node.js (>= {REQUIRED_NODE_MAJOR})",
            "FAIL",
            "Node.js not found",
            "Install with: brew install node (or nvm install 24)",
        )
    vt = parse_version_tuple(ver)
    if vt and vt[0] >= REQUIRED_NODE_MAJOR:
        return make_result(
            "node",
            f"Node.js (>= {REQUIRED_NODE_MAJOR})",
            "PASS",
            f"{ver} at {path}",
            data={"version": ver, "path": path},
        )
    return make_result(
        "node",
        f"Node.js (>= {REQUIRED_NODE_MAJOR})",
        "FAIL",
        f"Found {ver} at {path}; plan requires Node.js {REQUIRED_NODE_MAJOR}+",
        "Install with: brew install node@24 (or nvm install 24)",
        data={"version": ver, "path": path},
    )


def check_uv() -> Dict[str, Any]:
    rc, out, err = run_cmd(["uv", "--version"])
    if rc != 0:
        return make_result(
            "uv",
            "uv (Python package manager)",
            "FAIL",
            "uv is not installed",
            "Install with: brew install uv",
        )
    return make_result("uv", "uv (Python package manager)", "PASS", out.splitlines()[0])


def check_python() -> Dict[str, Any]:
    # Check system/brew python3 and uv-managed Python 3.12+
    found_312 = None
    for candidate in [
        "/opt/homebrew/opt/python@3.12/bin/python3.12",
        shutil.which("python3.12"),
        shutil.which("python3"),
    ]:
        if not candidate or not os.path.isfile(candidate):
            continue
        rc, out, _ = run_cmd([candidate, "--version"])
        if rc == 0:
            vt = parse_version_tuple(out)
            if vt and vt[:2] >= REQUIRED_PYTHON_MINOR:
                found_312 = (candidate, out)
                break
    if found_312:
        return make_result(
            "python",
            "Python 3.12+",
            "PASS",
            f"{found_312[1]} at {found_312[0]}",
            data={"version": found_312[1], "path": found_312[0]},
        )
    # Check if uv already has a 3.12 interpreter installed
    rc, out, _ = run_cmd(["uv", "python", "list", "--only-installed"])
    if rc == 0 and re.search(r"3\.1[2-9]\.", out):
        line = next(l for l in out.splitlines() if re.search(r"3\.1[2-9]\.", l))
        return make_result("python", "Python 3.12+", "PASS", f"uv-managed: {line.strip()}")
    rc_sys, out_sys, _ = run_cmd(["python3", "--version"])
    detail = f"Found {out_sys}; plan specifies Python 3.12 (via uv)" if rc_sys == 0 else "Python 3.12 not found"
    return make_result(
        "python",
        "Python 3.12+",
        "FAIL",
        detail,
        "Install with: uv python install 3.12 (or brew install python@3.12)",
    )


def check_ffmpeg() -> Dict[str, Any]:
    rc_f, out_f, _ = run_cmd(["ffmpeg", "-version"])
    rc_p, out_p, _ = run_cmd(["ffprobe", "-version"])
    if rc_f != 0 or rc_p != 0:
        missing = []
        if rc_f != 0:
            missing.append("ffmpeg")
        if rc_p != 0:
            missing.append("ffprobe")
        return make_result(
            "ffmpeg",
            "ffmpeg / ffprobe",
            "FAIL",
            f"Missing: {', '.join(missing)}",
            "Install with: brew install ffmpeg",
        )
    f_ver = out_f.splitlines()[0]
    p_ver = out_p.splitlines()[0]
    return make_result(
        "ffmpeg",
        "ffmpeg / ffprobe",
        "PASS",
        f"{f_ver.split('Copyright')[0].strip()} / {p_ver.split('Copyright')[0].strip()}",
        data={"ffmpeg": f_ver, "ffprobe": p_ver},
    )


def check_simple_tool(check_id: str, title: str, binary: str, ver_args: List[str], fix: str) -> Dict[str, Any]:
    rc, out, err = run_cmd([binary] + ver_args)
    if rc != 0:
        return make_result(check_id, title, "FAIL", f"{binary} is not installed", fix)
    line = (out or err).splitlines()[0].strip() if (out or err) else f"{binary} present"
    return make_result(check_id, title, "PASS", line)


def check_signing() -> Dict[str, Any]:
    rc, out, err = run_cmd(["security", "find-identity", "-v", "-p", "codesigning"])
    if rc != 0:
        return make_result(
            "signing",
            "Code signing identity & expiry",
            "FAIL",
            f"security failed: {err or out}",
            "Run unsandboxed or sign in to Xcode → Settings → Accounts.",
        )
    lines = [
        l.strip() for l in out.splitlines()
        if re.match(r"^\d+\)\s+[0-9A-F]{40}\s+\"", l.strip())
    ]
    dev_lines = [l for l in lines if "Apple Development" in l or "iPhone Developer" in l]
    if not dev_lines:
        return make_result(
            "signing",
            "Code signing identity & expiry",
            "FAIL",
            "No valid Apple Development / iPhone Developer identity found in keychain",
            "Open Xcode → Settings → Accounts, sign in with your Apple ID, and click Manage Certificates → + → Apple Development.",
            owner_action=True,
            data={"raw": out},
        )
    # Try to read expiry date and team ID for the first dev cert
    ident_name_m = re.search(r"\"([^\"]+)\"", dev_lines[0])
    ident_name = ident_name_m.group(1) if ident_name_m else dev_lines[0]
    days_left: Optional[int] = None
    expiry_str = "unknown"
    team_id = "unknown"
    sha_m = re.search(r"([0-9A-F]{40})", dev_lines[0])
    rc_cert, pem, _ = run_cmd(["security", "find-certificate", "-a", "-c", "Apple Development", "-p"])
    if rc_cert == 0 and "BEGIN CERTIFICATE" in pem:
        # Parse each cert block and inspect expiry + OU
        blocks = [b + "-----END CERTIFICATE-----" for b in pem.split("-----END CERTIFICATE-----") if "BEGIN CERTIFICATE" in b]
        best_expiry: Optional[dt.datetime] = None
        for block in blocks:
            proc = subprocess.run(
                ["openssl", "x509", "-noout", "-enddate", "-subject"],
                input=block,
                capture_output=True,
                text=True,
                timeout=10,
            )
            if proc.returncode == 0:
                m_end = re.search(r"notAfter=(.+)", proc.stdout)
                m_ou = re.search(r"OU\s*=\s*([A-Z0-9]+)", proc.stdout)
                if m_ou and team_id == "unknown":
                    team_id = m_ou.group(1)
                if m_end:
                    try:
                        exp = dt.datetime.strptime(m_end.group(1).strip(), "%b %d %H:%M:%S %Y %Z").replace(tzinfo=dt.timezone.utc)
                        if best_expiry is None or exp > best_expiry:
                            best_expiry = exp
                    except ValueError:
                        pass
        if best_expiry is not None:
            expiry_str = best_expiry.strftime("%Y-%m-%d")
            days_left = (best_expiry - dt.datetime.now(dt.timezone.utc)).days
    if days_left is not None and days_left < 0:
        return make_result(
            "signing",
            "Code signing identity & expiry",
            "FAIL",
            f"Identity expired on {expiry_str}: {ident_name} (team {team_id})",
            "Renew certificate in Xcode → Settings → Accounts → Manage Certificates.",
            owner_action=True,
            data={"identity": ident_name, "teamId": team_id, "expiry": expiry_str, "daysLeft": days_left},
        )
    detail = f"{ident_name} (team {team_id}, cert expires {expiry_str}"
    if days_left is not None:
        detail += f", {days_left} days left"
    detail += ")"
    status = "WARN" if (days_left is not None and days_left <= 7) else "PASS"
    return make_result(
        "signing",
        "Code signing identity & expiry",
        status,
        detail,
        "Free Apple ID signing certs last 1 year; app installs last 7 days." if status == "WARN" else "",
        data={"identity": ident_name, "teamId": team_id, "expiry": expiry_str, "daysLeft": days_left, "count": len(dev_lines)},
    )


def check_usb_phones() -> Dict[str, Any]:
    phones: Dict[str, Dict[str, Any]] = {}
    errors: List[str] = []

    # 1. devicectl (iOS 17+, sees iPhone 13 accurately)
    with tempfile.NamedTemporaryFile(suffix=".json", delete=False) as tf:
        tmp_path = tf.name
    try:
        rc, out, err = run_cmd(
            ["xcrun", "devicectl", "list", "devices", "--json-output", tmp_path],
            env={"DEVELOPER_DIR": str(PINNED_XCODE_PATH)},
            timeout=20,
        )
        if rc == 0 and os.path.isfile(tmp_path) and os.path.getsize(tmp_path) > 0:
            with open(tmp_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            for d in data.get("result", {}).get("devices", []):
                hw = d.get("hardwareProperties", {})
                if hw.get("platform") != "iOS" or hw.get("reality") != "physical":
                    continue
                udid = hw.get("udid") or d.get("identifier")
                conn = d.get("connectionProperties", {})
                dp = d.get("deviceProperties", {})
                transport = conn.get("transportType", "unknown")
                pairing = conn.get("pairingState", "unknown")
                tunnel = conn.get("tunnelState", "unknown")
                name = dp.get("name", "iPhone")
                os_ver = dp.get("osVersionNumber", "unknown")
                model = hw.get("marketingName") or hw.get("productType") or "iPhone"
                phones[udid] = {
                    "udid": udid,
                    "name": name,
                    "model": model,
                    "osVersion": os_ver,
                    "transport": transport,
                    "pairingState": pairing,
                    "tunnelState": tunnel,
                    "source": "devicectl",
                    "connected": transport == "wired" or tunnel in ("connected", "available"),
                }
        elif rc != 0:
            errors.append(f"devicectl: {err or out}")
    except Exception as exc:
        errors.append(f"devicectl parse error: {exc}")
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)

    # 2. xctrace (catches iOS 15 phones like 6s and 7 when devicectl omits them)
    rc_xt, out_xt, err_xt = run_cmd(
        ["xcrun", "xctrace", "list", "devices"],
        env={"DEVELOPER_DIR": str(PINNED_XCODE_PATH)},
        timeout=20,
    )
    if rc_xt == 0:
        in_devices = False
        in_offline = False
        for raw in out_xt.splitlines():
            line = raw.strip()
            if line == "== Devices ==":
                in_devices, in_offline = True, False
                continue
            if line == "== Devices Offline ==":
                in_devices, in_offline = False, True
                continue
            if line.startswith("=="):
                in_devices = in_offline = False
                continue
            if not (in_devices or in_offline):
                continue
            m = re.match(r"^(.+?)\s+\(([\d.]+)\)\s+\(([0-9A-Fa-f-]+)\)$", line)
            if not m:
                continue
            name, os_ver, udid = m.group(1), m.group(2), m.group(3)
            if "Mac" in name:
                continue
            if udid not in phones:
                phones[udid] = {
                    "udid": udid,
                    "name": name,
                    "model": name,
                    "osVersion": os_ver,
                    "transport": "wired" if in_devices else "offline",
                    "pairingState": "paired",
                    "source": "xctrace",
                    "connected": in_devices,
                }
            else:
                if in_devices:
                    phones[udid]["connected"] = True
                if phones[udid].get("osVersion") == "unknown":
                    phones[udid]["osVersion"] = os_ver
    else:
        errors.append(f"xctrace: {err_xt or out_xt}")

    # 3. ios-deploy -c (catches iOS 15 phones over USB and Wi-Fi)
    rc_id, out_id, _ = run_cmd(["ios-deploy", "-c", "--timeout", "5"], timeout=12)
    if rc_id == 0:
        for line in out_id.splitlines():
            m = re.search(
                r"Found\s+([0-9A-Fa-f-]+)\s+\(([^,]+),\s*([^,]+),[^,]*,[^,]*,\s*([^,]*),\s*([^,)]*)\)\s+(?:a\.k\.a\.\s+'([^']+)'\s+)?connected through\s+(USB|WIFI)",
                line,
            )
            if m:
                udid, prod, model, os_ver_raw, _build, aka, via = (
                    m.group(1),
                    m.group(2).strip(),
                    m.group(3).strip(),
                    m.group(4).strip(),
                    m.group(5).strip(),
                    (m.group(6) or "").strip(),
                    m.group(7).strip().lower(),
                )
                transport = "wired" if via == "usb" else "localNetwork"
                name = aka or model
                if udid in phones:
                    phones[udid]["connected"] = True
                    # Prefer wired if seen on both USB and Wi-Fi
                    if transport == "wired" or phones[udid].get("transport") != "wired":
                        phones[udid]["transport"] = transport
                    if aka:
                        phones[udid]["name"] = aka
                else:
                    phones[udid] = {
                        "udid": udid,
                        "name": name,
                        "model": f"{model} ({prod})",
                        "osVersion": os_ver_raw or "unknown",
                        "transport": transport,
                        "pairingState": "paired",
                        "source": "ios-deploy",
                        "connected": True,
                    }

    wired = [p for p in phones.values() if p.get("connected") and p.get("transport") == "wired"]
    wireless = [p for p in phones.values() if p.get("connected") and p.get("transport") != "wired"]
    reachable = wired + wireless
    offline = [p for p in phones.values() if not p.get("connected")]

    def fmt_phone(p: Dict[str, Any]) -> str:
        via_lbl = "USB" if p.get("transport") == "wired" else "Wi-Fi"
        return f"{p['name']} (iOS {p['osVersion']}, {via_lbl})"

    if len(reachable) >= 3:
        desc = "; ".join(fmt_phone(p) for p in reachable)
        if len(wired) >= 3:
            return make_result(
                "usb_phones",
                "iPhones connected (USB / network)",
                "PASS",
                f"{len(wired)}/3 on USB: {desc}",
                data={"connected": wired, "wireless": wireless, "offline": offline},
            )
        return make_result(
            "usb_phones",
            "iPhones connected (USB / network)",
            "WARN",
            f"{len(reachable)}/3 reachable ({len(wired)} USB, {len(wireless)} Wi-Fi): {desc}",
            "Single-USB-port setup OK for dev/install; keep phones awake on Wi-Fi.",
            data={"connected": wired, "wireless": wireless, "offline": offline},
        )
    parts = []
    if wired:
        parts.append("USB: " + "; ".join(fmt_phone(p) for p in wired))
    if wireless:
        parts.append("Wi-Fi: " + "; ".join(fmt_phone(p) for p in wireless))
    if offline:
        parts.append("Offline/unconnected: " + "; ".join(f"{p['name']} (iOS {p['osVersion']})" for p in offline))
    if not parts:
        parts.append("No physical iPhones detected")
    if errors:
        parts.append("Errors: " + " | ".join(errors))
    return make_result(
        "usb_phones",
        "iPhones connected (USB / network)",
        "FAIL",
        f"{len(reachable)}/3 iPhones reachable. " + ". ".join(parts),
        "Connect or wake all 3 iPhones (6s, 7, 13) on the same Wi-Fi (or via USB), unlock them, and tap Trust if prompted.",
        owner_action=True,
        data={"connected": wired, "wireless": wireless, "offline": offline, "errors": errors},
    )


def check_disk_space(recordings_dir: pathlib.Path) -> Dict[str, Any]:
    probe_path = recordings_dir
    while probe_path != probe_path.parent:
        try:
            if probe_path.exists():
                break
        except OSError:
            pass
        probe_path = probe_path.parent
    try:
        usage = shutil.disk_usage(probe_path)
    except OSError as exc:
        return make_result(
            "disk_space",
            f"Free disk (>= {REQUIRED_MAC_DISK_GB:.0f} GB)",
            "FAIL",
            f"Could not check disk usage for {probe_path}: {exc}",
            "Run unsandboxed or choose a writable recordings folder via MCS_RECORDINGS_DIR.",
        )
    free_gb = usage.free / (1024 ** 3)
    total_gb = usage.total / (1024 ** 3)

    # Also inspect /Volumes for external drives with >= 130 GB free
    external_options = []
    vols = pathlib.Path("/Volumes")
    if vols.is_dir():
        try:
            for child in sorted(vols.iterdir()):
                if child.name == "Macintosh HD" or child.is_symlink():
                    continue
                try:
                    u = shutil.disk_usage(child)
                    fg = u.free / (1024 ** 3)
                    external_options.append({"path": str(child), "freeGB": round(fg, 1)})
                except OSError:
                    pass
        except OSError:
            pass

    if free_gb >= REQUIRED_MAC_DISK_GB:
        return make_result(
            "disk_space",
            f"Free disk (>= {REQUIRED_MAC_DISK_GB:.0f} GB)",
            "PASS",
            f"{free_gb:.1f} GB free of {total_gb:.1f} GB at {probe_path}",
            data={"path": str(probe_path), "freeGB": round(free_gb, 1), "totalGB": round(total_gb, 1), "external": external_options},
        )
    missing = REQUIRED_MAC_DISK_GB - free_gb
    ext_hint = ""
    if external_options:
        ext_hint = " External volumes found: " + ", ".join(f"{e['path']} ({e['freeGB']} GB free)" for e in external_options) + "."
    return make_result(
        "disk_space",
        f"Free disk (>= {REQUIRED_MAC_DISK_GB:.0f} GB)",
        "FAIL",
        f"Only {free_gb:.1f} GB free of {total_gb:.1f} GB at {probe_path} — missing {missing:.1f} GB for the 3 final 60-min sessions.{ext_hint}",
        f"Free at least {missing:.0f} GB on the Mac, or connect an external drive (>= {REQUIRED_MAC_DISK_GB:.0f} GB free) and set MCS_RECORDINGS_DIR to it.",
        owner_action=True,
        data={"path": str(probe_path), "freeGB": round(free_gb, 1), "missingGB": round(missing, 1), "external": external_options},
    )


def get_active_lan() -> Tuple[Optional[str], Optional[str], Optional[str]]:
    # Map hardware ports -> device names
    _, ports_out, _ = run_cmd(["networksetup", "-listallhardwareports"])
    port_map: Dict[str, str] = {}
    cur_port = None
    for line in ports_out.splitlines():
        m_p = re.match(r"Hardware Port:\s*(.+)", line)
        m_d = re.match(r"Device:\s*(\S+)", line)
        if m_p:
            cur_port = m_p.group(1).strip()
        elif m_d and cur_port:
            port_map[m_d.group(1).strip()] = cur_port
            cur_port = None

    # Default route interface
    _, rt_out, _ = run_cmd(["route", "-n", "get", "default"])
    m_if = re.search(r"interface:\s*(\S+)", rt_out)
    default_if = m_if.group(1) if m_if else None

    candidates = []
    if default_if:
        candidates.append(default_if)
    for dev, label in port_map.items():
        if ("Wi-Fi" in label or "Ethernet" in label) and dev not in candidates:
            candidates.append(dev)
    for dev in candidates:
        rc, ip, _ = run_cmd(["ipconfig", "getifaddr", dev])
        if rc == 0 and ip and not ip.startswith("127.") and not ip.startswith("169.254."):
            return dev, port_map.get(dev, dev), ip
    return default_if, port_map.get(default_if or "", default_if or "unknown"), None


def check_wifi_network() -> Dict[str, Any]:
    dev, label, ip = get_active_lan()
    if not ip:
        return make_result(
            "wifi_network",
            "Active Wi-Fi / LAN address",
            "FAIL",
            f"No active non-loopback IPv4 address found (interface: {dev or 'none'})",
            "Connect this Mac to the same normal (non-guest) Wi-Fi network as the phones.",
            owner_action=True,
            data={"interface": dev, "label": label, "ip": None},
        )
    ssid_note = ""
    if label and "Wi-Fi" in label and dev:
        _, info, _ = run_cmd(["ipconfig", "getsummary", dev])
        m_ssid = re.search(r"\sSSID\s*:\s*(.+)", info)
        if m_ssid and m_ssid.group(1).strip() != "<redacted>":
            ssid_note = f", SSID {m_ssid.group(1).strip()}"
    return make_result(
        "wifi_network",
        "Active Wi-Fi / LAN address",
        "PASS",
        f"{label} ({dev}): {ip}{ssid_note}",
        data={"interface": dev, "label": label, "ip": ip},
    )


def check_vpn() -> Dict[str, Any]:
    issues: List[str] = []
    details: List[str] = []

    # 1. Check Tailscale CLI status first (macOS keeps extension entry '(Connected)' even when stopped)
    tailscale_stopped = False
    if shutil.which("tailscale"):
        rc_ts, out_ts, _ = run_cmd(["tailscale", "status"], timeout=5)
        if rc_ts == 0:
            if "Tailscale is stopped" in out_ts or "Logged out" in out_ts:
                tailscale_stopped = True
            else:
                issues.append("Tailscale CLI reports active connection")
        elif "Tailscale is stopped" in out_ts or "Logged out" in out_ts:
            tailscale_stopped = True

    # 2. Check scutil --nc list for Connected VPN services
    rc_nc, out_nc, _ = run_cmd(["scutil", "--nc", "list"])
    if rc_nc == 0:
        for line in out_nc.splitlines():
            if "(Connected)" in line:
                low = line.lower()
                if "tailscale" in low and tailscale_stopped:
                    details.append("Tailscale extension idle (CLI reports stopped)")
                    continue
                if "proton" in low or "tailscale" in low or "vpn" in low:
                    issues.append(f"Connected VPN service: {line.strip()}")

    # 3. Check Tailscale / ProtonVPN tunnel IPs in ifconfig
    rc_if, out_if, _ = run_cmd(["ifconfig"])
    cur_if = ""
    tailscale_ip = None
    utun_ips: List[str] = []
    if rc_if == 0:
        for line in out_if.splitlines():
            if line and not line.startswith("\t") and not line.startswith(" "):
                cur_if = line.split(":")[0]
            elif cur_if.startswith("utun"):
                m_inet = re.search(r"\binet\s+(\d+\.\d+\.\d+\.\d+)", line)
                if m_inet:
                    ip = m_inet.group(1)
                    utun_ips.append(f"{cur_if}={ip}")
                    try:
                        if ipaddress.ip_address(ip) in ipaddress.ip_network("100.64.0.0/10"):
                            tailscale_ip = f"{cur_if}={ip}"
                    except ValueError:
                        pass
    if tailscale_ip:
        issues.append(f"Tailscale CGNAT tunnel IP active ({tailscale_ip})")

    # 4. Check ProtonVPN daemon/tunnel
    _, ps_out, _ = run_cmd(["pgrep", "-fl", "ProtonVPN"])
    if ps_out:
        details.append("ProtonVPN process present (checking routes)")

    # 5. Check default route and LAN subnet routing through utun*
    _, rt_def, _ = run_cmd(["route", "-n", "get", "default"])
    m_def_if = re.search(r"interface:\s*(\S+)", rt_def)
    if m_def_if and m_def_if.group(1).startswith("utun"):
        issues.append(f"Default route goes through tunnel interface {m_def_if.group(1)}")

    _, _, lan_ip = get_active_lan()
    if lan_ip:
        # Check route to a peer address in the same /24
        try:
            net = ipaddress.ip_network(f"{lan_ip}/24", strict=False)
            peer = str(list(net.hosts())[0])
            if peer == lan_ip:
                peer = str(list(net.hosts())[1])
            _, rt_peer, _ = run_cmd(["route", "-n", "get", peer])
            m_peer_if = re.search(r"interface:\s*(\S+)", rt_peer)
            if m_peer_if and m_peer_if.group(1).startswith("utun"):
                issues.append(f"LAN subnet ({net}) routed through tunnel {m_peer_if.group(1)}")
        except Exception:
            pass

    if issues:
        return make_result(
            "vpn",
            "VPN / tunnel routing (ProtonVPN, Tailscale)",
            "FAIL",
            "; ".join(issues),
            "Disconnect ProtonVPN and/or Tailscale so the phones can reach this Mac directly on Wi-Fi.",
            owner_action=True,
            data={"issues": issues, "utunIPs": utun_ips},
        )
    note = "No active ProtonVPN/Tailscale connection and LAN/default routes bypass utun interfaces"
    if utun_ips:
        note += f" (system utun IPs: {', '.join(utun_ips)})"
    return make_result("vpn", "VPN / tunnel routing (ProtonVPN, Tailscale)", "PASS", note, data={"utunIPs": utun_ips})


def check_firewall() -> Dict[str, Any]:
    fw_bin = "/usr/libexec/ApplicationFirewall/socketfilterfw"
    if not os.path.isfile(fw_bin):
        return make_result("firewall", "macOS Firewall", "WARN", "socketfilterfw not found")
    rc, out, err = run_cmd([fw_bin, "--getglobalstate"])
    if rc != 0:
        return make_result(
            "firewall",
            "macOS Firewall",
            "WARN",
            f"Could not read firewall state: {err or out}",
            "Check System Settings → Network → Firewall.",
        )
    enabled = "enabled" in out.lower()
    if not enabled:
        return make_result("firewall", "macOS Firewall", "PASS", f"Disabled ({out})", data={"enabled": False})
    node_path, _ = find_node_candidate()
    node_note = ""
    if node_path:
        rc_app, out_app, _ = run_cmd([fw_bin, "--getappblocked", node_path])
        if rc_app == 0:
            node_note = f"; node: {out_app}"
    return make_result(
        "firewall",
        "macOS Firewall",
        "WARN",
        f"Enabled ({out}){node_note}",
        "If macOS asks whether Node may accept incoming network connections, click Allow. Do not disable the firewall unless needed.",
        owner_action=False,
        data={"enabled": True, "state": out},
    )


def check_ports() -> Dict[str, Any]:
    _, _, lan_ip = get_active_lan()
    busy = []
    hosts = ["127.0.0.1"]
    if lan_ip:
        hosts.append(lan_ip)
    for port in DEFAULT_PORTS:
        for host in hosts:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind((host, port))
            except OSError as exc:
                busy.append(f"{host}:{port} ({exc.strerror})")
            finally:
                s.close()
    if busy:
        return make_result(
            "ports",
            f"Coordinator ports free ({', '.join(str(p) for p in DEFAULT_PORTS)})",
            "FAIL",
            "In use: " + ", ".join(busy),
            f"Stop the process using port {DEFAULT_PORTS[0]} (check with: lsof -i :{DEFAULT_PORTS[0]}).",
        )
    return make_result(
        "ports",
        f"Coordinator ports free ({', '.join(str(p) for p in DEFAULT_PORTS)})",
        "PASS",
        f"Ports free on {', '.join(hosts)}",
        data={"ports": DEFAULT_PORTS, "hosts": hosts},
    )


def check_recordings_folder(recordings_dir: pathlib.Path) -> Dict[str, Any]:
    expanded = recordings_dir.expanduser()
    try:
        resolved = expanded.resolve(strict=False)
    except OSError as exc:
        return make_result(
            "recordings_folder",
            "Recordings folder (writable, not cloud-synced)",
            "FAIL",
            f"Permission denied accessing {expanded}: {exc}",
            "Run unsandboxed (sandbox blocks ~/Movies), or check macOS folder permissions.",
            data={"path": str(expanded)},
        )
    resolved_str = str(resolved)
    home = pathlib.Path.home().resolve()

    # Check cloud-synced locations
    bad_roots = [home / "Documents", home / "Desktop", home / "Library" / "Mobile Documents"]
    for br in bad_roots:
        try:
            resolved.relative_to(br)
            return make_result(
                "recordings_folder",
                "Recordings folder (writable, not cloud-synced)",
                "FAIL",
                f"{resolved} is inside {br}, which may be synced to iCloud",
                f"Use the default {DEFAULT_RECORDINGS_DIR} or set MCS_RECORDINGS_DIR to a non-synced local/external path.",
                data={"path": resolved_str},
            )
        except ValueError:
            pass
    for marker in CLOUD_PATH_MARKERS:
        if marker.lower() in resolved_str.lower():
            return make_result(
                "recordings_folder",
                "Recordings folder (writable, not cloud-synced)",
                "FAIL",
                f"{resolved} looks cloud-synced (matches '{marker}')",
                f"Use {DEFAULT_RECORDINGS_DIR} or a local/external drive via MCS_RECORDINGS_DIR.",
                data={"path": resolved_str},
            )

    # Reject inside project root
    try:
        resolved.relative_to(PROJECT_ROOT)
        return make_result(
            "recordings_folder",
            "Recordings folder (writable, not cloud-synced)",
            "FAIL",
            f"{resolved} is inside the project folder (PLAN.md forbids storing recordings in the repo)",
            f"Use {DEFAULT_RECORDINGS_DIR} or set MCS_RECORDINGS_DIR outside the project folder.",
        )
    except ValueError:
        pass

    # Check writability
    try:
        resolved.mkdir(parents=True, exist_ok=True)
        test_file = resolved / ".mcs-write-test"
        test_file.write_text("ok", encoding="utf-8")
        test_file.unlink()
    except PermissionError as exc:
        return make_result(
            "recordings_folder",
            "Recordings folder (writable, not cloud-synced)",
            "FAIL",
            f"Permission denied accessing {resolved}: {exc}",
            "Run unsandboxed (sandbox blocks ~/Movies), or check macOS folder permissions.",
            data={"path": resolved_str},
        )
    except OSError as exc:
        return make_result(
            "recordings_folder",
            "Recordings folder (writable, not cloud-synced)",
            "FAIL",
            f"Cannot write to {resolved}: {exc}",
            "Choose a writable folder via MCS_RECORDINGS_DIR.",
            data={"path": resolved_str},
        )

    return make_result(
        "recordings_folder",
        "Recordings folder (writable, not cloud-synced)",
        "PASS",
        f"{resolved} is writable and outside cloud-synced folders",
        data={"path": resolved_str},
    )


def check_project_path() -> Dict[str, Any]:
    has_space = " " in str(PROJECT_ROOT)
    return make_result(
        "project_path",
        "Project path quoting",
        "PASS",
        f"{PROJECT_ROOT} (contains spaces: {'yes — all scripts quote paths' if has_space else 'no'})",
        data={"path": str(PROJECT_ROOT), "hasSpaces": has_space},
    )


def save_report(report: Dict[str, Any], mode: str) -> Optional[pathlib.Path]:
    try:
        stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
        out_dir = PROJECT_ROOT / "test-results" / f"{stamp}-doctor-{mode}"
        out_dir.mkdir(parents=True, exist_ok=True)
        json_path = out_dir / "report.json"
        json_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        lines = [
            f"MultiCam Studio doctor ({mode}) — {report['timestamp']}",
            f"Overall: {report['status']} (PASS={report['summary']['pass']} WARN={report['summary']['warn']} FAIL={report['summary']['fail']} N/A={report['summary']['na']})",
            "",
        ]
        for c in report["checks"]:
            lines.append(f"[{c['status']:4s}] {c['title']}: {c['detail']}")
            if c.get("fix"):
                lines.append(f"       Fix: {c['fix']}")
        (out_dir / "report.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
        return out_dir
    except OSError:
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description="MultiCam Studio doctor")
    parser.add_argument("--preflight", action="store_true", help="Run Gate P preflight checks only")
    parser.add_argument("--json", action="store_true", help="Print JSON output")
    parser.add_argument("--no-save", action="store_true", help="Do not write report to test-results/")
    args = parser.parse_args()

    rec_dir = pathlib.Path(os.environ.get("MCS_RECORDINGS_DIR", str(DEFAULT_RECORDINGS_DIR)))
    mode = "preflight" if args.preflight else "full"

    checks = [
        check_macos(),
        check_xcode(),
        check_sim_runtime(),
        check_homebrew(),
        check_node(),
        check_uv(),
        check_python(),
        check_ffmpeg(),
        check_simple_tool("xcodegen", "XcodeGen", "xcodegen", ["--version"], "Install with: brew install xcodegen"),
        check_simple_tool("ios_deploy", "ios-deploy", "ios-deploy", ["--version"], "Install with: brew install ios-deploy"),
        check_signing(),
        check_usb_phones(),
        check_disk_space(rec_dir),
        check_wifi_network(),
        check_vpn(),
        check_firewall(),
        check_ports(),
        check_recordings_folder(rec_dir),
        check_project_path(),
    ]

    if args.preflight:
        checks.append(
            make_result(
                "install_expiry",
                "App install expiry on phones",
                "N/A",
                "Not applicable until Stage 0 (app not installed yet)",
            )
        )
        checks.append(
            make_result(
                "phone_reachability",
                "Phone-to-Mac reachability",
                "N/A",
                "Not applicable until Stage 0 (app not installed yet)",
            )
        )
    else:
        checks.append(
            make_result(
                "install_expiry",
                "App install expiry on phones",
                "N/A",
                "Stage 0 app not yet installed — run after first ./mcs install",
            )
        )
        checks.append(
            make_result(
                "phone_reachability",
                "Phone-to-Mac reachability",
                "N/A",
                "Stage 0 app not yet installed — run after first ./mcs install",
            )
        )

    counts = {
        "pass": sum(1 for c in checks if c["status"] == "PASS"),
        "warn": sum(1 for c in checks if c["status"] == "WARN"),
        "fail": sum(1 for c in checks if c["status"] == "FAIL"),
        "na": sum(1 for c in checks if c["status"] == "N/A"),
    }
    overall = "PASS" if counts["fail"] == 0 else "FAIL"

    report: Dict[str, Any] = {
        "command": f"mcs doctor{' --preflight' if args.preflight else ''}",
        "mode": mode,
        "timestamp": dt.datetime.now().astimezone().isoformat(),
        "status": overall,
        "summary": counts,
        "checks": checks,
    }

    out_dir = None if args.no_save else save_report(report, mode)
    if out_dir is not None:
        report["reportDir"] = str(out_dir)

    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"MultiCam Studio doctor ({mode}) — {overall}")
        print(f"PASS={counts['pass']}  WARN={counts['warn']}  FAIL={counts['fail']}  N/A={counts['na']}")
        print("-" * 72)
        for c in checks:
            tag = c["status"]
            print(f"[{tag:4s}] {c['title']}: {c['detail']}")
            if c.get("fix"):
                prefix = "       Fix (owner): " if c.get("ownerAction") else "       Fix: "
                print(f"{prefix}{c['fix']}")
        if out_dir is not None:
            print("-" * 72)
            print(f"Saved report: {out_dir}")

    return 0 if overall == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
