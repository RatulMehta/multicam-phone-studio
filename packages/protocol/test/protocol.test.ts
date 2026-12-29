import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROTOCOL_VERSION,
  isCommandIdempotent,
  isProtocolCompatible,
  isTakeActive,
  makeMessage,
  validateMessage,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const validExamples = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../examples/valid-messages.json'), 'utf8'),
);
const invalidExamples = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../examples/invalid-messages.json'), 'utf8'),
);

describe('@multicam/protocol', () => {
  it('validates all canonical valid examples (including unknown fields and minor bumps)', () => {
    for (const msg of validExamples) {
      const res = validateMessage(msg);
      expect(res.valid, `expected valid for ${msg.messageId}: ${res.errors.join(', ')}`).toBe(true);
      expect(res.compatible).toBe(true);
    }
  });

  it('rejects all canonical invalid examples', () => {
    for (const entry of invalidExamples) {
      const res = validateMessage(entry.msg);
      expect(res.valid, `expected invalid for '${entry.name}'`).toBe(false);
    }
  });

  it('checks major version compatibility strictly', () => {
    expect(isProtocolCompatible('1.0')).toBe(true);
    expect(isProtocolCompatible('1.99')).toBe(true);
    expect(isProtocolCompatible('2.0')).toBe(false);
    expect(isProtocolCompatible('0.9')).toBe(false);
    expect(isProtocolCompatible('bad')).toBe(false);
  });

  it('creates valid messages with makeMessage', () => {
    const msg = makeMessage('PREPARE', 'cam-a', {
      takeId: 'take-1',
      seq: 1,
      payload: { plannedMinutes: 45 },
    });
    expect(msg.protocolVersion).toBe(PROTOCOL_VERSION);
    const res = validateMessage(msg);
    expect(res.valid).toBe(true);
  });

  it('identifies active and idempotent states/commands', () => {
    expect(isTakeActive('RECORDING')).toBe(true);
    expect(isTakeActive('ARMED')).toBe(true);
    expect(isTakeActive('IDLE')).toBe(false);
    expect(isTakeActive('VERIFIED')).toBe(false);
    expect(isCommandIdempotent('START_AT')).toBe(true);
    expect(isCommandIdempotent('STOP_AT')).toBe(true);
    expect(isCommandIdempotent('HEARTBEAT')).toBe(false);
  });
});
