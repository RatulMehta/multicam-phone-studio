import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMacMonotonicNs } from './config.js';
import { sanitizeId } from './transfer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_RECORDER_BIN = path.resolve(__dirname, '../native/mac_audio_recorder');

export interface AudioInputDevice {
  id: string;
  name: string;
}

export interface MacAudioStatus {
  recording: boolean;
  processing: boolean;
  sessionId: string | null;
  deviceId: string | null;
  outputPath: string | null;
  rawOutputPath: string | null;
}

/**
 * Voice cleanup filter chain for post-recording processing:
 * - highpass=f=85: removes lip plosives, breath thumps, and close-mic proximity rumble
 * - adeclick: removes sharp wireless/Bluetooth pops and mouth clicks
 * - equalizer=f=220: trims muddy proximity boom when the mic is very close to lips
 * - acompressor: evens out loudness between close-up and distant speech
 * - dynaudnorm: gentle adaptive leveling across longer distance changes
 * - alimiter: prevents digital clipping without harshness
 */
export const VOICE_CLEANUP_FILTER = [
  'highpass=f=85',
  'adeclick=w=55:o=75:t=2',
  'equalizer=f=220:t=q:w=1.2:g=-2.5',
  'acompressor=threshold=-20dB:ratio=3:attack=5:release=120:makeup=2',
  'dynaudnorm=f=150:g=15:p=0.92:m=10',
  'alimiter=limit=0.95',
].join(',');

/**
 * Runs non-destructive post-recording audio cleanup from `rawPath` -> `outputPath`.
 * Preserves the original raw file untouched.
 */
export function processRecordedAudio(rawPath: string, outputPath: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    if (!fs.existsSync(rawPath)) {
      resolve({ ok: false, error: 'Raw audio file not found' });
      return;
    }
    const tmpPath = `${outputPath}.tmp.wav`;
    const args = [
      '-y',
      '-i', rawPath,
      '-af', VOICE_CLEANUP_FILTER,
      '-ar', '48000',
      '-c:a', 'pcm_s16le',
      tmpPath,
    ];
    execFile('ffmpeg', args, { timeout: 120_000 }, (err, _stdout, stderr) => {
      if (err) {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
        // Fallback: copy raw file so outputPath still exists for review
        try {
          if (!fs.existsSync(outputPath)) fs.copyFileSync(rawPath, outputPath);
        } catch {
          // ignore
        }
        resolve({ ok: false, error: `${err.message}: ${stderr?.slice(-400) ?? ''}`.trim() });
        return;
      }
      try {
        fs.renameSync(tmpPath, outputPath);
        resolve({ ok: true });
      } catch (renameErr) {
        resolve({ ok: false, error: (renameErr as Error).message });
      }
    });
  });
}

/**
 * Enumerates macOS audio input devices via `ffmpeg -f avfoundation -list_devices true -i ""`.
 * Returns an empty array if ffmpeg is unavailable or not on macOS.
 */
export function listAudioInputDevices(): AudioInputDevice[] {
  let output = '';
  try {
    execFileSync('ffmpeg', ['-f', 'avfoundation', '-list_devices', 'true', '-i', ''], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
  } catch (err) {
    const e = err as { stderr?: string | Buffer; stdout?: string | Buffer };
    output = `${e.stdout?.toString() ?? ''}\n${e.stderr?.toString() ?? ''}`;
  }
  const devices: AudioInputDevice[] = [];
  let inAudioSection = false;
  for (const line of output.split(/\r?\n/)) {
    if (line.includes('AVFoundation audio devices:')) {
      inAudioSection = true;
      continue;
    }
    if (inAudioSection) {
      if (line.includes('AVFoundation video devices:')) {
        inAudioSection = false;
        continue;
      }
      const match = /\[(\d+)\]\s+(.+)$/.exec(line);
      if (match) {
        devices.push({ id: match[1], name: match[2].trim() });
      }
    }
  }
  return devices;
}

/**
 * Resolves a stored audio device identifier (either a device name like "USBAudio1.0"
 * or a legacy numeric AVFoundation index like "1") to the current live AVFoundation index.
 */
export function resolveAudioDeviceIndex(deviceIdOrName: string): { index: string; name: string } | null {
  const devices = listAudioInputDevices();
  const byName = devices.find((d) => d.name === deviceIdOrName);
  if (byName) return { index: byName.id, name: byName.name };
  const byId = devices.find((d) => d.id === deviceIdOrName);
  if (byId) return { index: byId.id, name: byId.name };
  return null;
}

/**
 * Records 48 kHz PCM WAV from a selected macOS AVFoundation audio input
 * aligned to the coordinator's scheduledStartNs / scheduledStopNs.
 *
 * Uses a large thread queue and async resampling during capture to eliminate
 * Bluetooth/wireless buffer-underrun pops, then runs non-destructive voice
 * cleanup into `audio.wav` (keeping `audio_raw.wav` intact).
 */
export class MacAudioRecorder {
  private proc: ChildProcess | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  private stopTimer: NodeJS.Timeout | null = null;
  private currentSessionId: string | null = null;
  private currentDeviceId: string | null = null;
  private currentOutputPath: string | null = null;
  private currentRawOutputPath: string | null = null;
  private currentTimingPath: string | null = null;
  private processing = false;
  private exitPromise: Promise<void> | null = null;

  getStatus(): MacAudioStatus {
    return {
      recording: this.proc !== null || this.startTimer !== null,
      processing: this.processing,
      sessionId: this.currentSessionId,
      deviceId: this.currentDeviceId,
      outputPath: this.currentOutputPath,
      rawOutputPath: this.currentRawOutputPath,
    };
  }

  startScheduled(
    sessionId: string,
    deviceId: string,
    recordingsDir: string,
    scheduledStartNs: bigint,
  ): { outputPath: string; rawOutputPath: string; timingPath: string } {
    this.stopNow();
    const safeSession = sanitizeId(sessionId, 'sessionId');
    const dir = path.join(recordingsDir, 'Master Audio', safeSession);
    fs.mkdirSync(dir, { recursive: true });
    const rawOutputPath = path.join(dir, 'audio_raw.wav');
    const outputPath = path.join(dir, 'audio.wav');
    const timingPath = path.join(dir, 'timing.jsonl');
    const logPath = path.join(dir, 'ffmpeg.log');

    this.currentSessionId = sessionId;
    this.currentDeviceId = deviceId;
    this.currentOutputPath = outputPath;
    this.currentRawOutputPath = rawOutputPath;
    this.currentTimingPath = timingPath;

    const nowNs = getMacMonotonicNs();
    const delayMs = Math.max(0, Number(scheduledStartNs - nowNs) / 1e6);

    const resolved = resolveAudioDeviceIndex(deviceId);
    const inputIndex = resolved?.index ?? deviceId;
    const deviceName = resolved?.name ?? deviceId;
    const useNative = fs.existsSync(NATIVE_RECORDER_BIN);

    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      const actualStartNs = getMacMonotonicNs();
      this.appendTiming(timingPath, {
        event: 'start',
        sessionId,
        deviceId,
        deviceName,
        inputIndex,
        engine: useNative ? 'coreaudio' : 'ffmpeg-fallback',
        sampleRate: 48000,
        macScheduledStartNs: scheduledStartNs.toString(),
        macActualStartNs: actualStartNs.toString(),
        startDeltaMs: Number(actualStartNs - scheduledStartNs) / 1e6,
        ts: new Date().toISOString(),
      });

      const logStream = fs.createWriteStream(logPath, { flags: 'a' });
      const proc = useNative
        ? spawn(
            NATIVE_RECORDER_BIN,
            [
              '--device', deviceName,
              '--output', rawOutputPath,
              '--sample-rate', '48000',
            ],
            { stdio: ['pipe', 'ignore', 'pipe'] },
          )
        : spawn(
            'ffmpeg',
            [
              '-y',
              '-thread_queue_size', '4096',
              '-f', 'avfoundation',
              '-i', `:${inputIndex}`,
              '-ar', '48000',
              '-c:a', 'pcm_s16le',
              rawOutputPath,
            ],
            { stdio: ['pipe', 'ignore', 'pipe'] },
          );
      proc.stderr?.pipe(logStream);
      this.proc = proc;
      this.exitPromise = new Promise<void>((resolve) => {
        proc.on('exit', (code, signal) => {
          logStream.end();
          if (this.proc === proc) {
            this.proc = null;
          }
          this.appendTiming(timingPath, {
            event: 'process_exit',
            sessionId,
            deviceId,
            code,
            signal,
            macExitNs: getMacMonotonicNs().toString(),
            ts: new Date().toISOString(),
          });
          resolve();
        });
      });
    }, delayMs);

    return { outputPath, rawOutputPath, timingPath };
  }

  stopScheduled(
    scheduledStopNs: bigint,
    onProcessed?: (result: { ok: boolean; error?: string; outputPath: string; rawOutputPath: string }) => void,
  ): void {
    const outputPath = this.currentOutputPath;
    const rawOutputPath = this.currentRawOutputPath;
    const timingPath = this.currentTimingPath;
    const sessionId = this.currentSessionId;

    if (!this.proc && !this.startTimer) {
      if (onProcessed && outputPath && rawOutputPath) {
        onProcessed({ ok: true, outputPath, rawOutputPath });
      }
      return;
    }
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    const nowNs = getMacMonotonicNs();
    const delayMs = Math.max(0, Number(scheduledStopNs - nowNs) / 1e6);
    this.stopTimer = setTimeout(async () => {
      this.stopTimer = null;
      const exitWait = this.exitPromise;
      this.stopNow(scheduledStopNs);
      if (exitWait) {
        await Promise.race([exitWait, new Promise((r) => setTimeout(r, 4000))]);
      }
      if (rawOutputPath && outputPath && fs.existsSync(rawOutputPath)) {
        this.processing = true;
        const result = await processRecordedAudio(rawOutputPath, outputPath);
        this.processing = false;
        if (timingPath && sessionId) {
          this.appendTiming(timingPath, {
            event: 'audio_processed',
            sessionId,
            ok: result.ok,
            error: result.error ?? null,
            ts: new Date().toISOString(),
          });
        }
        onProcessed?.({ ...result, outputPath, rawOutputPath });
      } else {
        onProcessed?.({ ok: true, outputPath: outputPath ?? '', rawOutputPath: rawOutputPath ?? '' });
      }
    }, delayMs);
  }

  stopNow(scheduledStopNs?: bigint): void {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    const timingPath = this.currentTimingPath;
    const sessionId = this.currentSessionId;
    const deviceId = this.currentDeviceId;
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      const actualStopNs = getMacMonotonicNs();
      if (timingPath && sessionId && deviceId) {
        this.appendTiming(timingPath, {
          event: 'stop',
          sessionId,
          deviceId,
          macScheduledStopNs: scheduledStopNs?.toString() ?? null,
          macActualStopNs: actualStopNs.toString(),
          stopDeltaMs: scheduledStopNs ? Number(actualStopNs - scheduledStopNs) / 1e6 : null,
          ts: new Date().toISOString(),
        });
      }
      try {
        p.stdin?.write('q\n');
        p.stdin?.end();
      } catch {
        // ignore write errors if process already exited
      }
      setTimeout(() => {
        if (!p.killed) {
          try {
            p.kill('SIGINT');
          } catch {
            // ignore
          }
        }
      }, 1500);
    }
    this.currentSessionId = null;
    this.currentDeviceId = null;
    this.currentOutputPath = null;
    this.currentRawOutputPath = null;
    this.currentTimingPath = null;
  }

  private appendTiming(timingPath: string, entry: Record<string, unknown>): void {
    try {
      fs.appendFileSync(timingPath, `${JSON.stringify(entry)}\n`);
    } catch {
      // ignore write errors
    }
  }
}
