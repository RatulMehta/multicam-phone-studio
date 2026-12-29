import { WebSocket } from 'ws';
import crypto from 'node:crypto';
import {
  PROTOCOL_VERSION,
  makeMessage,
  type ProtocolMessage,
  type TakeState,
  type ThermalState,
} from '@multicam/protocol';

export interface SimClockConfig {
  initialOffsetMs: number;
  driftPpm: number;
}

export class SimClock {
  private readonly baseNs: bigint;
  readonly bootId: string;
  readonly offsetMs: number;
  readonly driftPpm: number;

  constructor(cfg: SimClockConfig = { initialOffsetMs: 0, driftPpm: 0 }) {
    this.baseNs = process.hrtime.bigint();
    this.offsetMs = cfg.initialOffsetMs;
    this.driftPpm = cfg.driftPpm;
    this.bootId = `sim-boot-${crypto.randomBytes(3).toString('hex')}`;
  }

  nowNs(): bigint {
    const elapsedNs = Number(process.hrtime.bigint() - this.baseNs);
    const drifted = elapsedNs * (1 + this.driftPpm / 1_000_000);
    return this.baseNs + BigInt(Math.round(drifted + this.offsetMs * 1_000_000));
  }
}

export type SimFault = 'none' | 'not_ready_permission' | 'fail_on_start' | 'wifi_drop_during_take';

export interface SimPhoneOptions {
  deviceId: string;
  name: string;
  coordinatorHost: string;
  coordinatorPort: number;
  clock?: SimClockConfig;
  thermalState?: ThermalState;
  fault?: SimFault;
}

interface SimTake {
  takeId: string;
  state: TakeState;
  reason?: string;
  startedAtMs?: number;
  videoFrames: number;
  audioSamples: number;
  fileSizeBytes: number;
}

export class SimPhone {
  readonly deviceId: string;
  readonly name: string;
  readonly clock: SimClock;
  private readonly host: string;
  private readonly port: number;
  private readonly thermalState: ThermalState;
  private readonly fault: SimFault;
  private secret: string | null = null;
  private ws: WebSocket | null = null;
  private takes = new Map<string, SimTake>();
  private healthTimer: NodeJS.Timeout | null = null;
  private handledStarts = new Set<string>();
  receivedSlates: string[] = [];
  identifyCount = 0;

  constructor(opts: SimPhoneOptions) {
    this.deviceId = opts.deviceId;
    this.name = opts.name;
    this.host = opts.coordinatorHost;
    this.port = opts.coordinatorPort;
    this.clock = new SimClock(opts.clock);
    this.thermalState = opts.thermalState ?? 'nominal';
    this.fault = opts.fault ?? 'none';
  }

  getTakeState(takeId: string): TakeState | undefined {
    return this.takes.get(takeId)?.state;
  }

  async pair(token: string): Promise<void> {
    const res = await fetch(`http://${this.host}:${this.port}/api/device/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token,
        deviceId: this.deviceId,
        name: this.name,
        protocolVersion: PROTOCOL_VERSION,
        isSimulated: true,
        capabilities: {
          model: 'SimPhone 1',
          osVersion: '18.5',
          appVersion: '0.1.0',
          isSimulated: true,
          maxProvenMinutes: 60,
          supportedBitratesMbps: [8, 12],
          captureMode: 'sample_buffer',
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`Pair failed (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as { secret: string };
    this.secret = body.secret;
  }

  async connect(): Promise<void> {
    if (!this.secret) throw new Error('Must pair before connecting');
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://${this.host}:${this.port}/ws/device?deviceId=${encodeURIComponent(this.deviceId)}&secret=${encodeURIComponent(this.secret!)}`,
      );
      this.ws = ws;
      ws.on('open', () => {
        ws.send(
          JSON.stringify(
            makeMessage('HELLO', this.deviceId, {
              payload: { name: this.name, isSimulated: true, bootId: this.clock.bootId },
            }),
          ),
        );
        this.sendSnapshot();
        this.startHealthLoop();
        resolve();
      });
      ws.on('message', (raw) => this.handleMessage(raw.toString()));
      ws.on('error', (err) => reject(err));
      ws.on('close', () => this.stopHealthLoop());
    });
  }

  async disconnect(): Promise<void> {
    this.stopHealthLoop();
    if (this.ws) {
      const w = this.ws;
      this.ws = null;
      await new Promise<void>((resolve) => {
        if (w.readyState === WebSocket.CLOSED) return resolve();
        w.once('close', () => resolve());
        w.close();
      });
    }
  }

  private send(msg: ProtocolMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private sendSnapshot(): void {
    const takesArr = Array.from(this.takes.values()).map((t) => ({
      takeId: t.takeId,
      state: t.state,
      reason: t.reason,
      segments: [
        {
          segmentId: 'seg-001',
          status:
            t.state === 'RECORDING'
              ? ('RECORDING' as const)
              : t.state === 'FAILED'
                ? ('FAILED' as const)
                : ('RECORDED' as const),
          fileSizeBytes: t.fileSizeBytes,
          videoFramesWritten: t.videoFrames,
          audioSamplesWritten: t.audioSamples,
        },
      ],
    }));
    this.send(
      makeMessage('STATE_SNAPSHOT', this.deviceId, {
        payload: {
          connectionState: 'ONLINE',
          takes: takesArr,
          bootId: this.clock.bootId,
          isSimulated: true,
          thermalState: this.thermalState,
          batteryLevel: 0.92,
          isCharging: true,
          freeDiskBytes: 18_000_000_000,
        },
      }),
    );
  }

  private startHealthLoop(): void {
    this.stopHealthLoop();
    this.healthTimer = setInterval(() => {
      const active = Array.from(this.takes.values()).find((t) => t.state === 'RECORDING');
      if (active) {
        active.videoFrames += 60;
        active.audioSamples += 96_000;
        active.fileSizeBytes += 3_000_000;
      }
      this.send(
        makeMessage('HEALTH', this.deviceId, {
          takeId: active?.takeId,
          payload: {
            takeId: active?.takeId,
            takeState: active?.state ?? 'IDLE',
            thermalState: this.thermalState,
            batteryLevel: 0.92,
            isCharging: true,
            lowPowerMode: false,
            freeDiskBytes: 18_000_000_000,
            videoFramesWritten: active?.videoFrames ?? 0,
            audioSamplesWritten: active?.audioSamples ?? 0,
            droppedFrames: 0,
            writerNotReadyCount: 0,
            fileSizeBytes: active?.fileSizeBytes ?? 0,
            framesInLast2s: active ? 60 : 0,
            audioInLast2s: active ? 96_000 : 0,
            bootId: this.clock.bootId,
            warnings: [],
          },
        }),
      );
    }, 500);
  }

  private stopHealthLoop(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  private handleMessage(raw: string): void {
    let msg: ProtocolMessage;
    try {
      msg = JSON.parse(raw) as ProtocolMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'ACK':
        break;
      case 'CLOCK_PING':
        this.send(
          makeMessage('CLOCK_PONG', this.deviceId, {
            inReplyTo: msg.messageId,
            takeId: msg.takeId,
            payload: {
              phoneHostNs: this.clock.nowNs().toString(),
              bootId: this.clock.bootId,
            },
          }),
        );
        break;
      case 'IDENTIFY':
        this.identifyCount += 1;
        this.send(makeMessage('ACK', this.deviceId, { inReplyTo: msg.messageId, payload: { ok: true } }));
        break;
      case 'SET_CAMERA':
      case 'PREVIEW_START':
      case 'PREVIEW_STOP':
        this.send(makeMessage('ACK', this.deviceId, { inReplyTo: msg.messageId, payload: { ok: true } }));
        break;
      case 'PREPARE': {
        this.send(makeMessage('ACK', this.deviceId, { inReplyTo: msg.messageId, payload: { ok: true } }));
        const takeId = msg.takeId!;
        if (this.fault === 'not_ready_permission') {
          this.takes.set(takeId, { takeId, state: 'NOT_READY', reason: 'camera_permission_denied', videoFrames: 0, audioSamples: 0, fileSizeBytes: 0 });
          this.send(makeMessage('NOT_READY', this.deviceId, { takeId, payload: { reason: 'camera_permission_denied' } }));
        } else {
          this.takes.set(takeId, { takeId, state: 'READY', videoFrames: 0, audioSamples: 0, fileSizeBytes: 0 });
          this.send(makeMessage('READY', this.deviceId, { takeId, payload: { simulated: true } }));
        }
        break;
      }
      case 'ARM': {
        this.send(makeMessage('ACK', this.deviceId, { inReplyTo: msg.messageId, payload: { ok: true } }));
        const take = this.takes.get(msg.takeId!);
        if (take && take.state === 'READY') take.state = 'ARMED';
        break;
      }
      case 'START_AT': {
        this.send(makeMessage('ACK', this.deviceId, { inReplyTo: msg.messageId, payload: { ok: true } }));
        const takeId = msg.takeId!;
        // Idempotent START_AT (PLAN.md Section 4.2)
        if (this.handledStarts.has(takeId)) return;
        this.handledStarts.add(takeId);
        const take = this.takes.get(takeId) ?? { takeId, state: 'IDLE' as TakeState, videoFrames: 0, audioSamples: 0, fileSizeBytes: 0 };
        this.takes.set(takeId, take);

        if (this.fault === 'fail_on_start') {
          take.state = 'FAILED';
          take.reason = 'simulated_encoder_failure';
          this.send(makeMessage('FAILED', this.deviceId, { takeId, payload: { reason: take.reason } }));
          return;
        }
        take.state = 'RECORDING';
        take.startedAtMs = Date.now();
        take.videoFrames = 30;
        take.audioSamples = 48_000;
        take.fileSizeBytes = 1_500_000;
        this.send(makeMessage('STARTED', this.deviceId, { takeId, payload: { lateStartMs: 0 } }));
        break;
      }
      case 'SLATE':
        this.send(makeMessage('ACK', this.deviceId, { inReplyTo: msg.messageId, payload: { ok: true } }));
        if (typeof msg.payload?.slateId === 'string') {
          this.receivedSlates.push(msg.payload.slateId);
        }
        break;
      case 'STOP_AT':
      case 'ABORT': {
        this.send(makeMessage('ACK', this.deviceId, { inReplyTo: msg.messageId, payload: { ok: true } }));
        const take = this.takes.get(msg.takeId!);
        if (!take) return;
        take.state = msg.type === 'ABORT' ? 'ABORTED' : 'RECORDED';
        this.send(
          makeMessage('FINALIZED', this.deviceId, {
            takeId: take.takeId,
            payload: {
              status: take.state,
              videoFramesWritten: take.videoFrames,
              audioSamplesWritten: take.audioSamples,
              fileSizeBytes: take.fileSizeBytes,
            },
          }),
        );
        break;
      }
      default:
        break;
    }
  }
}
