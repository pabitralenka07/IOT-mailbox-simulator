'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const http = require('node:http');

const {
  MailboxService,
  interpretLevel,
  validateInterval,
} = require('../backend/mailbox-service');
const { createJsonStore } = require('../backend/storage');
const { createAppServer } = require('../server');

async function makeTempDataFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iot-mailbox-test-'));
  return {
    dir,
    filePath: path.join(dir, 'mailbox-state.json'),
  };
}

test('interpretLevel and validateInterval enforce documented rules', () => {
  assert.equal(interpretLevel(0), false);
  assert.equal(interpretLevel(-0), false);
  assert.equal(interpretLevel(-0.25), false);
  assert.equal(interpretLevel(0.01), true);

  for (const bad of ['', null, undefined, '99', '2001', '250.5', 'abc', -100, 0]) {
    assert.equal(validateInterval(bad).valid, false, `Expected invalid interval: ${bad}`);
  }
  for (const good of [100, '500', 2000]) {
    assert.equal(validateInterval(good).valid, true, `Expected valid interval: ${good}`);
  }
});

test('MailboxService handles transitions, left-open warnings, and persistence', async () => {
  const { dir, filePath } = await makeTempDataFile();
  try {
    const store = createJsonStore(filePath);
    const service = new MailboxService({ store });
    await service.init();

    // Invalid readings are safely ignored
    assert.equal(service.ingestReading(undefined, 'test').accepted, false);
    assert.equal(service.ingestReading('not-a-number', 'test').accepted, false);

    // Closed -> Open transition increments deliveries once
    const r1 = service.ingestReading('0.42', 'sensor');
    assert.equal(r1.accepted, true);
    assert.equal(r1.reading.transition, 'opened');
    assert.equal(r1.reading.leftOpenWarning, false);

    // 2nd open reading: still below streak threshold (3)
    const r2 = service.ingestReading(0.55, 'sensor');
    assert.equal(r2.reading.transition, 'none');
    assert.equal(r2.reading.leftOpenWarning, false);

    // 3rd open reading: triggers left-open warning once
    const r3 = service.ingestReading(0.7, 'sensor');
    assert.equal(r3.reading.leftOpenWarning, true);
    assert.equal(r3.reading.snapshot.notification.isAlert, true);

    // 4th open reading: does NOT repeat warning
    const r4 = service.ingestReading(0.8, 'sensor');
    assert.equal(r4.reading.leftOpenWarning, false);

    // 0 reading: closes door and clears warning
    const r5 = service.ingestReading(0, 'sensor');
    assert.equal(r5.reading.isOpen, false);
    assert.equal(r5.reading.transition, 'closed');
    assert.equal(r5.reading.snapshot.warningSent, false);
    assert.equal(r5.reading.snapshot.notification.isAlert, false);

    await service.shutdown();

    // Reload into a fresh service instance to verify JSON persistence
    const reloaded = new MailboxService({ store: createJsonStore(filePath) });
    await reloaded.init();
    const snapshot = reloaded.getSnapshot();
    assert.equal(snapshot.stats.totalReadings, 5);
    assert.equal(snapshot.stats.deliveriesCount, 1);
    assert.equal(snapshot.stats.warningsCount, 1);
    assert.ok(snapshot.logs.length >= 6);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('MailboxService deduplicates startMonitoring and resets cleanly', async () => {
  const service = new MailboxService();
  const first = service.startMonitoring({ intervalMs: 500 });
  assert.equal(first.ok, true);
  assert.equal(first.alreadyRunning, false);

  const second = service.startMonitoring({ intervalMs: 500 });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyRunning, true);

  const stopped = service.stopMonitoring();
  assert.equal(stopped.alreadyStopped, false);
  assert.equal(service.stopMonitoring().alreadyStopped, true);

  const reset = service.reset();
  assert.equal(reset.snapshot.isMonitoring, false);
  assert.equal(reset.snapshot.logs.length, 1);
  assert.equal(reset.snapshot.logs[0].message, 'Log reset');
  await service.shutdown();
});

test('HTTP API, static allowlist, webhook auth, and SSE stream work end-to-end', async () => {
  const { dir, filePath } = await makeTempDataFile();
  const { server, close } = await createAppServer({
    dataFile: filePath,
    apiKey: 'secret-mailbox-key',
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Static allowlist & blocking private files
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    assert.match(await indexRes.text(), /IoT Mailbox Simulator/);

    const privateRes = await fetch(`${baseUrl}/server.js`);
    assert.equal(privateRes.status, 404);

    // 2. Health check
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).status, 'ok');

    // 3. Invalid start interval returns 400
    const badStart = await fetch(`${baseUrl}/api/monitoring/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intervalMs: 50 }),
    });
    assert.equal(badStart.status, 400);

    // 4. Open SSE stream and verify snapshot + real-time reading event
    const sseReceived = [];
    const sseReq = http.get(`${baseUrl}/api/events`, (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        sseReceived.push(chunk);
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 60));

    // 5. Webhook auth check: missing key -> 401
    const unauth = await fetch(`${baseUrl}/api/readings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lightLevel: 0.65 }),
    });
    assert.equal(unauth.status, 401);

    // 6. Valid webhook ingestion -> 201 and SSE broadcast
    const created = await fetch(`${baseUrl}/api/readings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'secret-mailbox-key',
      },
      body: JSON.stringify({ lightLevel: 0.65, source: 'esp32-mailbox' }),
    });
    assert.equal(created.status, 201);
    const createdJson = await created.json();
    assert.equal(createdJson.reading.transition, 'opened');

    await new Promise((resolve) => setTimeout(resolve, 60));
    sseReq.destroy();

    const fullSse = sseReceived.join('');
    assert.match(fullSse, /event: snapshot/);
    assert.match(fullSse, /event: reading/);
    assert.match(fullSse, /esp32-mailbox/);

    // 7. Reset endpoint clears persisted state
    const resetRes = await fetch(`${baseUrl}/api/reset`, { method: 'POST' });
    assert.equal(resetRes.status, 200);
    const resetJson = await resetRes.json();
    assert.equal(resetJson.snapshot.stats.totalReadings, 0);
  } finally {
    await close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
