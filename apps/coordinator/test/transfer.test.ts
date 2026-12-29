import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildConfig } from '../src/config.js';
import { createCoordinatorServer, type CoordinatorServer } from '../src/server.js';
import { isSegmentFilename, sha256Buffer, stitchSegmentsLossless } from '../src/transfer.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupServer(overrides: { uploadMinFreeBytes?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-xfer-test-'));
  const srv: CoordinatorServer = createCoordinatorServer(
    buildConfig({ port: 0, lanHost: '127.0.0.1', recordingsDir: dir, uploadMinFreeBytes: overrides.uploadMinFreeBytes ?? 1024 }),
  );
  await srv.start();
  cleanups.push(async () => {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const tokRes = await srv.app.inject({ method: 'POST', url: '/api/pairing/token', headers: { host: '127.0.0.1' } });
  const { pairing } = tokRes.json();
  const pairRes = await srv.app.inject({
    method: 'POST',
    url: '/api/device/pair',
    payload: { token: pairing.token, deviceId: 'cam-1', name: 'CAM-A', isSimulated: true },
  });
  const { secret } = pairRes.json();
  const session = srv.db.createSession({
    id: '2026-12-25_Xfer_ab12',
    name: 'Xfer',
    plannedMinutes: 30,
    bitrateMbps: 12,
    isSimulated: true,
    selectedDeviceIds: ['cam-1'],
    macBootId: srv.config.macBootId,
  });
  srv.db.updateSessionTiming(session.id, { status: 'COMPLETED' });
  return { srv, dir, secret, sessionId: session.id };
}

describe('Stage 2 transfer & verification faults (PLAN.md 11.3)', () => {
  it('resumes cleanly across 20 interrupted chunk cuts and locks verified file read-only', async () => {
    const { srv, dir, secret, sessionId } = await setupServer();
    const payload = crypto.randomBytes(200_000);
    const fullHash = sha256Buffer(payload);
    const headers = { 'x-device-id': 'cam-1', 'x-device-secret': secret };

    // 20 deterministic cut points
    const cuts = Array.from({ length: 20 }, (_, i) => Math.floor(((i + 1) * payload.length) / 20));
    let offset = 0;

    for (const end of cuts) {
      const initRes = await srv.app.inject({
        method: 'POST',
        url: '/api/upload/init',
        headers,
        payload: { sessionId, filename: 'seg-001.mov', totalSizeBytes: payload.length },
      });
      expect(initRes.statusCode).toBe(200);
      expect(initRes.json().nextOffsetBytes).toBe(offset);

      const chunk = payload.subarray(offset, end);
      const putRes = await srv.app.inject({
        method: 'PUT',
        url: `/api/upload/chunk?sessionId=${sessionId}&filename=seg-001.mov&offset=${offset}`,
        headers: {
          ...headers,
          'content-type': 'application/octet-stream',
          'x-chunk-sha256': sha256Buffer(chunk),
        },
        payload: chunk,
      });
      expect(putRes.statusCode).toBe(200);
      offset = putRes.json().nextOffsetBytes;
    }

    const doneRes = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/complete',
      headers,
      payload: { sessionId, filename: 'seg-001.mov', sha256: fullHash, totalSizeBytes: payload.length },
    });
    expect(doneRes.statusCode).toBe(200);
    expect(doneRes.json().sha256).toBe(fullHash);
    expect(doneRes.json().readOnly).toBe(true);

    const finalFile = path.join(dir, sessionId, 'originals', 'CAM-A', 'seg-001.mov');
    expect(fs.existsSync(finalFile)).toBe(true);
    expect((fs.statSync(finalFile).mode & 0o222)).toBe(0); // read-only
  });

  it('rejects damaged chunk checksum, damaged whole-file SHA-256, and path traversal', async () => {
    const { srv, secret, sessionId } = await setupServer();
    const headers = { 'x-device-id': 'cam-1', 'x-device-secret': secret };
    const chunk = Buffer.from('hello-multicam-data');

    const badChunk = await srv.app.inject({
      method: 'PUT',
      url: `/api/upload/chunk?sessionId=${sessionId}&filename=timing.jsonl&offset=0`,
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'x-chunk-sha256': '0'.repeat(64),
      },
      payload: chunk,
    });
    expect(badChunk.statusCode).toBe(422);
    expect(badChunk.json().nextOffsetBytes).toBe(0);

    // Send valid chunk
    const goodChunk = await srv.app.inject({
      method: 'PUT',
      url: `/api/upload/chunk?sessionId=${sessionId}&filename=timing.jsonl&offset=0`,
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'x-chunk-sha256': sha256Buffer(chunk),
      },
      payload: chunk,
    });
    expect(goodChunk.statusCode).toBe(200);

    // Bad whole-file SHA-256 must fail with 422
    const badDone = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/complete',
      headers,
      payload: { sessionId, filename: 'timing.jsonl', sha256: 'f'.repeat(64) },
    });
    expect(badDone.statusCode).toBe(422);

    // Disallowed filename / path traversal must fail with 400
    const trav = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/init',
      headers,
      payload: { sessionId, filename: '../../etc/passwd', totalSizeBytes: 10 },
    });
    expect(trav.statusCode).toBe(400);
  });

  it('pauses upload with 507 on low Mac disk, 409 while recording, and 401 on wrong secret', async () => {
    const { srv, secret, sessionId } = await setupServer({ uploadMinFreeBytes: Number.MAX_SAFE_INTEGER });
    const badAuth = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/init',
      headers: { 'x-device-id': 'cam-1', 'x-device-secret': 'wrong' },
      payload: { sessionId, filename: 'seg-001.mov', totalSizeBytes: 100 },
    });
    expect(badAuth.statusCode).toBe(401);

    const diskFull = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/init',
      headers: { 'x-device-id': 'cam-1', 'x-device-secret': secret },
      payload: { sessionId, filename: 'seg-001.mov', totalSizeBytes: 100 },
    });
    expect(diskFull.statusCode).toBe(507);

    // Mark session active + RECORDING -> 409
    srv.db.updateSessionTiming(sessionId, { status: 'ACTIVE' });
    srv.db.upsertTake({ takeId: sessionId, sessionId, deviceId: 'cam-1', state: 'RECORDING' });
    const paused = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/init',
      headers: { 'x-device-id': 'cam-1', 'x-device-secret': secret },
      payload: { sessionId, filename: 'seg-001.mov', totalSizeBytes: 100 },
    });
    expect(paused.statusCode).toBe(409);
  });

  it('allows rollingSegment uploads while RECORDING and stitches multiple segments losslessly on isFinal', async () => {
    expect(isSegmentFilename('seg-001.mov')).toBe(true);
    expect(isSegmentFilename('seg-123.mov')).toBe(true);
    expect(isSegmentFilename('timing.jsonl')).toBe(false);
    expect(isSegmentFilename('../seg-001.mov')).toBe(false);

    const { srv, dir, secret, sessionId } = await setupServer();
    const headers = { 'x-device-id': 'cam-1', 'x-device-secret': secret };

    // Generate two tiny valid 1-second 320x240 .mov clips with H.264 + PCM audio
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-seg-gen-'));
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const seg1Path = path.join(tmpDir, 'seg-001.mov');
    const seg2Path = path.join(tmpDir, 'seg-002.mov');
    for (const [color, out] of [['red', seg1Path], ['blue', seg2Path]] as const) {
      execFileSync('ffmpeg', [
        '-y',
        '-f', 'lavfi', '-i', `color=c=${color}:s=320x240:r=30:d=1`,
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono',
        '-t', '1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'pcm_s16le',
        out,
      ], { stdio: 'ignore' });
    }

    const seg1 = fs.readFileSync(seg1Path);
    const seg2 = fs.readFileSync(seg2Path);

    // Put session into ACTIVE + RECORDING state
    srv.db.updateSessionTiming(sessionId, { status: 'ACTIVE' });
    srv.db.upsertTake({ takeId: sessionId, sessionId, deviceId: 'cam-1', state: 'RECORDING' });

    // Upload seg-001.mov with rollingSegment: true, isFinal: false DURING recording
    const init1 = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/init',
      headers,
      payload: { sessionId, filename: 'seg-001.mov', totalSizeBytes: seg1.length, rollingSegment: true },
    });
    expect(init1.statusCode).toBe(200);

    const chunk1 = await srv.app.inject({
      method: 'PUT',
      url: `/api/upload/chunk?sessionId=${sessionId}&filename=seg-001.mov&offset=0&rollingSegment=1`,
      headers: { ...headers, 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha256Buffer(seg1) },
      payload: seg1,
    });
    expect(chunk1.statusCode).toBe(200);

    const done1 = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/complete',
      headers,
      payload: { sessionId, filename: 'seg-001.mov', sha256: sha256Buffer(seg1), totalSizeBytes: seg1.length, isFinal: false },
    });
    expect(done1.statusCode).toBe(200);
    expect(done1.json().stitched).toBeUndefined();

    // Non-rolling upload without flag MUST still be rejected with 409 during recording
    const blocked = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/init',
      headers,
      payload: { sessionId, filename: 'seg-002.mov', totalSizeBytes: seg2.length },
    });
    expect(blocked.statusCode).toBe(409);

    // Older/different session's rollingSegment upload MUST also be rejected with 409 during active recording
    const oldSessionId = '2026-12-24_Old_9999';
    srv.db.createSession({
      id: oldSessionId,
      name: 'Old',
      plannedMinutes: 10,
      bitrateMbps: 12,
      isSimulated: true,
      selectedDeviceIds: ['cam-1'],
      macBootId: srv.config.macBootId,
    });
    srv.db.updateSessionTiming(oldSessionId, { status: 'COMPLETED' });
    const blockedOld = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/init',
      headers,
      payload: { sessionId: oldSessionId, filename: 'seg-001.mov', totalSizeBytes: seg1.length, rollingSegment: true },
    });
    expect(blockedOld.statusCode).toBe(409);

    // Upload seg-002.mov as final segment after recording completes
    srv.db.updateSessionTiming(sessionId, { status: 'COMPLETED' });
    srv.db.upsertTake({ takeId: sessionId, sessionId, deviceId: 'cam-1', state: 'RECORDED' });

    const init2 = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/init',
      headers,
      payload: { sessionId, filename: 'seg-002.mov', totalSizeBytes: seg2.length, rollingSegment: true },
    });
    expect(init2.statusCode).toBe(200);

    const chunk2 = await srv.app.inject({
      method: 'PUT',
      url: `/api/upload/chunk?sessionId=${sessionId}&filename=seg-002.mov&offset=0&rollingSegment=1`,
      headers: { ...headers, 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha256Buffer(seg2) },
      payload: seg2,
    });
    expect(chunk2.statusCode).toBe(200);

    const done2 = await srv.app.inject({
      method: 'POST',
      url: '/api/upload/complete',
      headers,
      payload: { sessionId, filename: 'seg-002.mov', sha256: sha256Buffer(seg2), totalSizeBytes: seg2.length, isFinal: true },
    });
    expect(done2.statusCode).toBe(200);
    expect(done2.json().stitched?.stitched).toBe(true);
    expect(done2.json().stitched?.segmentCount).toBe(2);

    const origDir = path.join(dir, sessionId, 'originals', 'CAM-A');
    const phoneDir = path.join(dir, 'Phones Capture Data', 'CAM-A', sessionId);
    const fullPath = path.join(origDir, 'full.mov');
    expect(fs.existsSync(path.join(origDir, 'seg-001.mov'))).toBe(false);
    expect(fs.existsSync(path.join(origDir, 'seg-002.mov'))).toBe(false);
    expect(fs.existsSync(path.join(origDir, 'concat-list.txt'))).toBe(false);
    expect(fs.existsSync(path.join(phoneDir, 'seg-001.mov'))).toBe(false);
    expect(fs.existsSync(path.join(phoneDir, 'seg-002.mov'))).toBe(false);
    expect(fs.existsSync(path.join(phoneDir, 'full.mov'))).toBe(true);
    expect(fs.existsSync(fullPath)).toBe(true);
    expect(fs.statSync(fullPath).mode & 0o222).toBe(0); // read-only
    expect(done2.json().stitched.durationSec).toBeGreaterThan(1.8);
    expect(done2.json().stitched.durationSec).toBeLessThan(2.3);

    // Direct single-segment stitch should be a no-op
    const singleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-single-'));
    cleanups.push(async () => {
      fs.rmSync(singleDir, { recursive: true, force: true });
    });
    fs.copyFileSync(seg1Path, path.join(singleDir, 'seg-001.mov'));
    const singleResult = await stitchSegmentsLossless(singleDir);
    expect(singleResult.stitched).toBe(false);
    expect(singleResult.segmentCount).toBe(1);
  });
});
