import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ActivityLogger } from '../src/activityLog.js';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('ActivityLogger', () => {
  it('writes readable plain-English lines and reads recent entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-log-test-'));
    dirs.push(dir);
    const logger = new ActivityLogger(dir);

    logger.info('Coordinator started');
    logger.logEvent('upload_verified', { filename: 'seg-001.mov', sizeBytes: 1024 * 1024 * 5, isFinal: false }, { deviceName: 'iPhone 7', sessionId: 'sess-1' });
    logger.logEvent('segments_stitched', { segmentCount: 3, sizeBytes: 1024 * 1024 * 15, durationSec: 180.5, removedSegments: 3 }, { deviceName: 'iPhone 7', sessionId: 'sess-1' });
    logger.error('Could not reach phone');

    expect(fs.existsSync(logger.logPath)).toBe(true);
    const recent = logger.readRecent(10);
    expect(recent).toHaveLength(4);
    expect(recent[0]).toContain('[INFO] Coordinator started');
    expect(recent[1]).toContain('Uploaded & verified seg-001.mov from iPhone 7 (5.0 MB) [sess-1]');
    expect(recent[2]).toContain('cleaned up 3 raw segments');
    expect(recent[3]).toContain('[ERROR] Could not reach phone');
  });

  it('rotates activity.log to activity.prev.log when exceeding maxBytes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-log-rot-'));
    dirs.push(dir);
    const logger = new ActivityLogger(dir, { maxBytes: 120 });

    logger.info('First line that is long enough to fill the tiny test buffer quickly.');
    logger.info('Second line that pushes the file past the rotation threshold easily.');
    logger.info('Third line written after rotation.');

    expect(fs.existsSync(logger.prevLogPath)).toBe(true);
    const recent = logger.readRecent(10);
    expect(recent.some((l) => l.includes('Third line written after rotation.'))).toBe(true);
  });
});
