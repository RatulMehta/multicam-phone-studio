import fs from 'node:fs';
import path from 'node:path';

export type ActivityLevel = 'INFO' | 'OK' | 'WARN' | 'ERROR';

const MAX_LOG_BYTES = 10 * 1024 * 1024; // 10 MB before rotating to activity.prev.log

function formatLocalTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatBytes(bytes: unknown): string {
  const n = typeof bytes === 'number' ? bytes : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/**
 * Plain-English, append-only activity log stored at `<recordingsDir>/logs/activity.log`.
 * Rotates automatically to `activity.prev.log` at 10 MB so disk usage stays bounded.
 */
export class ActivityLogger {
  readonly logDir: string;
  readonly logPath: string;
  readonly prevLogPath: string;
  private maxBytes: number;

  constructor(recordingsDir: string, options: { maxBytes?: number } = {}) {
    this.logDir = path.join(recordingsDir, 'logs');
    this.logPath = path.join(this.logDir, 'activity.log');
    this.prevLogPath = path.join(this.logDir, 'activity.prev.log');
    this.maxBytes = options.maxBytes ?? MAX_LOG_BYTES;
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
    } catch {
      // ignore if directory cannot be created yet
    }
  }

  log(level: ActivityLevel, message: string): string {
    const clean = message.replace(/\s+/g, ' ').trim();
    const line = `[${formatLocalTimestamp()}] [${level}] ${clean}`;
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      this.rotateIfNeeded();
      fs.appendFileSync(this.logPath, `${line}\n`, 'utf8');
    } catch {
      // logging must never crash the coordinator
    }
    return line;
  }

  info(message: string): string {
    return this.log('INFO', message);
  }

  ok(message: string): string {
    return this.log('OK', message);
  }

  warn(message: string): string {
    return this.log('WARN', message);
  }

  error(message: string): string {
    return this.log('ERROR', message);
  }

  logEvent(
    eventType: string,
    details: Record<string, unknown> = {},
    opts: { deviceName?: string; sessionId?: string } = {},
  ): string | null {
    const who = opts.deviceName ? `${opts.deviceName}` : '';
    const session = opts.sessionId ? ` [${opts.sessionId}]` : '';
    switch (eventType) {
      case 'device_paired':
        return this.ok(`Phone paired: ${details.name ?? who}`);
      case 'upload_verified': {
        const size = formatBytes(details.sizeBytes);
        const tag = details.isFinal ? ' (final segment)' : '';
        return this.ok(`Uploaded & verified ${details.filename ?? 'file'} from ${who || 'phone'}${size ? ` (${size})` : ''}${tag}${session}`);
      }
      case 'upload_verify_failed':
        return this.error(`Upload verification failed for ${details.filename ?? 'file'} from ${who || 'phone'}: ${details.error ?? 'checksum mismatch'}${session}`);
      case 'segments_stitched': {
        const dur = typeof details.durationSec === 'number' ? `${details.durationSec.toFixed(1)}s` : '';
        const size = formatBytes(details.sizeBytes);
        const cleaned = typeof details.removedSegments === 'number' && details.removedSegments > 0
          ? ` — cleaned up ${details.removedSegments} raw segments`
          : '';
        return this.ok(
          `Video stitched cleanly for ${who || 'phone'}: ${details.segmentCount ?? '?'} segments -> full.mov${dur || size ? ` (${[dur, size].filter(Boolean).join(', ')})` : ''}${cleaned}${session}`,
        );
      }
      case 'segments_stitch_failed':
        return this.error(`Video stitching failed for ${who || 'phone'}: ${details.error ?? 'unknown FFmpeg error'}${session}`);
      case 'mac_audio_scheduled':
        return this.info(`Mac microphone recording scheduled${session}`);
      case 'mac_audio_processed':
        return details.ok
          ? this.ok(`Mac microphone audio saved cleanly${session}`)
          : this.error(`Mac microphone audio failed: ${details.error ?? 'unknown error'}${session}`);
      case 'session_start_scheduled':
        return this.info(`Recording starting on selected phones${session}`);
      case 'session_watching_started':
        return this.info(`Motion-triggered watching started${session}`);
      case 'session_stop_scheduled':
        return this.info(`Stopping recording (${details.reason ?? 'operator stop'})${session}`);
      case 'session_aborted':
        return this.warn(`Recording aborted by operator${session}`);
      case 'open_recordings_failed':
        return this.error(`Could not open recordings folder: ${details.error ?? 'unknown error'}`);
      default:
        return this.info(`${eventType}${who ? ` (${who})` : ''}${session}`);
    }
  }

  readRecent(limit = 200): string[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    try {
      if (!fs.existsSync(this.logPath)) return [];
      const content = fs.readFileSync(this.logPath, 'utf8');
      const lines = content.split('\n').filter((l) => l.length > 0);
      return lines.slice(-safeLimit);
    } catch {
      return [];
    }
  }

  private rotateIfNeeded(): void {
    try {
      if (!fs.existsSync(this.logPath)) return;
      const stat = fs.statSync(this.logPath);
      if (stat.size >= this.maxBytes) {
        if (fs.existsSync(this.prevLogPath)) {
          fs.unlinkSync(this.prevLogPath);
        }
        fs.renameSync(this.logPath, this.prevLogPath);
      }
    } catch {
      // ignore rotation errors
    }
  }
}
