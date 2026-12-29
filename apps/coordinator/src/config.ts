import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface CoordinatorConfig {
  port: number;
  dashboardHost: string;
  lanHost: string;
  recordingsDir: string;
  dbPath: string;
  dashboardDistDir: string;
  macBootId: string;
  skipMacSpeakerChecks: boolean;
  /** Minimum free bytes required on Mac disk before accepting upload chunks (default 1 GB). */
  uploadMinFreeBytes: number;
}

export function detectLanIPv4(): string {
  const ifaces = os.networkInterfaces();
  // Prefer en0 (Wi-Fi / primary LAN on macOS)
  const en0 = ifaces.en0 ?? [];
  const en0v4 = en0.find((a) => a.family === 'IPv4' && !a.internal);
  if (en0v4) return en0v4.address;
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs || name.startsWith('utun') || name.startsWith('awdl') || name.startsWith('llw')) continue;
    const hit = addrs.find((a) => a.family === 'IPv4' && !a.internal);
    if (hit) return hit.address;
  }
  return '127.0.0.1';
}

export function detectMacBootId(): string {
  try {
    const out = execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' }).trim();
    const match = /sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)/.exec(out);
    if (match) return `${match[1]}.${match[2]}`;
  } catch {
    // Fallback for non-macOS CI
  }
  return `boot-${Math.floor(Date.now() / 1000)}-${crypto.randomBytes(3).toString('hex')}`;
}

export function getMacMonotonicNs(): bigint {
  return process.hrtime.bigint();
}

export function getFreeDiskBytes(dirPath: string): number {
  try {
    const stats = fs.statfsSync(dirPath);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return 0;
  }
}

export function estimateRequiredMacBytes(phoneCount: number, plannedMinutes: number, bitrateMbps: number): number {
  // Video + 768 kbps mono PCM audio
  const bytesPerSecPerPhone = ((bitrateMbps * 1_000_000) + 768_000) / 8;
  const originals = bytesPerSecPerPhone * (plannedMinutes * 60) * phoneCount;
  // Originals + aligned copies + 10 GB spare (PLAN.md Section 4.3)
  return Math.ceil(originals * 2 + 10 * 1024 * 1024 * 1024);
}

export function defaultRecordingsDir(): string {
  if (process.env.MCS_RECORDINGS_DIR) return process.env.MCS_RECORDINGS_DIR;
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../recordings');
}

function defaultDashboardDistDir(): string {
  const fromModule = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dashboard/dist');
  if (fs.existsSync(fromModule)) return fromModule;
  return path.resolve(process.cwd(), 'apps/dashboard/dist');
}

export function buildConfig(overrides: Partial<CoordinatorConfig> = {}): CoordinatorConfig {
  const recordingsDir = overrides.recordingsDir ?? defaultRecordingsDir();
  fs.mkdirSync(recordingsDir, { recursive: true });
  const dataDir = path.join(recordingsDir, '.coordinator');
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    port: overrides.port ?? Number.parseInt(process.env.MCS_PORT ?? '8420', 10),
    dashboardHost: overrides.dashboardHost ?? '127.0.0.1',
    lanHost: overrides.lanHost ?? detectLanIPv4(),
    recordingsDir,
    dbPath: overrides.dbPath ?? path.join(dataDir, 'multicam.sqlite'),
    dashboardDistDir: overrides.dashboardDistDir ?? defaultDashboardDistDir(),
    macBootId: overrides.macBootId ?? detectMacBootId(),
    skipMacSpeakerChecks: overrides.skipMacSpeakerChecks ?? false,
    uploadMinFreeBytes: overrides.uploadMinFreeBytes ?? 1 * 1024 * 1024 * 1024,
  };
}
