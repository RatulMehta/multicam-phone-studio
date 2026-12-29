import Database from 'better-sqlite3';
import type {
  ConnectionState,
  DeviceCapabilities,
  PlannedDurationMinutes,
  ResultStatus,
  TakeState,
  ThermalState,
  VideoBitrateMbps,
} from '@multicam/protocol';

export interface DeviceRow {
  id: string;
  name: string;
  room: string;
  secret: string;
  connectionState: ConnectionState;
  isSimulated: boolean;
  capabilities: DeviceCapabilities | null;
  thermalState: ThermalState;
  batteryLevel: number;
  isCharging: boolean;
  lowPowerMode: boolean;
  freeDiskBytes: number;
  installDaysLeft: number | null;
  bootId: string;
  lastSeenAt: string | null;
  lastSeenMonotonicNs: string | null;
  createdAt: string;
}

export interface SessionRow {
  id: string;
  name: string;
  plannedMinutes: PlannedDurationMinutes;
  bitrateMbps: VideoBitrateMbps;
  status: 'ACTIVE' | 'PROCESSING' | 'COMPLETED' | 'ABORTED';
  result: ResultStatus;
  isSimulated: boolean;
  motionTriggered: boolean;
  selectedDeviceIds: string[];
  macBootId: string;
  scheduledStartNs: string | null;
  scheduledStopNs: string | null;
  createdAt: string;
  endedAt: string | null;
}

export interface TakeRow {
  takeId: string;
  sessionId: string;
  deviceId: string;
  state: TakeState;
  reason: string | null;
  videoFramesWritten: number;
  audioSamplesWritten: number;
  droppedFrames: number;
  writerNotReadyCount: number;
  fileSizeBytes: number;
  framesInLast2s: number;
  audioInLast2s: number;
  lateStartMs: number | null;
  updatedAt: string;
}

export interface PairingTokenRow {
  token: string;
  expiresAt: string;
  usedAt: string | null;
  deviceId: string | null;
}

export class CoordinatorDB {
  readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        secret TEXT NOT NULL,
        connection_state TEXT NOT NULL DEFAULT 'PAIRED_OFFLINE',
        is_simulated INTEGER NOT NULL DEFAULT 0,
        capabilities_json TEXT,
        thermal_state TEXT NOT NULL DEFAULT 'unknown',
        battery_level REAL NOT NULL DEFAULT -1,
        is_charging INTEGER NOT NULL DEFAULT 0,
        low_power_mode INTEGER NOT NULL DEFAULT 0,
        free_disk_bytes INTEGER NOT NULL DEFAULT 0,
        install_days_left INTEGER,
        boot_id TEXT NOT NULL DEFAULT '',
        last_seen_at TEXT,
        last_seen_monotonic_ns TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pairing_tokens (
        token TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        device_id TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        planned_minutes INTEGER NOT NULL,
        bitrate_mbps INTEGER NOT NULL,
        status TEXT NOT NULL,
        result TEXT NOT NULL DEFAULT 'NOT_RUN',
        is_simulated INTEGER NOT NULL DEFAULT 0,
        selected_device_ids_json TEXT NOT NULL,
        mac_boot_id TEXT NOT NULL,
        scheduled_start_ns TEXT,
        scheduled_stop_ns TEXT,
        created_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE TABLE IF NOT EXISTS takes (
        take_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT,
        video_frames_written INTEGER NOT NULL DEFAULT 0,
        audio_samples_written INTEGER NOT NULL DEFAULT 0,
        dropped_frames INTEGER NOT NULL DEFAULT 0,
        writer_not_ready_count INTEGER NOT NULL DEFAULT 0,
        file_size_bytes INTEGER NOT NULL DEFAULT 0,
        frames_in_last_2s INTEGER NOT NULL DEFAULT 0,
        audio_in_last_2s INTEGER NOT NULL DEFAULT 0,
        late_start_ms REAL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (take_id, device_id),
        FOREIGN KEY (session_id) REFERENCES sessions(id),
        FOREIGN KEY (device_id) REFERENCES devices(id)
      );

      CREATE TABLE IF NOT EXISTS segments (
        segment_id TEXT NOT NULL,
        take_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        status TEXT NOT NULL,
        file_size_bytes INTEGER NOT NULL DEFAULT 0,
        video_frames_written INTEGER NOT NULL DEFAULT 0,
        audio_samples_written INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (segment_id, take_id, device_id)
      );

      CREATE TABLE IF NOT EXISTS clock_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        take_id TEXT,
        mac_send_ns TEXT NOT NULL,
        phone_host_ns TEXT NOT NULL,
        mac_recv_ns TEXT NOT NULL,
        rtt_ms REAL NOT NULL,
        offset_ms REAL NOT NULL,
        boot_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        mac_monotonic_ns TEXT NOT NULL,
        device_id TEXT,
        take_id TEXT,
        event TEXT NOT NULL,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    // Safe additive migrations for existing databases
    this.ensureColumn('devices', 'room', "TEXT NOT NULL DEFAULT 'Room 1'");
    this.ensureColumn('sessions', 'motion_triggered', 'INTEGER NOT NULL DEFAULT 0');
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  close(): void {
    this.db.close();
  }

  createPairingToken(token: string, expiresAt: string): void {
    this.db
      .prepare('INSERT INTO pairing_tokens (token, expires_at) VALUES (?, ?)')
      .run(token, expiresAt);
  }

  consumePairingToken(token: string, deviceId: string): { ok: boolean; reason?: string } {
    const row = this.db
      .prepare('SELECT token, expires_at, used_at FROM pairing_tokens WHERE token = ?')
      .get(token) as { token: string; expires_at: string; used_at: string | null } | undefined;
    if (!row) return { ok: false, reason: 'Invalid pairing token' };
    if (row.used_at) return { ok: false, reason: 'Pairing token already used' };
    if (new Date(row.expires_at).getTime() < Date.now()) {
      return { ok: false, reason: 'Pairing token expired' };
    }
    this.db
      .prepare('UPDATE pairing_tokens SET used_at = ?, device_id = ? WHERE token = ?')
      .run(new Date().toISOString(), deviceId, token);
    return { ok: true };
  }

  upsertDevice(input: {
    id: string;
    name: string;
    secret: string;
    isSimulated: boolean;
    connectionState?: ConnectionState;
  }): DeviceRow {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO devices (id, name, secret, connection_state, is_simulated, created_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          is_simulated = excluded.is_simulated,
          connection_state = excluded.connection_state,
          last_seen_at = excluded.last_seen_at
      `)
      .run(
        input.id,
        input.name,
        input.secret,
        input.connectionState ?? 'ONLINE',
        input.isSimulated ? 1 : 0,
        now,
        now,
      );
    return this.getDevice(input.id)!;
  }

  getDevice(id: string): DeviceRow | null {
    const r = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapDevice(r) : null;
  }

  listDevices(): DeviceRow[] {
    const rows = this.db.prepare('SELECT * FROM devices ORDER BY created_at ASC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapDevice(r));
  }

  renameDevice(id: string, name: string): void {
    this.db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(name, id);
  }

  setDeviceRoom(id: string, room: string): void {
    this.db.prepare('UPDATE devices SET room = ? WHERE id = ?').run(room.trim() || 'Room 1', id);
  }

  setDeviceConnectionState(id: string, state: ConnectionState, monotonicNs?: bigint): void {
    const now = new Date().toISOString();
    if (monotonicNs !== undefined) {
      this.db
        .prepare('UPDATE devices SET connection_state = ?, last_seen_at = ?, last_seen_monotonic_ns = ? WHERE id = ?')
        .run(state, now, monotonicNs.toString(), id);
    } else {
      this.db
        .prepare('UPDATE devices SET connection_state = ? WHERE id = ?')
        .run(state, id);
    }
  }

  setAllDevicesOffline(): void {
    this.db.prepare("UPDATE devices SET connection_state = 'PAIRED_OFFLINE' WHERE connection_state = 'ONLINE'").run();
  }

  updateDeviceCapabilities(id: string, caps: DeviceCapabilities): void {
    this.db
      .prepare('UPDATE devices SET capabilities_json = ?, install_days_left = ? WHERE id = ?')
      .run(JSON.stringify(caps), caps.installDaysLeft ?? null, id);
  }

  updateDeviceVitals(
    id: string,
    vitals: {
      thermalState?: ThermalState;
      batteryLevel?: number;
      isCharging?: boolean;
      lowPowerMode?: boolean;
      freeDiskBytes?: number;
      installDaysLeft?: number | null;
      bootId?: string;
      monotonicNs: bigint;
    },
  ): void {
    const existing = this.getDevice(id);
    if (!existing) return;
    this.db
      .prepare(`
        UPDATE devices SET
          thermal_state = ?,
          battery_level = ?,
          is_charging = ?,
          low_power_mode = ?,
          free_disk_bytes = ?,
          install_days_left = ?,
          boot_id = ?,
          last_seen_at = ?,
          last_seen_monotonic_ns = ?
        WHERE id = ?
      `)
      .run(
        vitals.thermalState ?? existing.thermalState,
        vitals.batteryLevel ?? existing.batteryLevel,
        (vitals.isCharging ?? existing.isCharging) ? 1 : 0,
        (vitals.lowPowerMode ?? existing.lowPowerMode) ? 1 : 0,
        vitals.freeDiskBytes ?? existing.freeDiskBytes,
        vitals.installDaysLeft !== undefined ? vitals.installDaysLeft : existing.installDaysLeft,
        vitals.bootId ?? existing.bootId,
        new Date().toISOString(),
        vitals.monotonicNs.toString(),
        id,
      );
  }

  createSession(input: {
    id: string;
    name: string;
    plannedMinutes: PlannedDurationMinutes;
    bitrateMbps: VideoBitrateMbps;
    isSimulated: boolean;
    motionTriggered?: boolean;
    selectedDeviceIds: string[];
    macBootId: string;
  }): SessionRow {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO sessions (id, name, planned_minutes, bitrate_mbps, status, result, is_simulated, motion_triggered, selected_device_ids_json, mac_boot_id, created_at)
        VALUES (?, ?, ?, ?, 'ACTIVE', 'NOT_RUN', ?, ?, ?, ?, ?)
      `)
      .run(
        input.id,
        input.name,
        input.plannedMinutes,
        input.bitrateMbps,
        input.isSimulated ? 1 : 0,
        input.motionTriggered ? 1 : 0,
        JSON.stringify(input.selectedDeviceIds),
        input.macBootId,
        now,
      );
    return this.getSession(input.id)!;
  }

  getSession(id: string): SessionRow | null {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapSession(r) : null;
  }

  getActiveSession(): SessionRow | null {
    const r = this.db
      .prepare("SELECT * FROM sessions WHERE status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    return r ? this.mapSession(r) : null;
  }

  abortStaleActiveSessions(): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare("UPDATE sessions SET status = 'ABORTED', ended_at = COALESCE(ended_at, ?) WHERE status = 'ACTIVE'")
      .run(now);
    return res.changes;
  }

  listSessions(): SessionRow[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY created_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapSession(r));
  }

  updateSessionTiming(id: string, fields: { scheduledStartNs?: string; scheduledStopNs?: string; status?: SessionRow['status']; result?: ResultStatus; endedAt?: string }): void {
    const s = this.getSession(id);
    if (!s) return;
    this.db
      .prepare(`
        UPDATE sessions SET
          scheduled_start_ns = ?,
          scheduled_stop_ns = ?,
          status = ?,
          result = ?,
          ended_at = ?
        WHERE id = ?
      `)
      .run(
        fields.scheduledStartNs ?? s.scheduledStartNs,
        fields.scheduledStopNs ?? s.scheduledStopNs,
        fields.status ?? s.status,
        fields.result ?? s.result,
        fields.endedAt ?? s.endedAt,
        id,
      );
  }

  upsertTake(input: {
    takeId: string;
    sessionId: string;
    deviceId: string;
    state: TakeState;
    reason?: string | null;
    videoFramesWritten?: number;
    audioSamplesWritten?: number;
    droppedFrames?: number;
    writerNotReadyCount?: number;
    fileSizeBytes?: number;
    framesInLast2s?: number;
    audioInLast2s?: number;
    lateStartMs?: number | null;
  }): void {
    const existing = this.getTake(input.takeId, input.deviceId);
    const now = new Date().toISOString();
    if (!existing) {
      this.db
        .prepare(`
          INSERT INTO takes (take_id, session_id, device_id, state, reason, video_frames_written, audio_samples_written, dropped_frames, writer_not_ready_count, file_size_bytes, frames_in_last_2s, audio_in_last_2s, late_start_ms, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.takeId,
          input.sessionId,
          input.deviceId,
          input.state,
          input.reason ?? null,
          input.videoFramesWritten ?? 0,
          input.audioSamplesWritten ?? 0,
          input.droppedFrames ?? 0,
          input.writerNotReadyCount ?? 0,
          input.fileSizeBytes ?? 0,
          input.framesInLast2s ?? 0,
          input.audioInLast2s ?? 0,
          input.lateStartMs ?? null,
          now,
        );
      return;
    }
    this.db
      .prepare(`
        UPDATE takes SET
          state = ?,
          reason = ?,
          video_frames_written = ?,
          audio_samples_written = ?,
          dropped_frames = ?,
          writer_not_ready_count = ?,
          file_size_bytes = ?,
          frames_in_last_2s = ?,
          audio_in_last_2s = ?,
          late_start_ms = ?,
          updated_at = ?
        WHERE take_id = ? AND device_id = ?
      `)
      .run(
        input.state,
        input.reason !== undefined ? input.reason : existing.reason,
        input.videoFramesWritten ?? existing.videoFramesWritten,
        input.audioSamplesWritten ?? existing.audioSamplesWritten,
        input.droppedFrames ?? existing.droppedFrames,
        input.writerNotReadyCount ?? existing.writerNotReadyCount,
        input.fileSizeBytes ?? existing.fileSizeBytes,
        input.framesInLast2s ?? existing.framesInLast2s,
        input.audioInLast2s ?? existing.audioInLast2s,
        input.lateStartMs !== undefined ? input.lateStartMs : existing.lateStartMs,
        now,
        input.takeId,
        input.deviceId,
      );
  }

  getTake(takeId: string, deviceId: string): TakeRow | null {
    const r = this.db
      .prepare('SELECT * FROM takes WHERE take_id = ? AND device_id = ?')
      .get(takeId, deviceId) as Record<string, unknown> | undefined;
    return r ? this.mapTake(r) : null;
  }

  listTakesForSession(sessionId: string): TakeRow[] {
    const rows = this.db
      .prepare('SELECT * FROM takes WHERE session_id = ? ORDER BY device_id ASC')
      .all(sessionId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTake(r));
  }

  recordSegment(input: {
    segmentId: string;
    takeId: string;
    deviceId: string;
    status: string;
    fileSizeBytes: number;
    videoFramesWritten: number;
    audioSamplesWritten: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO segments (segment_id, take_id, device_id, status, file_size_bytes, video_frames_written, audio_samples_written, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(segment_id, take_id, device_id) DO UPDATE SET
          status = excluded.status,
          file_size_bytes = excluded.file_size_bytes,
          video_frames_written = excluded.video_frames_written,
          audio_samples_written = excluded.audio_samples_written,
          updated_at = excluded.updated_at
      `)
      .run(
        input.segmentId,
        input.takeId,
        input.deviceId,
        input.status,
        input.fileSizeBytes,
        input.videoFramesWritten,
        input.audioSamplesWritten,
        new Date().toISOString(),
      );
  }

  recordClockSample(sample: {
    deviceId: string;
    takeId?: string;
    macSendNs: string;
    phoneHostNs: string;
    macRecvNs: string;
    rttMs: number;
    offsetMs: number;
    bootId: string;
  }): void {
    this.db
      .prepare(`
        INSERT INTO clock_samples (device_id, take_id, mac_send_ns, phone_host_ns, mac_recv_ns, rtt_ms, offset_ms, boot_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        sample.deviceId,
        sample.takeId ?? null,
        sample.macSendNs,
        sample.phoneHostNs,
        sample.macRecvNs,
        sample.rttMs,
        sample.offsetMs,
        sample.bootId,
        new Date().toISOString(),
      );
  }

  getBestClockRttMs(deviceId: string): number | null {
    const row = this.db
      .prepare('SELECT MIN(rtt_ms) as best FROM clock_samples WHERE device_id = ?')
      .get(deviceId) as { best: number | null } | undefined;
    return row?.best ?? null;
  }

  logEvent(monotonicNs: bigint, event: string, data: Record<string, unknown>, deviceId?: string, takeId?: string): void {
    this.db
      .prepare(`
        INSERT INTO events (ts, mac_monotonic_ns, device_id, take_id, event, data_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        new Date().toISOString(),
        monotonicNs.toString(),
        deviceId ?? null,
        takeId ?? null,
        event,
        JSON.stringify(data),
      );
  }

  listRecentEvents(limit = 50): Array<{ ts: string; deviceId: string | null; takeId: string | null; event: string; data: Record<string, unknown> }> {
    const rows = this.db
      .prepare('SELECT ts, device_id, take_id, event, data_json FROM events ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<{ ts: string; device_id: string | null; take_id: string | null; event: string; data_json: string }>;
    return rows.map((r) => ({
      ts: r.ts,
      deviceId: r.device_id,
      takeId: r.take_id,
      event: r.event,
      data: JSON.parse(r.data_json),
    }));
  }

  private mapDevice(r: Record<string, unknown>): DeviceRow {
    return {
      id: r.id as string,
      name: r.name as string,
      room: (r.room as string) || 'Room 1',
      secret: r.secret as string,
      connectionState: r.connection_state as ConnectionState,
      isSimulated: Boolean(r.is_simulated),
      capabilities: r.capabilities_json ? (JSON.parse(r.capabilities_json as string) as DeviceCapabilities) : null,
      thermalState: r.thermal_state as ThermalState,
      batteryLevel: r.battery_level as number,
      isCharging: Boolean(r.is_charging),
      lowPowerMode: Boolean(r.low_power_mode),
      freeDiskBytes: r.free_disk_bytes as number,
      installDaysLeft: (r.install_days_left as number | null) ?? null,
      bootId: (r.boot_id as string) ?? '',
      lastSeenAt: (r.last_seen_at as string | null) ?? null,
      lastSeenMonotonicNs: (r.last_seen_monotonic_ns as string | null) ?? null,
      createdAt: r.created_at as string,
    };
  }

  private mapSession(r: Record<string, unknown>): SessionRow {
    return {
      id: r.id as string,
      name: r.name as string,
      plannedMinutes: r.planned_minutes as PlannedDurationMinutes,
      bitrateMbps: r.bitrate_mbps as VideoBitrateMbps,
      status: r.status as SessionRow['status'],
      result: r.result as ResultStatus,
      isSimulated: Boolean(r.is_simulated),
      motionTriggered: Boolean(r.motion_triggered),
      selectedDeviceIds: JSON.parse(r.selected_device_ids_json as string) as string[],
      macBootId: r.mac_boot_id as string,
      scheduledStartNs: (r.scheduled_start_ns as string | null) ?? null,
      scheduledStopNs: (r.scheduled_stop_ns as string | null) ?? null,
      createdAt: r.created_at as string,
      endedAt: (r.ended_at as string | null) ?? null,
    };
  }

  private mapTake(r: Record<string, unknown>): TakeRow {
    return {
      takeId: r.take_id as string,
      sessionId: r.session_id as string,
      deviceId: r.device_id as string,
      state: r.state as TakeState,
      reason: (r.reason as string | null) ?? null,
      videoFramesWritten: r.video_frames_written as number,
      audioSamplesWritten: r.audio_samples_written as number,
      droppedFrames: r.dropped_frames as number,
      writerNotReadyCount: r.writer_not_ready_count as number,
      fileSizeBytes: r.file_size_bytes as number,
      framesInLast2s: r.frames_in_last_2s as number,
      audioInLast2s: r.audio_in_last_2s as number,
      lateStartMs: (r.late_start_ms as number | null) ?? null,
      updatedAt: r.updated_at as string,
    };
  }
}
