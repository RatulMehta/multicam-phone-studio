import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import QRCode from 'qrcode';
import {
  PROTOCOL_VERSION,
  isProtocolCompatible,
  makeMessage,
  validateMessage,
  type CameraSettings,
  type DeviceCapabilities,
  type DeviceHealthPayload,
  type MessageType,
  type PairingQRData,
  type PlannedDurationMinutes,
  type ProtocolMessage,
  type SlatePayload,
  type StateSnapshotPayload,
  type VideoBitrateMbps,
} from '@multicam/protocol';
import {
  estimateRequiredMacBytes,
  getFreeDiskBytes,
  getMacMonotonicNs,
  type CoordinatorConfig,
} from './config.js';
import { CoordinatorDB } from './db.js';
import {
  DEFAULT_CHUNK_SIZE_BYTES,
  appendVerifiedChunk,
  finalizeVerifiedUpload,
  getNextOffsetBytes,
  isSegmentFilename,
  linkIntoPhoneFolder,
  resolveUploadPaths,
  stitchSegmentsLossless,
} from './transfer.js';
import { MacAudioRecorder, listAudioInputDevices } from './audio.js';
import { RemoteTriggerService } from './remote.js';
import { ActivityLogger } from './activityLog.js';

interface PendingAck {
  messageId: string;
  deviceId: string;
  message: ProtocolMessage;
  retriesLeft: number;
  timer: NodeJS.Timeout;
}

interface PendingPing {
  deviceId: string;
  takeId?: string;
  macSendNs: bigint;
}

export interface CoordinatorServer {
  app: FastifyInstance;
  db: CoordinatorDB;
  config: CoordinatorConfig;
  address: string;
  port: number;
  start(): Promise<{ address: string; port: number }>;
  stop(): Promise<void>;
  sendCommand(deviceId: string, type: MessageType, opts?: { takeId?: string; payload?: Record<string, unknown> }): ProtocolMessage | null;
  getStateSummary(): ReturnType<CoordinatorServerImpl['getStateSummary']>;
}

class CoordinatorServerImpl implements CoordinatorServer {
  readonly app: FastifyInstance;
  readonly db: CoordinatorDB;
  readonly config: CoordinatorConfig;
  readonly activityLog: ActivityLogger;
  address = '127.0.0.1';
  port = 0;

  private wss: WebSocketServer | null = null;
  private sockets = new Map<string, WebSocket>();
  private dashboardSockets = new Set<WebSocket>();
  private pendingAcks = new Map<string, PendingAck>();
  private pendingPings = new Map<string, PendingPing>();
  private stalenessTimer: NodeJS.Timeout | null = null;
  private seqCounter = 1;
  private audioRecorder = new MacAudioRecorder();
  private remoteTrigger: RemoteTriggerService;
  private processingSessions = new Map<
    string,
    {
      audioDone: boolean;
      expectedVideoDeviceIds: Set<string>;
      uploadedVideoDeviceIds: Set<string>;
      timer: NodeJS.Timeout;
    }
  >();
  private previewFrames = new Map<string, { data: Buffer; updatedAt: number }>();
  private sessionDeviceIds = new Set<string>();
  private pendingAutoStartSessionId: string | null = null;
  private lastRemoteToggleMs = 0;

  constructor(config: CoordinatorConfig) {
    this.config = config;
    this.activityLog = new ActivityLogger(config.recordingsDir);
    this.db = new CoordinatorDB(config.dbPath);
    // Reset stale ONLINE rows and leftover ACTIVE sessions on coordinator restart (PLAN.md Section 11.3)
    this.db.setAllDevicesOffline();
    this.db.abortStaleActiveSessions();
    this.activityLog.info('Coordinator starting — reset stale device/session states');
    this.remoteTrigger = new RemoteTriggerService({
      onStatusChange: () => this.broadcastDashboardState(),
    });
    const savedAbShutter = this.db.getSetting('abShutterEnabled');
    if (savedAbShutter !== null) {
      this.remoteTrigger.configure({ abShutterEnabled: savedAbShutter !== 'false' });
    }
    this.app = Fastify({ logger: false });
    this.setupRoutes();
  }

  private isLocalRequest(hostHeader: string | undefined, originHeader: string | undefined): boolean {
    if (hostHeader) {
      const hostOnly = hostHeader.split(':')[0]?.toLowerCase();
      if (hostOnly !== '127.0.0.1' && hostOnly !== 'localhost') return false;
    }
    if (originHeader) {
      try {
        const u = new URL(originHeader);
        if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  private setupRoutes(): void {
    // Health endpoint (open to LAN so phones can probe connectivity)
    this.app.get('/health', async () => {
      return {
        ok: true,
        server: 'multicam-coordinator',
        protocolVersion: PROTOCOL_VERSION,
        macBootId: this.config.macBootId,
        macMonotonicNs: getMacMonotonicNs().toString(),
      };
    });

    // Pairing endpoint (LAN, single-use 5-min token)
    this.app.post<{
      Body: {
        token: string;
        deviceId: string;
        name?: string;
        protocolVersion?: string;
        isSimulated?: boolean;
        capabilities?: DeviceCapabilities;
      };
    }>('/api/device/pair', async (req, reply) => {
      const body = req.body;
      if (!body?.token || !body?.deviceId) {
        return reply.code(400).send({ ok: false, error: 'token and deviceId are required' });
      }
      const pv = body.protocolVersion ?? PROTOCOL_VERSION;
      if (!isProtocolCompatible(pv)) {
        return reply.code(426).send({
          ok: false,
          error: `Incompatible protocol version '${pv}' (coordinator expects ${PROTOCOL_VERSION})`,
        });
      }
      const check = this.db.consumePairingToken(body.token, body.deviceId);
      if (!check.ok) {
        return reply.code(403).send({ ok: false, error: check.reason });
      }
      const existing = this.db.getDevice(body.deviceId);
      const secret = existing?.secret ?? crypto.randomBytes(24).toString('hex');
      const dev = this.db.upsertDevice({
        id: body.deviceId,
        name: body.name ?? existing?.name ?? `CAM-${this.db.listDevices().length + 1}`,
        secret,
        isSimulated: Boolean(body.isSimulated),
        connectionState: 'PAIRED_OFFLINE',
      });
      if (body.capabilities) {
        this.db.updateDeviceCapabilities(dev.id, body.capabilities);
      }
      this.sessionDeviceIds.add(dev.id);
      this.db.logEvent(getMacMonotonicNs(), 'device_paired', { name: dev.name, isSimulated: dev.isSimulated }, dev.id);
      this.broadcastDashboardState();
      const refreshed = await this.issuePairingToken();
      this.broadcastDashboardEvent({ type: 'PAIRING_REFRESHED', data: refreshed });
      return {
        ok: true,
        deviceId: dev.id,
        name: dev.name,
        secret,
        protocolVersion: PROTOCOL_VERSION,
        wsUrl: `ws://${this.config.lanHost}:${this.port}/ws/device?deviceId=${encodeURIComponent(dev.id)}&secret=${encodeURIComponent(secret)}`,
      };
    });

    // Dashboard API guard: 127.0.0.1 / localhost only with Host & Origin checks
    const guardLocal = (req: { headers: Record<string, string | string[] | undefined> }, reply: { code: (n: number) => { send: (o: unknown) => unknown } }): boolean => {
      const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (!this.isLocalRequest(host, origin)) {
        reply.code(403).send({ ok: false, error: 'Dashboard API is restricted to localhost' });
        return false;
      }
      return true;
    };

    this.app.get('/api/state', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      return this.getStateSummary();
    });

    this.app.post<{ Body?: { sessionId?: string } }>('/api/recordings/open', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      fs.mkdirSync(this.config.recordingsDir, { recursive: true });
      let targetPath = this.config.recordingsDir;
      const requestedId = typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
        ? req.body.sessionId.trim()
        : undefined;
      const candidateSession = requestedId
        ? this.db.getSession(requestedId)
        : this.db.listSessions().find((s) => fs.existsSync(path.join(this.config.recordingsDir, s.id, 'originals')));
      if (candidateSession) {
        const originalsDir = path.join(this.config.recordingsDir, candidateSession.id, 'originals');
        if (fs.existsSync(originalsDir)) {
          targetPath = originalsDir;
        }
      }
      execFile('open', [targetPath], (err) => {
        if (err) {
          this.db.logEvent(getMacMonotonicNs(), 'open_recordings_failed', { error: err.message });
          this.activityLog.logEvent('open_recordings_failed', { error: err.message });
        }
      });
      return { ok: true, path: targetPath };
    });

    this.app.get<{ Querystring: { limit?: string } }>('/api/logs', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const limit = Number.parseInt(req.query?.limit ?? '200', 10);
      return {
        ok: true,
        path: this.activityLog.logPath,
        lines: this.activityLog.readRecent(Number.isFinite(limit) ? limit : 200),
      };
    });

    this.app.post('/api/logs/open', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      fs.mkdirSync(this.activityLog.logDir, { recursive: true });
      if (!fs.existsSync(this.activityLog.logPath)) {
        this.activityLog.info('Activity log created');
      }
      execFile('open', ['-a', 'TextEdit', this.activityLog.logPath], (err) => {
        if (err) {
          execFile('open', [this.activityLog.logDir], () => {});
        }
      });
      return { ok: true, path: this.activityLog.logPath };
    });

    this.app.get('/api/audio/devices', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const devices = listAudioInputDevices();
      const selectedDeviceId = this.db.getSetting('audioInputDeviceId') || null;
      return { ok: true, devices, selectedDeviceId, status: this.audioRecorder.getStatus() };
    });

    this.app.post<{ Body: { deviceId?: string | null } }>('/api/audio/device', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const rawId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.trim() : '';
      this.db.setSetting('audioInputDeviceId', rawId);
      this.broadcastDashboardState();
      return { ok: true, selectedDeviceId: rawId || null };
    });

    this.app.post('/api/pairing/token', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      return this.issuePairingToken();
    });

    this.app.post<{ Params: { id: string }; Body: { name: string } }>('/api/devices/:id/rename', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const dev = this.db.getDevice(req.params.id);
      if (!dev) return reply.code(404).send({ ok: false, error: 'Device not found' });
      const cleanName = (req.body?.name ?? '').trim();
      if (!cleanName) return reply.code(400).send({ ok: false, error: 'name is required' });
      this.db.renameDevice(dev.id, cleanName);
      this.broadcastDashboardState();
      return { ok: true, id: dev.id, name: cleanName };
    });

    this.app.post<{ Params: { id: string }; Body: { room: string } }>('/api/devices/:id/room', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const dev = this.db.getDevice(req.params.id);
      if (!dev) return reply.code(404).send({ ok: false, error: 'Device not found' });
      const cleanRoom = (req.body?.room ?? '').trim() || 'Room 1';
      this.db.setDeviceRoom(dev.id, cleanRoom);
      this.broadcastDashboardState();
      return { ok: true, id: dev.id, room: cleanRoom };
    });

    this.app.get('/api/remote/status', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      return { ok: true, remote: this.remoteTrigger.getStatus() };
    });

    this.app.post<{ Body: { abShutterEnabled?: boolean; motionTriggered?: boolean } }>('/api/remote/config', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      if (typeof req.body?.abShutterEnabled === 'boolean') {
        this.db.setSetting('abShutterEnabled', String(req.body.abShutterEnabled));
        this.remoteTrigger.configure({ abShutterEnabled: req.body.abShutterEnabled });
      }
      if (typeof req.body?.motionTriggered === 'boolean') {
        this.db.setSetting('motionTriggered', String(req.body.motionTriggered));
        this.broadcastDashboardState();
      }
      return {
        ok: true,
        remote: this.remoteTrigger.getStatus(),
        motionTriggered: this.db.getSetting('motionTriggered') === 'true',
      };
    });

    this.app.post<{ Body: { source?: string } }>('/api/remote/trigger', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const source = typeof req.body?.source === 'string' && req.body.source.trim()
        ? req.body.source.trim()
        : 'AB Shutter 3';
      this.remoteTrigger.recordTrigger(source);
      this.db.logEvent(getMacMonotonicNs(), 'remote_trigger', { source });
      return { ok: true, remote: this.remoteTrigger.getStatus() };
    });

    this.app.post<{ Body: { source?: string } }>('/api/remote/toggle', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const source = typeof req.body?.source === 'string' && req.body.source.trim()
        ? req.body.source.trim()
        : 'AB Shutter 3';
      this.remoteTrigger.recordTrigger(source);
      this.db.logEvent(getMacMonotonicNs(), 'remote_toggle', { source });
      const actionResult = await this.handleRemoteToggle(source);
      this.broadcastDashboardEvent({ type: 'REMOTE_TOGGLE', source, ts: new Date().toISOString() });
      return { ok: true, source, ...actionResult, remote: this.remoteTrigger.getStatus() };
    });

    this.app.post<{ Body: { deviceIds?: string[] } }>('/api/devices/selection', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const deviceIds = Array.isArray(req.body?.deviceIds)
        ? req.body.deviceIds.filter((id): id is string => typeof id === 'string')
        : [];
      this.db.setSetting('selectedDeviceIds', JSON.stringify(deviceIds));
      return { ok: true, deviceIds };
    });

    this.app.post<{ Params: { id: string } }>('/api/devices/:id/identify', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const msg = this.sendCommand(req.params.id, 'IDENTIFY', { payload: { durationSec: 2 } });
      if (!msg) return reply.code(409).send({ ok: false, error: 'Device is offline' });
      return { ok: true, messageId: msg.messageId };
    });

    this.app.post<{ Params: { id: string } }>('/api/devices/:id/preview/start', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const msg = this.sendCommand(req.params.id, 'PREVIEW_START');
      if (!msg) return reply.code(409).send({ ok: false, error: 'Device is offline' });
      return { ok: true, messageId: msg.messageId };
    });

    this.app.post<{ Params: { id: string } }>('/api/devices/:id/preview/stop', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      this.previewFrames.delete(req.params.id);
      const msg = this.sendCommand(req.params.id, 'PREVIEW_STOP');
      return { ok: true, sent: Boolean(msg), messageId: msg?.messageId ?? null };
    });

    this.app.get<{ Params: { id: string } }>('/api/devices/:id/preview.jpg', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const frame = this.previewFrames.get(req.params.id);
      if (!frame) return reply.code(404).send({ ok: false, error: 'No preview frame yet' });
      return reply
        .header('Cache-Control', 'no-store, no-cache, must-revalidate')
        .header('Content-Type', 'image/jpeg')
        .send(frame.data);
    });

    this.app.post<{ Params: { id: string }; Body: CameraSettings }>('/api/devices/:id/camera', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const dev = this.db.getDevice(req.params.id);
      if (!dev) return reply.code(404).send({ ok: false, error: 'Device not found' });
      const body = req.body ?? {};
      const settings: CameraSettings = {
        exposureBiasEv: typeof body.exposureBiasEv === 'number' && Number.isFinite(body.exposureBiasEv) ? body.exposureBiasEv : 0,
        exposureMode: body.exposureMode === 'manual' ? 'manual' : 'auto',
        iso: typeof body.iso === 'number' && Number.isFinite(body.iso) ? body.iso : undefined,
        shutterSec: typeof body.shutterSec === 'number' && Number.isFinite(body.shutterSec) ? body.shutterSec : undefined,
        focusMode: body.focusMode === 'locked' ? 'locked' : 'auto',
        lensPosition: typeof body.lensPosition === 'number' && Number.isFinite(body.lensPosition) ? Math.max(0, Math.min(1, body.lensPosition)) : undefined,
        whiteBalanceMode: body.whiteBalanceMode === 'locked' ? 'locked' : 'auto',
      };
      this.db.setSetting(`camera:${dev.id}`, JSON.stringify(settings));
      const msg = this.sendCommand(dev.id, 'SET_CAMERA', { payload: settings as unknown as Record<string, unknown> });
      this.db.logEvent(getMacMonotonicNs(), 'camera_settings_updated', { settings, sent: Boolean(msg) }, dev.id);
      this.broadcastDashboardState();
      return { ok: true, settings, sent: Boolean(msg), messageId: msg?.messageId ?? null };
    });

    this.app.post<{
      Body: {
        name?: string;
        plannedMinutes?: PlannedDurationMinutes;
        bitrateMbps?: VideoBitrateMbps;
        motionTriggered?: boolean;
        deviceIds: string[];
      };
    }>('/api/sessions/prepare', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const savedMotion = this.db.getSetting('motionTriggered') === 'true';
      const { deviceIds, name = 'Untitled Session', plannedMinutes = 45, bitrateMbps = 12, motionTriggered = savedMotion } = req.body ?? {};
      this.db.setSetting('motionTriggered', String(Boolean(motionTriggered)));
      this.db.setSetting('plannedMinutes', String(plannedMinutes));
      this.db.setSetting('bitrateMbps', String(bitrateMbps));
      if (!Array.isArray(deviceIds) || deviceIds.length === 0) {
        return reply.code(400).send({ ok: false, error: 'Select at least one phone' });
      }
      if (typeof plannedMinutes !== 'number' || !Number.isFinite(plannedMinutes) || plannedMinutes < 1 || plannedMinutes > 60) {
        return reply.code(400).send({ ok: false, error: 'plannedMinutes must be between 1 and 60' });
      }
      const selected = deviceIds.map((id) => this.db.getDevice(id)).filter((d): d is NonNullable<typeof d> => d !== null);
      if (selected.length !== deviceIds.length) {
        return reply.code(404).send({ ok: false, error: 'One or more selected devices not found' });
      }

      // Check blockers (PLAN.md Section 2.2, 2.3, 4.3, 4.5)
      const blockers: string[] = [];
      for (const dev of selected) {
        if (dev.connectionState !== 'ONLINE') blockers.push(`${dev.name} is offline`);
        if (dev.thermalState === 'serious' || dev.thermalState === 'critical') {
          blockers.push(`${dev.name} is too hot (${dev.thermalState}) — wait for cool-down`);
        }
        if (!dev.isSimulated && dev.installDaysLeft !== null && dev.installDaysLeft <= 1) {
          blockers.push(`${dev.name} app install expires within 24 hours — reinstall before recording`);
        }
      }
      const isSimulated = selected.every((d) => d.isSimulated);
      if (!isSimulated) {
        const requiredBytes = estimateRequiredMacBytes(selected.length, plannedMinutes, bitrateMbps);
        const freeBytes = getFreeDiskBytes(this.config.recordingsDir);
        if (freeBytes < requiredBytes) {
          const reqGB = (requiredBytes / (1024 ** 3)).toFixed(1);
          const freeGB = (freeBytes / (1024 ** 3)).toFixed(1);
          blockers.push(`Mac free disk (${freeGB} GB) is below required ${reqGB} GB for ${plannedMinutes}m at ${bitrateMbps} Mbps`);
        }
      }
      if (blockers.length > 0) {
        return reply.code(409).send({ ok: false, blockers });
      }

      // Close any leftover non-recording ACTIVE sessions so they cannot hijack activeSession later
      const nowIso = new Date().toISOString();
      for (const existing of this.db.listSessions()) {
        if (existing.status !== 'ACTIVE') continue;
        const existingTakes = this.db.listTakesForSession(existing.id);
        const stillLive = existingTakes.some((t) => t.state === 'ARMED' || t.state === 'RECORDING');
        if (!stillLive) {
          this.db.updateSessionTiming(existing.id, {
            status: 'ABORTED',
            endedAt: existing.endedAt ?? nowIso,
          });
          this.db.logEvent(getMacMonotonicNs(), 'session_superseded', { replacedBy: name }, undefined, existing.id);
        }
      }

      const safeName = name.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || 'Session';
      const dateStr = new Date().toISOString().slice(0, 10);
      const shortId = crypto.randomBytes(2).toString('hex');
      const sessionId = `${dateStr}_${safeName}_${shortId}`;

      const session = this.db.createSession({
        id: sessionId,
        name,
        plannedMinutes,
        bitrateMbps,
        isSimulated,
        motionTriggered: Boolean(motionTriggered),
        selectedDeviceIds: selected.map((d) => d.id),
        macBootId: this.config.macBootId,
      });

      for (const dev of selected) {
        const savedCam = this.getDeviceCameraSettings(dev.id);
        if (savedCam) {
          this.sendCommand(dev.id, 'SET_CAMERA', { payload: savedCam as unknown as Record<string, unknown> });
        }
        this.db.upsertTake({
          takeId: session.id,
          sessionId: session.id,
          deviceId: dev.id,
          state: 'PREPARING',
        });
        this.sendCommand(dev.id, 'PREPARE', {
          takeId: session.id,
          payload: { plannedMinutes, bitrateMbps },
        });
        this.sendClockPing(dev.id, session.id);
      }

      this.db.logEvent(getMacMonotonicNs(), 'session_prepare', { sessionId, plannedMinutes, bitrateMbps, isSimulated }, undefined, session.id);
      this.broadcastDashboardState();
      return { ok: true, session };
    });

    this.app.post<{ Params: { id: string } }>('/api/sessions/:id/start', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const session = this.db.getSession(req.params.id);
      if (!session) return reply.code(404).send({ ok: false, error: 'Session not found' });
      const takes = this.db.listTakesForSession(session.id);
      const notReady = takes.filter((t) => t.state !== 'READY' && t.state !== 'ARMED');
      if (notReady.length > 0) {
        return reply.code(409).send({
          ok: false,
          error: 'All selected phones must be READY before starting',
          notReady: notReady.map((t) => ({ deviceId: t.deviceId, state: t.state, reason: t.reason })),
        });
      }

      const macStartNs = getMacMonotonicNs() + 3_000_000_000n;
      this.db.updateSessionTiming(session.id, { scheduledStartNs: macStartNs.toString() });

      for (const devId of session.selectedDeviceIds) {
        this.previewFrames.delete(devId);
        this.sendCommand(devId, 'PREVIEW_STOP');
        if (session.motionTriggered) {
          this.db.upsertTake({
            takeId: session.id,
            sessionId: session.id,
            deviceId: devId,
            state: 'WATCHING',
          });
          this.sendCommand(devId, 'ARM', { takeId: session.id });
          this.sendCommand(devId, 'WATCH', {
            takeId: session.id,
            payload: {
              plannedMinutes: session.plannedMinutes,
              bitrateMbps: session.bitrateMbps,
            },
          });
        } else {
          this.sendCommand(devId, 'ARM', { takeId: session.id });
          this.sendCommand(devId, 'START_AT', {
            takeId: session.id,
            payload: {
              macStartTimeNs: macStartNs.toString(),
              validForSec: 30,
              plannedMinutes: session.plannedMinutes,
              bitrateMbps: session.bitrateMbps,
            },
          });
        }
      }
      this.db.logEvent(
        getMacMonotonicNs(),
        session.motionTriggered ? 'session_watching_started' : 'session_start_scheduled',
        { scheduledStartNs: macStartNs.toString(), motionTriggered: session.motionTriggered },
        undefined,
        session.id,
      );
      this.activityLog.logEvent(
        session.motionTriggered ? 'session_watching_started' : 'session_start_scheduled',
        { motionTriggered: session.motionTriggered },
        { sessionId: session.id },
      );
      const selectedAudioDevice = this.db.getSetting('audioInputDeviceId');
      if (selectedAudioDevice) {
        const audioPaths = this.audioRecorder.startScheduled(
          session.id,
          selectedAudioDevice,
          this.config.recordingsDir,
          macStartNs,
        );
        this.db.logEvent(
          getMacMonotonicNs(),
          'mac_audio_scheduled',
          { deviceId: selectedAudioDevice, outputPath: audioPaths.outputPath },
          undefined,
          session.id,
        );
      }
      this.broadcastDashboardState();
      return { ok: true, sessionId: session.id, scheduledStartNs: macStartNs.toString(), isSimulated: session.isSimulated, motionTriggered: session.motionTriggered };
    });

    this.app.post<{ Params: { id: string }; Body: { room?: string; deviceId?: string } }>('/api/sessions/:id/start-room', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const session = this.db.getSession(req.params.id);
      if (!session) return reply.code(404).send({ ok: false, error: 'Session not found' });
      let targetRoom = req.body?.room?.trim();
      if (!targetRoom && req.body?.deviceId) {
        const dev = this.db.getDevice(req.body.deviceId);
        targetRoom = dev?.room;
      }
      if (!targetRoom) return reply.code(400).send({ ok: false, error: 'room or deviceId is required' });
      const startedIds = this.triggerRoomStart(session.id, targetRoom, 'manual_override');
      return { ok: true, room: targetRoom, startedDeviceIds: startedIds };
    });

    this.app.post<{ Params: { id: string }; Body: { reason?: string } }>('/api/sessions/:id/stop', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const session = this.db.getSession(req.params.id);
      if (!session) return reply.code(404).send({ ok: false, error: 'Session not found' });
      const reason = req.body?.reason ?? 'operator_stop';

      // End slate first (PLAN.md Section 4.4)
      const slatePayload: SlatePayload = {
        slateId: `slate-end-${crypto.randomBytes(2).toString('hex')}`,
        slateKind: 'end',
        macPlayTimeNs: getMacMonotonicNs().toString(),
        spacingCode: [1, 2, 1],
      };
      for (const devId of session.selectedDeviceIds) {
        this.sendCommand(devId, 'SLATE', { takeId: session.id, payload: slatePayload as unknown as Record<string, unknown> });
      }

      const macStopNs = getMacMonotonicNs() + 2_000_000_000n;
      const hasMacAudio = Boolean(this.audioRecorder.getStatus().recording);
      const takesNow = this.db.listTakesForSession(session.id);
      const expectedVideoDeviceIds = new Set(
        session.selectedDeviceIds.filter((devId) => {
          const t = takesNow.find((x) => x.deviceId === devId);
          return t && t.state !== 'WATCHING' && t.state !== 'IDLE' && t.state !== 'NOT_READY' && t.state !== 'ABORTED' && t.state !== 'FAILED';
        }),
      );

      // Mark session PROCESSING until Mac audio cleanup AND all .mov uploads finish
      this.db.updateSessionTiming(session.id, {
        scheduledStopNs: macStopNs.toString(),
        status: 'PROCESSING',
        endedAt: new Date().toISOString(),
      });
      for (const devId of session.selectedDeviceIds) {
        this.sendCommand(devId, 'STOP_AT', {
          takeId: session.id,
          payload: { macStopTimeNs: macStopNs.toString(), reason },
        });
      }

      const existingProc = this.processingSessions.get(session.id);
      if (existingProc) clearTimeout(existingProc.timer);

      const fallbackTimer = setTimeout(() => {
        this.finalizeProcessingSession(session.id, 'timeout_fallback');
      }, 45_000);

      this.processingSessions.set(session.id, {
        audioDone: !hasMacAudio,
        expectedVideoDeviceIds,
        uploadedVideoDeviceIds: new Set<string>(),
        timer: fallbackTimer,
      });

      if (hasMacAudio) {
        this.audioRecorder.stopScheduled(macStopNs, (res) => {
          this.db.logEvent(
            getMacMonotonicNs(),
            'mac_audio_processed',
            { ok: res.ok, error: res.error ?? null, outputPath: res.outputPath },
            undefined,
            session.id,
          );
          this.activityLog.logEvent(
            'mac_audio_processed',
            { ok: res.ok, error: res.error ?? null },
            { sessionId: session.id },
          );
          const proc = this.processingSessions.get(session.id);
          if (proc) {
            proc.audioDone = true;
            this.checkProcessingComplete(session.id);
          }
        });
      } else {
        this.checkProcessingComplete(session.id);
      }

      this.db.logEvent(getMacMonotonicNs(), 'session_stop_scheduled', { scheduledStopNs: macStopNs.toString(), reason, expectedVideos: expectedVideoDeviceIds.size }, undefined, session.id);
      this.activityLog.logEvent('session_stop_scheduled', { reason }, { sessionId: session.id });
      this.broadcastDashboardState();
      return { ok: true, sessionId: session.id, scheduledStopNs: macStopNs.toString(), status: 'PROCESSING' };
    });

    this.app.post<{ Params: { id: string } }>('/api/sessions/:id/finish-processing', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const session = this.db.getSession(req.params.id);
      if (!session) return reply.code(404).send({ ok: false, error: 'Session not found' });
      this.finalizeProcessingSession(session.id, 'manual_skip');
      return { ok: true, sessionId: session.id, status: 'COMPLETED' };
    });

    this.app.post<{ Params: { id: string } }>('/api/sessions/:id/abort', async (req, reply) => {
      if (!guardLocal(req, reply)) return;
      const session = this.db.getSession(req.params.id);
      if (!session) return reply.code(404).send({ ok: false, error: 'Session not found' });
      this.db.updateSessionTiming(session.id, {
        status: 'ABORTED',
        endedAt: new Date().toISOString(),
      });
      for (const devId of session.selectedDeviceIds) {
        this.sendCommand(devId, 'ABORT', { takeId: session.id, payload: { reason: 'operator_abort' } });
      }
      this.audioRecorder.stopNow();
      this.db.logEvent(getMacMonotonicNs(), 'session_aborted', {}, undefined, session.id);
      this.broadcastDashboardState();
      return { ok: true, sessionId: session.id };
    });

    // Serve built dashboard static files if present
    if (fs.existsSync(this.config.dashboardDistDir)) {
      this.app.register(fastifyStatic, {
        root: this.config.dashboardDistDir,
        prefix: '/',
      });
    }

    // Raw binary body parser for chunked uploads (16 MB + headroom)
    this.app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 32 * 1024 * 1024 }, (_req, body, done) => {
      done(null, body);
    });

    // In-memory JPEG preview frames from phones
    this.app.addContentTypeParser('image/jpeg', { parseAs: 'buffer', bodyLimit: 2 * 1024 * 1024 }, (_req, body, done) => {
      done(null, body);
    });

    const authDevice = (
      headers: Record<string, string | string[] | undefined>,
      reply: { code: (n: number) => { send: (o: unknown) => unknown } },
    ) => {
      const deviceId = typeof headers['x-device-id'] === 'string' ? headers['x-device-id'] : '';
      const secret = typeof headers['x-device-secret'] === 'string' ? headers['x-device-secret'] : '';
      const dev = this.db.getDevice(deviceId);
      if (!dev || dev.secret !== secret) {
        reply.code(401).send({ ok: false, error: 'Unauthorized device' });
        return null;
      }
      return dev;
    };

    const getActiveRecordingSessionId = (): string | null => {
      for (const s of this.db.listSessions()) {
        if (s.status !== 'ACTIVE') continue;
        const busy = this.db.listTakesForSession(s.id).some((t) => t.state === 'ARMED' || t.state === 'RECORDING');
        if (busy) return s.id;
      }
      return null;
    };

    this.app.post<{ Body: Buffer }>('/api/device/preview', async (req, reply) => {
      const dev = authDevice(req.headers, reply);
      if (!dev) return;
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return reply.code(400).send({ ok: false, error: 'Empty JPEG body' });
      }
      this.previewFrames.set(dev.id, { data: req.body, updatedAt: Date.now() });
      return { ok: true, sizeBytes: req.body.length };
    });

    this.app.post<{
      Body: { sessionId: string; filename: string; totalSizeBytes: number; rollingSegment?: boolean };
    }>('/api/upload/init', async (req, reply) => {
      const dev = authDevice(req.headers, reply);
      if (!dev) return;
      const { sessionId, filename, totalSizeBytes, rollingSegment } = req.body ?? {};
      const activeRecSessionId = getActiveRecordingSessionId();
      const allowDuringRecording =
        Boolean(rollingSegment) &&
        typeof filename === 'string' &&
        isSegmentFilename(filename) &&
        sessionId === activeRecSessionId;
      if (activeRecSessionId && !allowDuringRecording) {
        const msg =
          sessionId !== activeRecSessionId
            ? 'Older take upload paused until current recording ends'
            : 'Uploads paused while a take is armed or recording';
        return reply.code(409).send({ ok: false, error: msg });
      }
      if (!sessionId || !filename || typeof totalSizeBytes !== 'number') {
        return reply.code(400).send({ ok: false, error: 'sessionId, filename, and totalSizeBytes are required' });
      }
      if (!this.db.getSession(sessionId)) {
        return reply.code(404).send({ ok: false, error: 'Session not found' });
      }
      const freeBytes = getFreeDiskBytes(this.config.recordingsDir);
      if (freeBytes < this.config.uploadMinFreeBytes || freeBytes < totalSizeBytes) {
        return reply.code(507).send({
          ok: false,
          error: 'Mac disk space is too low for upload — free space and resume (phone copy is safe)',
          freeBytes,
          requiredBytes: Math.max(this.config.uploadMinFreeBytes, totalSizeBytes),
        });
      }
      try {
        const { partialPath, finalPath } = resolveUploadPaths(this.config.recordingsDir, sessionId, dev.name, filename);
        if (fs.existsSync(finalPath)) {
          return { ok: true, alreadyComplete: true, nextOffsetBytes: fs.statSync(finalPath).size, chunkSizeBytes: DEFAULT_CHUNK_SIZE_BYTES };
        }
        const nextOffsetBytes = getNextOffsetBytes(partialPath);
        return { ok: true, alreadyComplete: false, nextOffsetBytes, chunkSizeBytes: DEFAULT_CHUNK_SIZE_BYTES };
      } catch (err) {
        return reply.code(400).send({ ok: false, error: (err as Error).message });
      }
    });

    this.app.put<{
      Querystring: { sessionId: string; filename: string; offset: string; rollingSegment?: string };
      Body: Buffer;
    }>('/api/upload/chunk', async (req, reply) => {
      const dev = authDevice(req.headers, reply);
      if (!dev) return;
      const { sessionId, filename, offset: offsetStr, rollingSegment } = req.query ?? {};
      const activeRecSessionId = getActiveRecordingSessionId();
      const allowDuringRecording =
        rollingSegment === '1' &&
        typeof filename === 'string' &&
        isSegmentFilename(filename) &&
        sessionId === activeRecSessionId;
      if (activeRecSessionId && !allowDuringRecording) {
        const msg =
          sessionId !== activeRecSessionId
            ? 'Older take upload paused until current recording ends'
            : 'Uploads paused while a take is armed or recording';
        return reply.code(409).send({ ok: false, error: msg });
      }
      const freeBytes = getFreeDiskBytes(this.config.recordingsDir);
      if (freeBytes < this.config.uploadMinFreeBytes) {
        return reply.code(507).send({
          ok: false,
          error: 'Mac disk space is too low — upload paused, nothing lost',
          freeBytes,
        });
      }
      const offset = Number.parseInt(offsetStr ?? '', 10);
      if (!sessionId || !filename || Number.isNaN(offset) || offset < 0) {
        return reply.code(400).send({ ok: false, error: 'sessionId, filename, and non-negative offset query params required' });
      }
      const expectedSha = typeof req.headers['x-chunk-sha256'] === 'string' ? req.headers['x-chunk-sha256'] : '';
      try {
        const { partialPath } = resolveUploadPaths(this.config.recordingsDir, sessionId, dev.name, filename);
        const res = appendVerifiedChunk(partialPath, offset, req.body, expectedSha);
        if (!res.ok) {
          return reply.code(res.code).send(res);
        }
        return res;
      } catch (err) {
        return reply.code(400).send({ ok: false, error: (err as Error).message });
      }
    });

    this.app.post<{
      Body: { sessionId: string; filename: string; sha256: string; totalSizeBytes?: number; isFinal?: boolean };
    }>('/api/upload/complete', async (req, reply) => {
      const dev = authDevice(req.headers, reply);
      if (!dev) return;
      const { sessionId, filename, sha256, totalSizeBytes, isFinal } = req.body ?? {};
      if (!sessionId || !filename || !sha256) {
        return reply.code(400).send({ ok: false, error: 'sessionId, filename, and sha256 are required' });
      }
      const isFinalSegment = isFinal !== false;
      try {
        const { dir, partialPath, finalPath } = resolveUploadPaths(this.config.recordingsDir, sessionId, dev.name, filename);
        const res = await finalizeVerifiedUpload(partialPath, finalPath, sha256, totalSizeBytes);
        if (!res.ok) {
          this.db.logEvent(getMacMonotonicNs(), 'upload_verify_failed', { sessionId, filename, error: res.error }, dev.id, sessionId);
          this.activityLog.logEvent('upload_verify_failed', { sessionId, filename, error: res.error }, { deviceName: dev.name, sessionId });
          return reply.code(422).send(res);
        }
        this.db.logEvent(
          getMacMonotonicNs(),
          'upload_verified',
          { sessionId, filename, sha256: res.sha256, sizeBytes: res.sizeBytes, isFinal: isFinalSegment },
          dev.id,
          sessionId,
        );
        this.activityLog.logEvent(
          'upload_verified',
          { sessionId, filename, sha256: res.sha256, sizeBytes: res.sizeBytes, isFinal: isFinalSegment },
          { deviceName: dev.name, sessionId },
        );
        linkIntoPhoneFolder(this.config.recordingsDir, sessionId, dev.name, filename, finalPath);

        let stitchedInfo: { stitched: boolean; segmentCount: number; durationSec?: number; filename?: string } | undefined;
        const isMov = filename.toLowerCase().endsWith('.mov');
        const isTimingFinalize = filename.toLowerCase() === 'timing.jsonl';
        const needsTimingStitch =
          isTimingFinalize &&
          !fs.existsSync(path.join(dir, 'full.mov')) &&
          fs.readdirSync(dir).filter((f) => isSegmentFilename(f)).length >= 2;
        if ((isMov && isFinalSegment) || needsTimingStitch) {
          const stitchRes = await stitchSegmentsLossless(dir, 'full.mov');
          if (stitchRes.ok && stitchRes.stitched) {
            linkIntoPhoneFolder(this.config.recordingsDir, sessionId, dev.name, 'full.mov', stitchRes.outputPath);
            if (stitchRes.removedSegments && stitchRes.removedSegments.length > 0) {
              const folderName = dev.name.replace(/[/\\:*?"<>|]/g, '-').replace(/\.\./g, '-').trim() || 'Unknown Phone';
              const phoneSessionDir = path.join(this.config.recordingsDir, 'Phones Capture Data', folderName, sessionId);
              for (const seg of stitchRes.removedSegments) {
                try {
                  const linkPath = path.join(phoneSessionDir, seg);
                  if (fs.existsSync(linkPath)) {
                    fs.chmodSync(linkPath, 0o644);
                    fs.unlinkSync(linkPath);
                  }
                } catch {
                  // ignore
                }
              }
            }
            this.db.logEvent(
              getMacMonotonicNs(),
              'segments_stitched',
              {
                sessionId,
                segmentCount: stitchRes.segmentCount,
                sizeBytes: stitchRes.sizeBytes,
                durationSec: stitchRes.durationSec,
                removedSegments: stitchRes.removedSegments?.length ?? 0,
              },
              dev.id,
              sessionId,
            );
            this.activityLog.logEvent(
              'segments_stitched',
              {
                sessionId,
                segmentCount: stitchRes.segmentCount,
                sizeBytes: stitchRes.sizeBytes,
                durationSec: stitchRes.durationSec,
                removedSegments: stitchRes.removedSegments?.length ?? 0,
              },
              { deviceName: dev.name, sessionId },
            );
            stitchedInfo = {
              stitched: true,
              segmentCount: stitchRes.segmentCount,
              durationSec: stitchRes.durationSec,
              filename: 'full.mov',
            };
          } else if (!stitchRes.ok) {
            this.db.logEvent(getMacMonotonicNs(), 'segments_stitch_failed', { sessionId, error: stitchRes.error }, dev.id, sessionId);
            this.activityLog.logEvent('segments_stitch_failed', { sessionId, error: stitchRes.error }, { deviceName: dev.name, sessionId });
          }

          const proc = this.processingSessions.get(sessionId);
          if (proc) {
            proc.uploadedVideoDeviceIds.add(dev.id);
            this.checkProcessingComplete(sessionId);
          }
        }
        this.broadcastDashboardState();
        return { ok: true, sha256: res.sha256, sizeBytes: res.sizeBytes, readOnly: true, stitched: stitchedInfo };
      } catch (err) {
        return reply.code(400).send({ ok: false, error: (err as Error).message });
      }
    });
  }

  async start(): Promise<{ address: string; port: number }> {
    const addr = await this.app.listen({ port: this.config.port, host: '0.0.0.0' });
    const info = this.app.server.address();
    if (info && typeof info === 'object') {
      this.port = info.port;
      this.address = `http://127.0.0.1:${this.port}`;
    } else {
      this.address = addr;
    }

    // Start the native AB Shutter 3 HID listener now that our port is known
    this.remoteTrigger.setCoordinatorUrl(this.address);
    this.activityLog.ok(
      `Coordinator running — Dashboard: ${this.address} | Device API: http://${this.config.lanHost}:${this.port} | Recordings: ${this.config.recordingsDir}`,
    );

    this.wss = new WebSocketServer({ noServer: true });
    this.app.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      if (url.pathname === '/ws/device') {
        const headerId = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'] : '';
        const headerSecret = typeof req.headers['x-device-secret'] === 'string' ? req.headers['x-device-secret'] : '';
        const deviceId = url.searchParams.get('deviceId') || headerId;
        const secret = url.searchParams.get('secret') || headerSecret;
        const dev = this.db.getDevice(deviceId);
        if (!dev || dev.secret !== secret) {
          console.log(`[WS REJECT] deviceId='${deviceId}' found=${Boolean(dev)} headerId='${headerId}' hasSecret=${Boolean(secret)}`);
          this.activityLog.warn(`Rejected phone connection (deviceId='${deviceId || 'unknown'}' — wrong secret or not paired)`);
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        console.log(`[WS CONNECT] ${dev.name} (${dev.id})`);
        this.activityLog.ok(`Phone connected: ${dev.name}`);
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          this.handleDeviceConnection(dev.id, ws);
        });
      } else if (url.pathname === '/ws/dashboard') {
        if (!this.isLocalRequest(req.headers.host, req.headers.origin)) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          this.dashboardSockets.add(ws);
          ws.send(JSON.stringify({ type: 'STATE', data: this.getStateSummary() }));
          ws.on('close', () => this.dashboardSockets.delete(ws));
        });
      } else {
        socket.destroy();
      }
    });

    // Periodically broadcast dashboard state so staleness alerts fire on time
    this.stalenessTimer = setInterval(() => {
      this.broadcastDashboardState();
    }, 2000);

    return { address: this.address, port: this.port };
  }

  async stop(): Promise<void> {
    this.remoteTrigger.stop();
    this.audioRecorder.stopNow();
    for (const p of this.processingSessions.values()) {
      clearTimeout(p.timer);
    }
    this.processingSessions.clear();
    if (this.stalenessTimer) {
      clearInterval(this.stalenessTimer);
      this.stalenessTimer = null;
    }
    for (const pending of this.pendingAcks.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingAcks.clear();
    for (const ws of this.sockets.values()) {
      ws.close();
    }
    this.sockets.clear();
    for (const ws of this.dashboardSockets) {
      ws.close();
    }
    this.dashboardSockets.clear();
    this.wss?.close();
    await this.app.close();
    this.db.close();
  }

  private handleDeviceConnection(deviceId: string, ws: WebSocket): void {
    const prev = this.sockets.get(deviceId);
    if (prev && prev.readyState === WebSocket.OPEN) {
      prev.close(4000, 'replaced_by_new_connection');
    }
    this.sockets.set(deviceId, ws);
    this.sessionDeviceIds.add(deviceId);
    this.db.setDeviceConnectionState(deviceId, 'ONLINE', getMacMonotonicNs());
    this.db.logEvent(getMacMonotonicNs(), 'device_connected', {}, deviceId);
    this.broadcastDashboardState();

    ws.on('message', (raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const res = validateMessage(parsed);
      if (!res.valid || !res.message) {
        ws.send(
          JSON.stringify(
            makeMessage('ACK', deviceId, {
              payload: { ok: false, error: res.errors.join('; ') },
            }),
          ),
        );
        if (!res.compatible) {
          this.db.logEvent(getMacMonotonicNs(), 'protocol_version_refused', { errors: res.errors }, deviceId);
          ws.close(4001, 'incompatible_protocol_version');
        }
        return;
      }
      this.handleDeviceMessage(deviceId, res.message, ws);
    });

    ws.on('close', () => {
      if (this.sockets.get(deviceId) === ws) {
        this.sockets.delete(deviceId);
        this.previewFrames.delete(deviceId);
        this.db.setDeviceConnectionState(deviceId, 'PAIRED_OFFLINE');
        this.db.logEvent(getMacMonotonicNs(), 'device_disconnected', {}, deviceId);
        this.broadcastDashboardState();
      }
    });
  }

  private handleDeviceMessage(deviceId: string, msg: ProtocolMessage, ws: WebSocket): void {
    const nowNs = getMacMonotonicNs();
    this.db.setDeviceConnectionState(deviceId, 'ONLINE', nowNs);

    switch (msg.type) {
      case 'ACK': {
        if (msg.inReplyTo) {
          const pending = this.pendingAcks.get(msg.inReplyTo);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingAcks.delete(msg.inReplyTo);
          }
        }
        break;
      }
      case 'HELLO': {
        const p = msg.payload ?? {};
        this.db.updateDeviceVitals(deviceId, {
          bootId: typeof p.bootId === 'string' ? p.bootId : undefined,
          monotonicNs: nowNs,
        });
        if (typeof p.lastTrace === 'string' && p.lastTrace.length > 0) {
          this.db.logEvent(nowNs, 'device_last_trace', { lastTrace: p.lastTrace.slice(-1500) }, deviceId);
        }
        ws.send(JSON.stringify(makeMessage('ACK', deviceId, { inReplyTo: msg.messageId, payload: { ok: true, macBootId: this.config.macBootId } })));
        const savedCam = this.getDeviceCameraSettings(deviceId);
        if (savedCam) {
          this.sendCommand(deviceId, 'SET_CAMERA', { payload: savedCam as unknown as Record<string, unknown> });
        }
        break;
      }
      case 'CAPABILITIES': {
        if (msg.payload) {
          this.db.updateDeviceCapabilities(deviceId, msg.payload as unknown as DeviceCapabilities);
        }
        ws.send(JSON.stringify(makeMessage('ACK', deviceId, { inReplyTo: msg.messageId, payload: { ok: true } })));
        break;
      }
      case 'STATE_SNAPSHOT': {
        const snap = msg.payload as unknown as StateSnapshotPayload | undefined;
        if (snap) {
          this.db.updateDeviceVitals(deviceId, {
            thermalState: snap.thermalState,
            batteryLevel: snap.batteryLevel,
            isCharging: snap.isCharging,
            freeDiskBytes: snap.freeDiskBytes,
            installDaysLeft: snap.installDaysLeft,
            bootId: snap.bootId,
            monotonicNs: nowNs,
          });
          // Phone owns take state (PLAN.md Section 4.1)
          for (const t of snap.takes ?? []) {
            const session = this.db.getSession(t.takeId);
            if (!session) continue;
            this.db.upsertTake({
              takeId: t.takeId,
              sessionId: session.id,
              deviceId,
              state: t.state,
              reason: t.reason ?? null,
            });
            for (const seg of t.segments ?? []) {
              this.db.recordSegment({
                segmentId: seg.segmentId,
                takeId: t.takeId,
                deviceId,
                status: seg.status,
                fileSizeBytes: seg.fileSizeBytes,
                videoFramesWritten: seg.videoFramesWritten,
                audioSamplesWritten: seg.audioSamplesWritten,
              });
            }
          }
        }
        ws.send(JSON.stringify(makeMessage('ACK', deviceId, { inReplyTo: msg.messageId, payload: { ok: true } })));
        this.broadcastDashboardState();
        break;
      }
      case 'HEARTBEAT':
        break;
      case 'CLOCK_PONG': {
        const pending = msg.inReplyTo ? this.pendingPings.get(msg.inReplyTo) : undefined;
        if (pending && msg.payload) {
          this.pendingPings.delete(msg.inReplyTo!);
          const phoneHostNsStr = String(msg.payload.phoneHostNs ?? msg.payload.phoneTxNs ?? msg.payload.phoneRxNs ?? '0');
          const bootId = String(msg.payload.bootId ?? '');
          const rttMs = Number(nowNs - pending.macSendNs) / 1e6;
          const midpointNs = pending.macSendNs + (nowNs - pending.macSendNs) / 2n;
          const offsetMs = Number(BigInt(phoneHostNsStr) - midpointNs) / 1e6;
          this.db.recordClockSample({
            deviceId,
            takeId: pending.takeId,
            macSendNs: pending.macSendNs.toString(),
            phoneHostNs: phoneHostNsStr,
            macRecvNs: nowNs.toString(),
            rttMs,
            offsetMs,
            bootId,
          });
        }
        break;
      }
      case 'MOTION_DETECTED': {
        const takeId = msg.takeId;
        const dev = this.db.getDevice(deviceId);
        if (takeId && dev && this.db.getSession(takeId)) {
          this.triggerRoomStart(takeId, dev.room, 'motion_detected');
        }
        ws.send(JSON.stringify(makeMessage('ACK', deviceId, { inReplyTo: msg.messageId, payload: { ok: true } })));
        break;
      }
      case 'READY':
      case 'NOT_READY':
      case 'STARTED':
      case 'FINALIZED':
      case 'INTERRUPTED':
      case 'FAILED': {
        const takeId = msg.takeId;
        if (takeId && this.db.getSession(takeId)) {
          const stateMap: Record<string, Parameters<CoordinatorDB['upsertTake']>[0]['state']> = {
            READY: 'READY',
            NOT_READY: 'NOT_READY',
            STARTED: 'RECORDING',
            FINALIZED: 'RECORDED',
            INTERRUPTED: 'INTERRUPTED',
            FAILED: 'FAILED',
          };
          const reason = typeof msg.payload?.reason === 'string' ? msg.payload.reason : null;
          const lateStartMs = typeof msg.payload?.lateStartMs === 'number' ? msg.payload.lateStartMs : undefined;
          this.db.upsertTake({
            takeId,
            sessionId: takeId,
            deviceId,
            state: stateMap[msg.type],
            reason,
            lateStartMs,
          });
          this.db.logEvent(nowNs, `take_${msg.type.toLowerCase()}`, { reason, lateStartMs }, deviceId, takeId);
          if (msg.type === 'NOT_READY' || msg.type === 'FAILED') {
            const devName = this.db.getDevice(deviceId)?.name ?? deviceId;
            const errText = `${devName} is not ready${reason ? `: ${reason}` : ''}`;
            this.activityLog.error(`${errText} [${takeId}]`);
            if (this.pendingAutoStartSessionId === takeId) {
              this.pendingAutoStartSessionId = null;
              this.broadcastDashboardEvent({ type: 'PREPARE_ERROR', message: errText, sessionId: takeId, deviceId });
            }
          } else if (this.pendingAutoStartSessionId === takeId && msg.type === 'READY') {
            const takesNow = this.db.listTakesForSession(takeId);
            if (takesNow.length > 0 && takesNow.every((t) => t.state === 'READY' || t.state === 'ARMED')) {
              this.pendingAutoStartSessionId = null;
              void this.app.inject({
                method: 'POST',
                url: `/api/sessions/${encodeURIComponent(takeId)}/start`,
                headers: { host: `127.0.0.1:${this.port}` },
              });
            }
          }
        }
        ws.send(JSON.stringify(makeMessage('ACK', deviceId, { inReplyTo: msg.messageId, payload: { ok: true } })));
        this.broadcastDashboardState();
        break;
      }
      case 'HEALTH': {
        const h = msg.payload as unknown as DeviceHealthPayload | undefined;
        if (h) {
          this.db.updateDeviceVitals(deviceId, {
            thermalState: h.thermalState,
            batteryLevel: h.batteryLevel,
            isCharging: h.isCharging,
            lowPowerMode: h.lowPowerMode,
            freeDiskBytes: h.freeDiskBytes,
            bootId: h.bootId,
            monotonicNs: nowNs,
          });
          if (h.takeId && this.db.getSession(h.takeId)) {
            this.db.upsertTake({
              takeId: h.takeId,
              sessionId: h.takeId,
              deviceId,
              state: h.takeState,
              videoFramesWritten: h.videoFramesWritten,
              audioSamplesWritten: h.audioSamplesWritten,
              droppedFrames: h.droppedFrames,
              writerNotReadyCount: h.writerNotReadyCount,
              fileSizeBytes: h.fileSizeBytes,
              framesInLast2s: h.framesInLast2s,
              audioInLast2s: h.audioInLast2s,
            });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  sendClockPing(deviceId: string, takeId?: string): void {
    const ws = this.sockets.get(deviceId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const sendNs = getMacMonotonicNs();
    const msg = makeMessage('CLOCK_PING', deviceId, {
      takeId,
      seq: this.seqCounter++,
      payload: { macSendNs: sendNs.toString() },
    });
    this.pendingPings.set(msg.messageId, { deviceId, takeId, macSendNs: sendNs });
    ws.send(JSON.stringify(msg));
  }

  sendCommand(
    deviceId: string,
    type: MessageType,
    opts: { takeId?: string; payload?: Record<string, unknown> } = {},
  ): ProtocolMessage | null {
    const ws = this.sockets.get(deviceId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return null;
    const msg = makeMessage(type, deviceId, {
      takeId: opts.takeId,
      seq: this.seqCounter++,
      payload: opts.payload,
    });
    ws.send(JSON.stringify(msg));

    const timer = setTimeout(() => this.retryPendingAck(msg.messageId), 1500);
    this.pendingAcks.set(msg.messageId, {
      messageId: msg.messageId,
      deviceId,
      message: msg,
      retriesLeft: 5,
      timer,
    });
    return msg;
  }

  private retryPendingAck(messageId: string): void {
    const pending = this.pendingAcks.get(messageId);
    if (!pending) return;
    if (pending.retriesLeft <= 0) {
      this.pendingAcks.delete(messageId);
      this.db.logEvent(getMacMonotonicNs(), 'command_ack_timeout', { type: pending.message.type }, pending.deviceId, pending.message.takeId);
      return;
    }
    const ws = this.sockets.get(pending.deviceId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(pending.message));
    }
    pending.retriesLeft -= 1;
    pending.timer = setTimeout(() => this.retryPendingAck(messageId), 1500);
  }

  private async handleRemoteToggle(source: string): Promise<{ action: string; sessionId?: string }> {
    const now = Date.now();
    if (now - this.lastRemoteToggleMs < 800) {
      return { action: 'debounced' };
    }
    this.lastRemoteToggleMs = now;

    const active = this.db.getActiveSession();
    if (active) {
      const takes = this.db.listTakesForSession(active.id);
      const isLive =
        takes.some((t) => t.state === 'ARMED' || t.state === 'WATCHING' || t.state === 'RECORDING') ||
        Boolean(this.audioRecorder.getStatus().recording);
      if (isLive) {
        this.pendingAutoStartSessionId = null;
        await this.app.inject({
          method: 'POST',
          url: `/api/sessions/${encodeURIComponent(active.id)}/stop`,
          headers: { host: `127.0.0.1:${this.port}` },
          payload: { reason: `remote_stop:${source}` },
        });
        return { action: 'stopping', sessionId: active.id };
      }
      if (this.pendingAutoStartSessionId === active.id) {
        return { action: 'already_preparing', sessionId: active.id };
      }
    }

    if (this.processingSessions.size > 0 || this.db.listSessions().some((s) => s.status === 'PROCESSING')) {
      return { action: 'ignored_processing' };
    }

    const onlineDeviceIds = this.db.listDevices().filter((d) => d.connectionState === 'ONLINE').map((d) => d.id);
    if (onlineDeviceIds.length === 0) {
      const msg = 'No online cameras available to record.';
      this.activityLog.warn(`Remote start (${source}) skipped: ${msg}`);
      this.broadcastDashboardEvent({ type: 'PREPARE_ERROR', message: msg });
      return { action: 'no_online_devices' };
    }

    // Respect cameras included/excluded in the dashboard UI.
    const savedSelectionRaw = this.db.getSetting('selectedDeviceIds');
    let targetDeviceIds = onlineDeviceIds;
    if (savedSelectionRaw !== null && savedSelectionRaw !== '') {
      try {
        const parsed = JSON.parse(savedSelectionRaw);
        if (Array.isArray(parsed)) {
          const allowed = new Set(parsed.filter((id): id is string => typeof id === 'string'));
          targetDeviceIds = onlineDeviceIds.filter((id) => allowed.has(id));
        }
      } catch {
        // fallback to all online devices
      }
    }
    if (targetDeviceIds.length === 0) {
      const msg = 'No included cameras are online — include at least one phone before recording.';
      this.activityLog.warn(`Remote start (${source}) blocked: ${msg}`);
      this.broadcastDashboardEvent({ type: 'PREPARE_ERROR', message: msg });
      return { action: 'no_selected_online_devices' };
    }

    const plannedMinutes = Math.max(1, Math.min(60, Number(this.db.getSetting('plannedMinutes')) || 10));
    const bitrateMbps = Number(this.db.getSetting('bitrateMbps')) === 8 ? 8 : 12;
    const motionTriggered = this.db.getSetting('motionTriggered') === 'true';

    const prepRes = await this.app.inject({
      method: 'POST',
      url: '/api/sessions/prepare',
      headers: { host: `127.0.0.1:${this.port}` },
      payload: {
        deviceIds: targetDeviceIds,
        name: 'Untitled session',
        plannedMinutes,
        bitrateMbps,
        motionTriggered,
      },
    });
    if (prepRes.statusCode !== 200) {
      const errBody = prepRes.json() as { blockers?: string[]; error?: string };
      const msg = (errBody.blockers ?? [errBody.error ?? 'Could not prepare recording']).join(' · ');
      this.activityLog.error(`Remote start (${source}) blocked: ${msg}`);
      this.broadcastDashboardEvent({ type: 'PREPARE_ERROR', message: msg });
      return { action: 'prepare_failed' };
    }
    const parsed = prepRes.json() as { ok?: boolean; session?: { id?: string } };
    const sessionId = parsed.session?.id;
    if (!sessionId) {
      return { action: 'prepare_failed' };
    }
    this.pendingAutoStartSessionId = sessionId;
    return { action: 'preparing', sessionId };
  }

  private checkProcessingComplete(sessionId: string): void {
    const proc = this.processingSessions.get(sessionId);
    if (!proc) return;
    if (proc.audioDone && proc.uploadedVideoDeviceIds.size >= proc.expectedVideoDeviceIds.size) {
      this.finalizeProcessingSession(sessionId, 'audio_and_videos_ready');
    } else {
      this.broadcastDashboardState();
    }
  }

  private finalizeProcessingSession(sessionId: string, note: string): void {
    const proc = this.processingSessions.get(sessionId);
    if (proc) {
      clearTimeout(proc.timer);
      this.processingSessions.delete(sessionId);
    }
    const cur = this.db.getSession(sessionId);
    if (!cur || cur.status !== 'PROCESSING') return;
    this.db.updateSessionTiming(sessionId, { status: 'COMPLETED' });
    this.db.logEvent(
      getMacMonotonicNs(),
      'session_processing_complete',
      {
        note,
        uploadedVideos: proc?.uploadedVideoDeviceIds.size ?? 0,
        expectedVideos: proc?.expectedVideoDeviceIds.size ?? 0,
      },
      undefined,
      sessionId,
    );
    this.broadcastDashboardState();
    // Safety net: stitch any phone folder that received >= 2 valid segments but never got a final trigger
    // (for example, after a phone/FaceTime call dropped the phone before Stop).
    this.stitchRemainingSessionDirs(sessionId).catch(() => {});
  }

  private async stitchRemainingSessionDirs(sessionId: string): Promise<void> {
    const originalsDir = path.join(this.config.recordingsDir, sessionId, 'originals');
    if (!fs.existsSync(originalsDir)) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(originalsDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(originalsDir, entry.name);
      if (fs.existsSync(path.join(dir, 'full.mov'))) continue;
      const segs = fs.readdirSync(dir).filter((f) => isSegmentFilename(f));
      if (segs.length < 2) continue;
      const stitchRes = await stitchSegmentsLossless(dir, 'full.mov');
      if (stitchRes.ok && stitchRes.stitched) {
        const deviceLabel = entry.name;
        linkIntoPhoneFolder(this.config.recordingsDir, sessionId, deviceLabel, 'full.mov', stitchRes.outputPath);
        this.activityLog.logEvent(
          'segments_stitched',
          {
            sessionId,
            segmentCount: stitchRes.segmentCount,
            sizeBytes: stitchRes.sizeBytes,
            durationSec: stitchRes.durationSec,
            removedSegments: stitchRes.removedSegments?.length ?? 0,
          },
          { deviceName: deviceLabel, sessionId },
        );
      } else if (!stitchRes.ok) {
        this.activityLog.logEvent(
          'segments_stitch_failed',
          { sessionId, error: stitchRes.error },
          { deviceName: entry.name, sessionId },
        );
      }
    }
  }

  private triggerRoomStart(sessionId: string, room: string, source: string): string[] {
    const session = this.db.getSession(sessionId);
    if (!session || session.status !== 'ACTIVE') return [];
    const takes = this.db.listTakesForSession(sessionId);
    const macStartNs = getMacMonotonicNs() + 500_000_000n;
    const startedIds: string[] = [];

    for (const t of takes) {
      if (t.state !== 'WATCHING' && t.state !== 'ARMED' && t.state !== 'READY') continue;
      const dev = this.db.getDevice(t.deviceId);
      if (!dev || dev.room.toLowerCase() !== room.toLowerCase()) continue;
      this.sendCommand(dev.id, 'START_AT', {
        takeId: sessionId,
        payload: {
          macStartTimeNs: macStartNs.toString(),
          validForSec: 30,
          plannedMinutes: session.plannedMinutes,
          bitrateMbps: session.bitrateMbps,
        },
      });
      startedIds.push(dev.id);
    }

    if (startedIds.length > 0) {
      this.db.logEvent(
        getMacMonotonicNs(),
        'room_recording_triggered',
        { room, source, startedDeviceIds: startedIds },
        undefined,
        sessionId,
      );
      this.broadcastDashboardState();
    }
    return startedIds;
  }

  private getDeviceCameraSettings(deviceId: string): CameraSettings | null {
    const raw = this.db.getSetting(`camera:${deviceId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as CameraSettings;
    } catch {
      return null;
    }
  }

  getStateSummary() {
    const nowNs = getMacMonotonicNs();
    const devices = this.db
      .listDevices()
      .filter((d) => this.sessionDeviceIds.has(d.id))
      .map((d) => {
      let lastSeenAgoSec: number | null = null;
      if (d.lastSeenMonotonicNs) {
        try {
          lastSeenAgoSec = Math.max(0, Number(nowNs - BigInt(d.lastSeenMonotonicNs)) / 1e9);
        } catch {
          lastSeenAgoSec = null;
        }
      }
      return {
        id: d.id,
        name: d.name,
        room: d.room,
        connectionState: d.connectionState,
        isSimulated: d.isSimulated,
        thermalState: d.thermalState,
        batteryLevel: d.batteryLevel,
        isCharging: d.isCharging,
        lowPowerMode: d.lowPowerMode,
        freeDiskBytes: d.freeDiskBytes,
        installDaysLeft: d.installDaysLeft,
        lastSeenAt: d.lastSeenAt,
        lastSeenAgoSec,
        staleAlert: d.connectionState === 'PAIRED_OFFLINE' && lastSeenAgoSec !== null && lastSeenAgoSec > 15,
        installWarning: !d.isSimulated && d.installDaysLeft !== null && d.installDaysLeft <= 2,
        bestClockRttMs: this.db.getBestClockRttMs(d.id),
        cameraSettings: this.getDeviceCameraSettings(d.id),
      };
    });
    const sessions = this.db.listSessions().map((s) => ({
      ...s,
      takes: this.db.listTakesForSession(s.id),
    }));
    return {
      protocolVersion: PROTOCOL_VERSION,
      macBootId: this.config.macBootId,
      lanHost: this.config.lanHost,
      port: this.port,
      freeDiskBytes: getFreeDiskBytes(this.config.recordingsDir),
      devices,
      activeSession: sessions.find((s) => s.status === 'ACTIVE') ?? null,
      sessions,
      recentEvents: this.db.listRecentEvents(30),
      audioInputDeviceId: this.db.getSetting('audioInputDeviceId') || null,
      audioRecorderStatus: this.audioRecorder.getStatus(),
      remoteTrigger: this.remoteTrigger.getStatus(),
      motionTriggered: this.db.getSetting('motionTriggered') === 'true',
      processingProgress: (() => {
        const entry = this.processingSessions.entries().next().value;
        if (!entry) return null;
        const [sessionId, proc] = entry;
        return {
          sessionId,
          audioDone: proc.audioDone,
          uploadedVideos: proc.uploadedVideoDeviceIds.size,
          expectedVideos: proc.expectedVideoDeviceIds.size,
        };
      })(),
    };
  }

  private async issuePairingToken(): Promise<{ ok: true; pairing: PairingQRData; deepLink: string; qrSvg: string }> {
    const token = String(crypto.randomInt(100000, 1000000));
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    this.db.createPairingToken(token, expiresAt);
    const qrData: PairingQRData = {
      host: this.config.lanHost,
      port: this.port,
      token,
      expiresAt,
      protocolVersion: PROTOCOL_VERSION,
    };
    const deepLink = `multicamstudio://pair?host=${encodeURIComponent(qrData.host)}&port=${qrData.port}&token=${encodeURIComponent(qrData.token)}&v=${encodeURIComponent(PROTOCOL_VERSION)}`;
    const qrSvg = await QRCode.toString(deepLink, { type: 'svg', margin: 1 });
    return { ok: true, pairing: qrData, deepLink, qrSvg };
  }

  private broadcastDashboardEvent(event: Record<string, unknown>): void {
    if (this.dashboardSockets.size === 0) return;
    const payload = JSON.stringify(event);
    for (const ws of this.dashboardSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  private broadcastDashboardState(): void {
    if (this.dashboardSockets.size === 0) return;
    this.broadcastDashboardEvent({ type: 'STATE', data: this.getStateSummary() });
  }
}

export function createCoordinatorServer(config: CoordinatorConfig): CoordinatorServer {
  return new CoordinatorServerImpl(config);
}
