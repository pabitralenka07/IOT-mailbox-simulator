'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { createJsonStore } = require('./backend/storage');
const { MailboxService } = require('./backend/mailbox-service');

const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const DEFAULT_HOST = process.env.HOST || '127.0.0.1';
const DEFAULT_DATA_FILE = path.join(__dirname, 'data', 'mailbox-state.json');
const MAX_BODY_BYTES = 16 * 1024;
const SSE_HEARTBEAT_MS = 15000;

/**
 * Strict static-file allowlist so internal server files, tests, and persisted
 * JSON data can never be exposed via path traversal.
 */
const STATIC_FILES = new Map([
  ['/', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', contentType: 'text/css; charset=utf-8' }],
  ['/iot-mailbox.js', { file: 'iot-mailbox.js', contentType: 'application/javascript; charset=utf-8' }],
  ['/app.js', { file: 'app.js', contentType: 'application/javascript; charset=utf-8' }],
]);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        const err = new Error('Request payload exceeds 16 KB limit.');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object.');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Malformed JSON request body.');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function isAuthorizedApiKey(providedKey, expectedKey) {
  if (!expectedKey) return true;
  if (typeof providedKey !== 'string' || !providedKey) return false;

  const providedBuf = Buffer.from(providedKey, 'utf8');
  const expectedBuf = Buffer.from(expectedKey, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function writeSseEvent(res, eventName, data) {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

/**
 * Create an initialized HTTP + SSE server instance.
 * Separated from listening so integration tests can bind ephemeral ports.
 *
 * @param {{ dataFile?: string, apiKey?: string }} [options]
 */
async function createAppServer(options = {}) {
  const dataFile = options.dataFile || DEFAULT_DATA_FILE;
  const apiKey = options.apiKey !== undefined ? options.apiKey : (process.env.MAILBOX_API_KEY || '');
  const rootDir = __dirname;

  const store = createJsonStore(dataFile);
  const service = new MailboxService({ store });
  await service.init();

  const sseClients = new Set();

  const onDomainEvent = ({ type, payload }) => {
    for (const client of sseClients) {
      if (!client.writableEnded) {
        writeSseEvent(client, type, payload);
      }
    }
  };
  service.on('event', onDomainEvent);

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      if (!client.writableEnded) {
        client.write(': ping\n\n');
      }
    }
  }, SSE_HEARTBEAT_MS);
  heartbeatTimer.unref();

  const server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname } = requestUrl;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // Static assets (GET/HEAD only)
      if ((method === 'GET' || method === 'HEAD') && STATIC_FILES.has(pathname)) {
        const asset = STATIC_FILES.get(pathname);
        const fullPath = path.join(rootDir, asset.file);
        const content = await fs.readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': asset.contentType,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(method === 'HEAD' ? undefined : content);
        return;
      }

      // API: Health check
      if (pathname === '/api/health') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed' });
          return;
        }
        sendJson(res, 200, {
          status: 'ok',
          uptimeSeconds: Math.floor(process.uptime()),
          sseClients: sseClients.size,
        });
        return;
      }

      // API: Current state snapshot
      if (pathname === '/api/state') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed' });
          return;
        }
        sendJson(res, 200, { snapshot: service.getSnapshot() });
        return;
      }

      // API: Real-time Server-Sent Events stream
      if (pathname === '/api/events') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed' });
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        sseClients.add(res);
        writeSseEvent(res, 'snapshot', { snapshot: service.getSnapshot() });

        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      // API: Start monitoring
      if (pathname === '/api/monitoring/start') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' });
          return;
        }
        const body = await readJsonBody(req);
        const result = service.startMonitoring({
          intervalMs: body.intervalMs,
          simulateLeftOpen: body.simulateLeftOpen,
        });
        if (!result.ok) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        sendJson(res, 200, {
          alreadyRunning: result.alreadyRunning,
          snapshot: result.snapshot,
        });
        return;
      }

      // API: Stop monitoring
      if (pathname === '/api/monitoring/stop') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' });
          return;
        }
        const result = service.stopMonitoring();
        sendJson(res, 200, {
          alreadyStopped: result.alreadyStopped,
          snapshot: result.snapshot,
        });
        return;
      }

      // API: Toggle simulation mode
      if (pathname === '/api/simulation') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.simulateLeftOpen !== 'boolean') {
          sendJson(res, 400, { error: '`simulateLeftOpen` must be a boolean.' });
          return;
        }
        const result = service.setSimulationMode(body.simulateLeftOpen);
        sendJson(res, 200, { snapshot: result.snapshot });
        return;
      }

      // API: Reset simulator & clear persisted logs
      if (pathname === '/api/reset') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' });
          return;
        }
        const result = service.reset();
        sendJson(res, 200, { snapshot: result.snapshot });
        return;
      }

      // API: External IoT sensor / webhook ingestion
      if (pathname === '/api/readings') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' });
          return;
        }
        if (!isAuthorizedApiKey(req.headers['x-api-key'], apiKey)) {
          sendJson(res, 401, { error: 'Invalid or missing x-api-key header.' });
          return;
        }
        const body = await readJsonBody(req);
        const source =
          typeof body.source === 'string' && body.source.trim()
            ? body.source.trim().slice(0, 40)
            : 'webhook';
        const result = service.ingestReading(body.lightLevel, source);
        if (!result.accepted) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        sendJson(res, 201, { reading: result.reading });
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (error) {
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      const message =
        statusCode === 500 ? 'Internal Server Error' : (error.message || 'Bad Request');
      if (statusCode === 500) {
        console.error('[server] Unexpected request error:', error);
      }
      if (!res.headersSent) {
        sendJson(res, statusCode, { error: message });
      } else {
        res.end();
      }
    }
  });

  async function close() {
    clearInterval(heartbeatTimer);
    service.off('event', onDomainEvent);
    for (const client of sseClients) {
      client.end();
    }
    sseClients.clear();
    await service.shutdown();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, service, close };
}

async function startCliServer() {
  const { server, close } = await createAppServer();

  server.listen(DEFAULT_PORT, DEFAULT_HOST, () => {
    console.log(`IoT Mailbox server listening on http://${DEFAULT_HOST}:${DEFAULT_PORT}`);
  });

  const handleShutdown = async (signal) => {
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    await close();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    handleShutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    handleShutdown('SIGTERM');
  });
}

if (require.main === module) {
  startCliServer().catch((error) => {
    console.error('[server] Fatal startup error:', error);
    process.exit(1);
  });
}

module.exports = { createAppServer };
