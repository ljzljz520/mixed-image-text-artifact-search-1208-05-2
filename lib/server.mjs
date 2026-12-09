import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { BatchManager, batchView } from './batch.mjs';
import { querySeat, getCorpusIndex } from './engine.mjs';
import { buildStandardDeck, buildDemoSeats } from './samples.mjs';
import { runChecks } from './selftest.mjs';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(LIB_DIR, '..', 'public');
const MAX_BODY = 64 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体超过 64MB 限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    sendJSON(res, 403, { error: '禁止访问' });
    return;
  }
  try {
    const data = await readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'content-length': data.length,
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(data);
  } catch {
    sendJSON(res, 404, { error: `资源不存在：${pathname}` });
  }
}

export function createApp() {
  const manager = new BatchManager({ poolSize: 2 });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJSON(res, 200, {
          ok: true,
          app: 'collection-retrieval-window',
          time: Date.now(),
          workerPool: 2,
          corpusSize: getCorpusIndex().length,
          deckSize: buildStandardDeck().length,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/corpus') {
        const items = getCorpusIndex().map((it) => ({
          id: it.id, name: it.name, dynasty: it.dynasty, category: it.category,
          form: it.form, formLabel: it.formLabel, paletteLabel: it.paletteLabel,
          motifLabel: it.motifLabel, text: it.text, queryText: it.queryText,
          imageUrl: `/api/items/${it.id}/image`,
        }));
        sendJSON(res, 200, { items });
        return;
      }

      const itemImageMatch = pathname.match(/^\/api\/items\/([^/]+)\/image$/);
      if (req.method === 'GET' && itemImageMatch) {
        const item = getCorpusIndex().find((it) => it.id === itemImageMatch[1]);
        if (!item) { sendJSON(res, 404, { error: '藏品不存在' }); return; }
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': item.png.length, 'cache-control': 'public, max-age=3600' });
        res.end(item.png);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/samples/deck') {
        sendJSON(res, 200, { seats: buildStandardDeck() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/samples/demo') {
        sendJSON(res, 200, { seats: buildDemoSeats() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/query') {
        const raw = await readBody(req);
        const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        const seat = body.seat ?? body;
        sendJSON(res, 200, querySeat(seat));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/batches') {
        const raw = await readBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}');
        const seats = body.seats;
        if (!Array.isArray(seats)) throw new Error('请求体需要 { seats: [...] }');
        const batch = manager.create(seats);
        sendJSON(res, 201, { batchId: batch.id, batch: batchView(batch) });
        return;
      }

      const batchMatch = pathname.match(/^\/api\/batches\/([^/]+)(\/events)?$/);
      if (req.method === 'GET' && batchMatch) {
        const batchId = batchMatch[1];
        const batch = manager.get(batchId);
        if (!batch) { sendJSON(res, 404, { error: '批次不存在或已过期' }); return; }

        if (batchMatch[2] === '/events') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });
          res.write('retry: 1000\n\n');
          res.write(`event: snapshot\ndata: ${JSON.stringify({ kind: 'snapshot', batch: batchView(batch) })}\n\n`);
          const listener = (event) => {
            res.write(`event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
            if (event.kind === 'batch') {
              clearInterval(heartbeat);
              res.end();
            }
          };
          const unsubscribe = manager.subscribe(batchId, listener);
          const heartbeat = setInterval(() => {
            try { res.write(': ping\n\n'); } catch { /* noop */ }
          }, 15000);
          req.on('close', () => {
            clearInterval(heartbeat);
            unsubscribe?.();
          });
          return;
        }

        sendJSON(res, 200, batchView(batch));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/selftest') {
        const report = await runChecks();
        sendJSON(res, 200, report);
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJSON(res, 404, { error: `未知接口：${req.method} ${pathname}` });
        return;
      }

      await serveStatic(req, res, pathname);
    } catch (err) {
      if (!res.headersSent) sendJSON(res, 400, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    }
  });

  server.manager = manager;
  return server;
}
