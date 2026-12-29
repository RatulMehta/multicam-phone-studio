import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROTOCOL_VERSION = '1.0';
export const PROTOCOL_MAJOR = 1;

export const MESSAGE_TYPES = [
  'HELLO', 'CAPABILITIES', 'STATE_SNAPSHOT', 'HEARTBEAT',
  'CLOCK_PING', 'CLOCK_PONG', 'PREPARE', 'READY', 'NOT_READY',
  'ARM', 'START_AT', 'STARTED', 'HEALTH', 'SLATE', 'STOP_AT',
  'FINALIZED', 'INTERRUPTED', 'FAILED', 'UPLOAD_ALLOWED',
  'VERIFIED', 'ABORT', 'IDENTIFY', 'SET_CAMERA', 'PREVIEW_START', 'PREVIEW_STOP',
  'WATCH', 'MOTION_DETECTED', 'ACK',
] as const;

export type MessageType = (typeof MESSAGE_TYPES)[number];

export const CONNECTION_STATES = ['UNPAIRED', 'PAIRED_OFFLINE', 'ONLINE'] as const;
export type ConnectionState = (typeof CONNECTION_STATES)[number];

export const TAKE_STATES = [
  'IDLE', 'PREPARING', 'READY', 'ARMED', 'WATCHING', 'RECORDING',
  'FINALIZING', 'RECORDED', 'UPLOADING', 'UPLOADED', 'VERIFIED',
  'NOT_READY', 'INTERRUPTED', 'FAILED', 'ABORTED', 'RECOVERED',
] as const;
export type TakeState = (typeof TAKE_STATES)[number];

export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical' | 'unknown';
export type ResultStatus = 'PASS' | 'REVIEW' | 'FAIL' | 'NOT_RUN';
export type PlannedDurationMinutes = 30 | 45 | 60;
export type VideoBitrateMbps = 8 | 12;

export interface ProtocolMessage<T extends Record<string, unknown> = Record<string, unknown>> {
  protocolVersion: string;
  messageId: string;
  type: MessageType;
  deviceId: string;
  takeId?: string;
  inReplyTo?: string;
  seq?: number;
  payload?: T;
  [extra: string]: unknown;
}

export interface DeviceCapabilities {
  model: string;
  osVersion: string;
  appVersion: string;
  isSimulated: boolean;
  maxProvenMinutes: number;
  installExpiresAt?: string;
  installDaysLeft?: number;
  supportedBitratesMbps: VideoBitrateMbps[];
  captureMode: 'sample_buffer' | 'movie_file_fallback';
}

export interface DeviceHealthPayload {
  takeId?: string;
  takeState: TakeState;
  thermalState: ThermalState;
  batteryLevel: number;
  isCharging: boolean;
  lowPowerMode: boolean;
  freeDiskBytes: number;
  videoFramesWritten: number;
  audioSamplesWritten: number;
  droppedFrames: number;
  writerNotReadyCount: number;
  fileSizeBytes: number;
  framesInLast2s: number;
  audioInLast2s: number;
  wifiRssi?: number;
  bootId: string;
  clockQualityMs?: number;
  warnings: string[];
}

export interface StateSnapshotPayload {
  connectionState: ConnectionState;
  activeTakeId?: string;
  takes: Array<{
    takeId: string;
    state: TakeState;
    reason?: string;
    segments: Array<{
      segmentId: string;
      status: 'RECORDING' | 'RECORDED' | 'RECOVERED' | 'FAILED';
      fileSizeBytes: number;
      videoFramesWritten: number;
      audioSamplesWritten: number;
    }>;
  }>;
  bootId: string;
  isSimulated: boolean;
  thermalState: ThermalState;
  batteryLevel: number;
  isCharging: boolean;
  freeDiskBytes: number;
  installDaysLeft?: number;
}

export interface SlatePayload {
  slateId: string;
  slateKind: 'start' | 'mid' | 'end' | 'late_join' | 'sound_check';
  macPlayTimeNs: string;
  spacingCode: number[];
}

export interface StartAtPayload {
  macStartTimeNs: string;
  validForSec: number;
  plannedMinutes: PlannedDurationMinutes;
  bitrateMbps: VideoBitrateMbps;
}

export interface StopAtPayload {
  macStopTimeNs: string;
  reason: string;
}

export interface CameraSettings {
  exposureBiasEv?: number;
  exposureMode?: 'auto' | 'manual';
  iso?: number;
  shutterSec?: number;
  focusMode?: 'auto' | 'locked';
  lensPosition?: number;
  whiteBalanceMode?: 'auto' | 'locked';
}

export interface PairingQRData {
  host: string;
  port: number;
  token: string;
  expiresAt: string;
  protocolVersion: string;
}

export function getProtocolMajor(version: string): number | null {
  const match = /^(\d+)\.(\d+)$/.exec(version);
  if (!match) return null;
  return Number.parseInt(match[1], 10);
}

export function isProtocolCompatible(version: string): boolean {
  return getProtocolMajor(version) === PROTOCOL_MAJOR;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, '../schemas/message.schema.json');

let cachedValidator: ValidateFunction<ProtocolMessage> | null = null;

export function getMessageValidator(): ValidateFunction<ProtocolMessage> {
  if (cachedValidator) return cachedValidator;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  cachedValidator = ajv.compile<ProtocolMessage>(schema);
  return cachedValidator;
}

export function validateMessage(input: unknown): {
  valid: boolean;
  compatible: boolean;
  errors: string[];
  message?: ProtocolMessage;
} {
  const validator = getMessageValidator();
  const ok = validator(input);
  if (!ok) {
    return {
      valid: false,
      compatible: false,
      errors: (validator.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`),
    };
  }
  const msg = input as ProtocolMessage;
  if (!isProtocolCompatible(msg.protocolVersion)) {
    return {
      valid: false,
      compatible: false,
      errors: [
        `Incompatible protocol major version '${msg.protocolVersion}' (expected ${PROTOCOL_MAJOR}.x)`,
      ],
    };
  }
  return { valid: true, compatible: true, errors: [], message: msg };
}

export function makeMessage<T extends Record<string, unknown>>(
  type: MessageType,
  deviceId: string,
  opts: {
    takeId?: string;
    inReplyTo?: string;
    seq?: number;
    payload?: T;
    protocolVersion?: string;
    messageId?: string;
  } = {},
): ProtocolMessage<T> {
  const id = opts.messageId ?? `${type.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const msg: ProtocolMessage<T> = {
    protocolVersion: opts.protocolVersion ?? PROTOCOL_VERSION,
    messageId: id,
    type,
    deviceId,
  };
  if (opts.takeId) msg.takeId = opts.takeId;
  if (opts.inReplyTo) msg.inReplyTo = opts.inReplyTo;
  if (opts.seq !== undefined) msg.seq = opts.seq;
  if (opts.payload) msg.payload = opts.payload;
  return msg;
}

export function isTakeActive(state: TakeState): boolean {
  return state === 'PREPARING' || state === 'READY' || state === 'ARMED' || state === 'RECORDING' || state === 'FINALIZING';
}

export function isCommandIdempotent(type: MessageType): boolean {
  return (
    type === 'PREPARE' || type === 'ARM' || type === 'START_AT' ||
    type === 'STOP_AT' || type === 'ABORT' || type === 'UPLOAD_ALLOWED' || type === 'VERIFIED'
  );
}
