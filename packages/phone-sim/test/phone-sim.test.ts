import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildConfig } from '@multicam/coordinator/dist/config.js';
import { createCoordinatorServer } from '@multicam/coordinator/dist/server.js';
import { SimPhone, type SimFault } from '../src/index.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const waitFor = async (fn: () => boolean, timeoutMs = 4000) => {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
};

async function runFleet(count: number, faultIndex?: number, fault?: SimFault) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-sim-fleet-'));
  const srv = createCoordinatorServer(buildConfig({ port: 0, lanHost: '127.0.0.1', recordingsDir: dir }));
  await srv.start();
  const phones: SimPhone[] = [];
  cleanups.push(async () => {
    for (const p of phones) await p.disconnect();
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (let i = 0; i < count; i++) {
    const tokRes = await srv.app.inject({ method: 'POST', url: '/api/pairing/token', headers: { host: '127.0.0.1' } });
    const { pairing } = tokRes.json();
    const p = new SimPhone({
      deviceId: `sim-${i + 1}`,
      name: `SIM-${i + 1}`,
      coordinatorHost: '127.0.0.1',
      coordinatorPort: srv.port,
      clock: { initialOffsetMs: (i - 1) * 420, driftPpm: (i - 1) * 25 },
      fault: i === faultIndex ? fault : 'none',
    });
    await p.pair(pairing.token);
    await p.connect();
    phones.push(p);
  }
  return { srv, phones };
}

describe('Stage 1 simulated phone fleets (1, 3, and 8 phones)', () => {
  it.each([1, 3, 8])('pairs, prepares, starts, records, and stops cleanly with %i simulated phone(s)', async (count) => {
    const { srv, phones } = await runFleet(count);
    const ids = phones.map((p) => p.deviceId);

    const prep = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions/prepare',
      headers: { host: '127.0.0.1' },
      payload: { name: `Fleet-${count}`, plannedMinutes: 45, bitrateMbps: 12, deviceIds: ids },
    });
    expect(prep.statusCode).toBe(200);
    const sessionId = prep.json().session.id as string;

    await waitFor(() =>
      srv.db.listTakesForSession(sessionId).every((t) => t.state === 'READY'),
    );

    const startRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/start`,
      headers: { host: '127.0.0.1' },
    });
    expect(startRes.statusCode).toBe(200);

    await waitFor(() =>
      srv.db.listTakesForSession(sessionId).every((t) => t.state === 'RECORDING'),
    );

    // Send duplicate START_AT to confirm idempotency
    srv.sendCommand(phones[0].deviceId, 'START_AT', {
      takeId: sessionId,
      payload: { macStartTimeNs: '0', validForSec: 30, plannedMinutes: 45, bitrateMbps: 12 },
    });

    // Disconnect and reconnect phone 0 mid-take (PLAN.md Section 11.3)
    await phones[0].disconnect();
    await waitFor(() => srv.db.getDevice(phones[0].deviceId)?.connectionState === 'PAIRED_OFFLINE');
    expect(phones[0].getTakeState(sessionId)).toBe('RECORDING');
    await phones[0].connect();
    await waitFor(() => srv.db.getDevice(phones[0].deviceId)?.connectionState === 'ONLINE');
    expect(srv.db.getTake(sessionId, phones[0].deviceId)?.state).toBe('RECORDING');

    const stopRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/stop`,
      headers: { host: '127.0.0.1' },
    });
    expect(stopRes.statusCode).toBe(200);

    await waitFor(() =>
      srv.db.listTakesForSession(sessionId).every((t) => t.state === 'RECORDED'),
    );
    expect(phones[0].receivedSlates.length).toBeGreaterThanOrEqual(1);
  });

  it('isolates one failing phone while the remaining two record normally', async () => {
    const { srv, phones } = await runFleet(3, 1, 'fail_on_start');
    const ids = phones.map((p) => p.deviceId);
    const prep = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions/prepare',
      headers: { host: '127.0.0.1' },
      payload: { name: 'PartialFail', plannedMinutes: 30, bitrateMbps: 12, deviceIds: ids },
    });
    const sessionId = prep.json().session.id as string;
    await waitFor(() => srv.db.listTakesForSession(sessionId).every((t) => t.state === 'READY'));

    await srv.app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/start`, headers: { host: '127.0.0.1' } });
    await waitFor(() => {
      const takes = srv.db.listTakesForSession(sessionId);
      return (
        takes.find((t) => t.deviceId === 'sim-2')?.state === 'FAILED' &&
        takes.find((t) => t.deviceId === 'sim-1')?.state === 'RECORDING' &&
        takes.find((t) => t.deviceId === 'sim-3')?.state === 'RECORDING'
      );
    });

    await srv.app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/stop`, headers: { host: '127.0.0.1' } });
    await waitFor(() => {
      const takes = srv.db.listTakesForSession(sessionId);
      return (
        takes.find((t) => t.deviceId === 'sim-1')?.state === 'RECORDED' &&
        takes.find((t) => t.deviceId === 'sim-3')?.state === 'RECORDED'
      );
    });
  });
});
