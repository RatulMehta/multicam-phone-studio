import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RemoteTriggerStatus {
  abShutterEnabled: boolean;
  abShutterConnected: boolean;
  abShutterSeized: boolean;
  lastTriggerAt: string | null;
  lastTriggerSource: string | null;
}

export interface RemoteTriggerCallbacks {
  onStatusChange(): void;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LISTENER_BIN = path.resolve(__dirname, '../native/ab_shutter_listener');

/**
 * Manages the native macOS IOKit HID listener for the AB Shutter 3 Bluetooth LE
 * button (Vendor ID 0x248A, Product ID 0x8266).
 *
 * When enabled, the native helper opens the AB Shutter 3 exclusively
 * (`kIOHIDOptionsTypeSeizeDevice`) so pressing it does NOT change macOS volume,
 * and POSTs directly to `/api/remote/toggle` even if the browser tab is not focused.
 */
export class RemoteTriggerService {
  private proc: ChildProcess | null = null;
  private abShutterEnabled = true;
  private abShutterConnected = false;
  private abShutterSeized = false;
  private coordinatorUrl = 'http://127.0.0.1:8420';
  private lastTriggerAt: string | null = null;
  private lastTriggerSource: string | null = null;
  private callbacks: RemoteTriggerCallbacks;

  constructor(callbacks: RemoteTriggerCallbacks) {
    this.callbacks = callbacks;
  }

  getStatus(): RemoteTriggerStatus {
    return {
      abShutterEnabled: this.abShutterEnabled,
      abShutterConnected: this.abShutterConnected,
      abShutterSeized: this.abShutterSeized,
      lastTriggerAt: this.lastTriggerAt,
      lastTriggerSource: this.lastTriggerSource,
    };
  }

  setCoordinatorUrl(url: string): void {
    this.coordinatorUrl = url;
    if (this.abShutterEnabled) {
      this.restartListener();
    }
  }

  configure(opts: { abShutterEnabled?: boolean }): void {
    if (typeof opts.abShutterEnabled === 'boolean') {
      this.abShutterEnabled = opts.abShutterEnabled;
      if (this.abShutterEnabled) {
        this.restartListener();
      } else {
        this.stop();
      }
      this.callbacks.onStatusChange();
    }
  }

  recordTrigger(source: string): void {
    this.lastTriggerAt = new Date().toISOString();
    this.lastTriggerSource = source;
    this.callbacks.onStatusChange();
  }

  private restartListener(): void {
    this.stop();
    if (!fs.existsSync(LISTENER_BIN)) return;

    try {
      const proc = spawn(LISTENER_BIN, [], {
        env: { ...process.env, MCS_COORDINATOR_URL: this.coordinatorUrl },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.proc = proc;

      let buf = '';
      proc.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.startsWith('CONNECTED')) {
            this.abShutterConnected = true;
            this.abShutterSeized = line.includes('seized=true');
            this.callbacks.onStatusChange();
          } else if (line.startsWith('DISCONNECTED')) {
            this.abShutterConnected = false;
            this.abShutterSeized = false;
            this.callbacks.onStatusChange();
          } else if (line.startsWith('MANAGER_OPEN')) {
            if (line.includes('seized=true')) {
              this.abShutterSeized = true;
              this.callbacks.onStatusChange();
            }
          }
        }
      });

      proc.on('exit', () => {
        if (this.proc === proc) {
          this.proc = null;
          this.abShutterConnected = false;
          this.abShutterSeized = false;
          this.callbacks.onStatusChange();
        }
      });
    } catch {
      this.proc = null;
    }
  }

  stop(): void {
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.abShutterConnected = false;
    this.abShutterSeized = false;
  }
}
