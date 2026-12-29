import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { makeMessage } from '@multicam/protocol';
import { buildConfig } from '../src/config.js';
import { createCoordinatorServer, type CoordinatorServer } from '../src/server.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function makeTempServer(): Promise<CoordinatorServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-coord-test-'));
  const srv = createCoordinatorServer(
    buildConfig({ port: 0, lanHost: '127.0.0.1', recordingsDir: dir }),
  );
  await srv.start();
  cleanups.push(async () => {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return srv;
}

describe('@multicam/coordinator', () => {
  it('pairs with single-use QR token and rejects token reuse or wrong secret', async () => {
    const srv = await makeTempServer();
    const tokenRes = await srv.app.inject({ method: 'POST', url: '/api/pairing/token', headers: { host: '127.0.0.1' } });
    expect(tokenRes.statusCode).toBe(200);
    const { pairing } = tokenRes.json();

    const pair1 = await srv.app.inject({
      method: 'POST',
      url: '/api/device/pair',
      payload: { token: pairing.token, deviceId: 'sim-1', name: 'SIM-A', isSimulated: true },
    });
    expect(pair1.statusCode).toBe(200);
    const paired = pair1.json();
    expect(paired.ok).toBe(true);
    expect(paired.secret).toBeTruthy();

    // Reuse must fail
    const pair2 = await srv.app.inject({
      method: 'POST',
      url: '/api/device/pair',
      payload: { token: pairing.token, deviceId: 'sim-2', name: 'SIM-B', isSimulated: true },
    });
    expect(pair2.statusCode).toBe(403);

    // Wrong secret on WS must fail with 401
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/device?deviceId=sim-1&secret=wrong`);
        ws.on('open', () => reject(new Error('should not open')));
        ws.on('error', () => resolve());
      }),
    ).resolves.toBeUndefined();
  });

  it('refuses incompatible major protocol version on pair and WS', async () => {
    const srv = await makeTempServer();
    const tokenRes = await srv.app.inject({ method: 'POST', url: '/api/pairing/token', headers: { host: '127.0.0.1' } });
    const { pairing } = tokenRes.json();

    const badPair = await srv.app.inject({
      method: 'POST',
      url: '/api/device/pair',
      payload: { token: pairing.token, deviceId: 'sim-old', protocolVersion: '2.0', isSimulated: true },
    });
    expect(badPair.statusCode).toBe(426);

    const okPair = await srv.app.inject({
      method: 'POST',
      url: '/api/device/pair',
      payload: { token: pairing.token, deviceId: 'sim-1', isSimulated: true },
    });
    const { secret } = okPair.json();

    const closeCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/device?deviceId=sim-1&secret=${secret}`);
      ws.on('open', () => {
        ws.send(JSON.stringify(makeMessage('HELLO', 'sim-1', { protocolVersion: '9.0' })));
      });
      ws.on('close', (code) => resolve(code));
    });
    expect(closeCode).toBe(4001);
  });

  it('blocks dashboard API from non-localhost Host/Origin', async () => {
    const srv = await makeTempServer();
    const badHost = await srv.app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: 'evil.example.com' },
    });
    expect(badHost.statusCode).toBe(403);

    const badOrigin = await srv.app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1', origin: 'https://evil.example.com' },
    });
    expect(badOrigin.statusCode).toBe(403);
  });

  it('adopts STATE_SNAPSHOT from phone on reconnect', async () => {
    const srv = await makeTempServer();
    const tokenRes = await srv.app.inject({ method: 'POST', url: '/api/pairing/token', headers: { host: '127.0.0.1' } });
    const { pairing } = tokenRes.json();
    const pair = await srv.app.inject({
      method: 'POST',
      url: '/api/device/pair',
      payload: { token: pairing.token, deviceId: 'sim-r', name: 'SIM-R', isSimulated: true },
    });
    const { secret } = pair.json();

    const session = srv.db.createSession({
      id: 'take-reconnect-1',
      name: 'Reconnect',
      plannedMinutes: 30,
      bitrateMbps: 12,
      isSimulated: true,
      selectedDeviceIds: ['sim-r'],
      macBootId: srv.config.macBootId,
    });

    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/device?deviceId=sim-r&secret=${secret}`);
      ws.on('open', () => {
        ws.send(
          JSON.stringify(
            makeMessage('STATE_SNAPSHOT', 'sim-r', {
              payload: {
                connectionState: 'ONLINE',
                activeTakeId: session.id,
                takes: [
                  {
                    takeId: session.id,
                    state: 'RECORDING',
                    segments: [
                      {
                        segmentId: 'seg-001',
                        status: 'RECORDING',
                        fileSizeBytes: 123456,
                        videoFramesWritten: 300,
                        audioSamplesWritten: 480000,
                      },
                    ],
                  },
                ],
                bootId: 'boot-1',
                isSimulated: true,
                thermalState: 'nominal',
                batteryLevel: 0.9,
                isCharging: true,
                freeDiskBytes: 20_000_000_000,
              },
            }),
          ),
        );
      });
      ws.on('message', () => {
        ws.close();
        resolve();
      });
    });

    const take = srv.db.getTake(session.id, 'sim-r');
    expect(take?.state).toBe('RECORDING');
  });
});
