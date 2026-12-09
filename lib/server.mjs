import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { BatchManager, batchView } from './batch.mjs';
import { querySeat, getCorpusIndex } from './engine.mjs';
import { buildStandardDeck, buildDemoSeats, buildInspectionSample, buildDispatchStressSamples } from './samples.mjs';
import { runChecks } from './selftest.mjs';
import { InspectionService } from './inspect-service.mjs';
import { MISSING_THRESHOLD } from './inspection.mjs';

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
  const inspection = new InspectionService({ poolSize: 4 });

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

      if (req.method === 'GET' && pathname === '/api/samples/inspection') {
        await inspection.ready();
        const sample = buildInspectionSample();
        sendJSON(res, 200, { items: sample.items, evidence: sample.evidence, threshold: MISSING_THRESHOLD });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/samples/dispatch-stress') {
        sendJSON(res, 200, buildDispatchStressSamples());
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

      // ── 取景缺失核查 / 补拍派工 ───────────────────────────
      if (req.method === 'GET' && pathname === '/api/inspection/board') {
        await inspection.ready();
        sendJSON(res, 200, {
          ...inspection.boardView(),
          threshold: MISSING_THRESHOLD,
          poolSize: inspection.poolSize,
          warmMs: inspection.warmMs,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/inspection/catalog') {
        await inspection.ready();
        sendJSON(res, 200, { items: inspection.catalog(), threshold: MISSING_THRESHOLD });
        return;
      }

      const itemMatch = pathname.match(/^\/api\/inspection\/items\/([^/]+)\/([^/]+)$/);
      if (req.method === 'GET' && itemMatch) {
        await inspection.ready();
        const view = inspection.itemView(decodeURIComponent(itemMatch[1]), decodeURIComponent(itemMatch[2]));
        if (!view) { sendJSON(res, 404, { error: '器物不存在' }); return; }
        sendJSON(res, 200, { item: view, threshold: MISSING_THRESHOLD });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/inspection/seat') {
        const raw = await readBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}');
        const evidence = body.evidence ?? body.evidences;
        if (!Array.isArray(evidence)) throw new Error('请求体需要 { evidence: [...] }');
        await inspection.ready();
        const t0 = Date.now();
        const results = await inspection.inspectSeat(evidence);
        const elapsedMs = Date.now() - t0;
        sendJSON(res, 200, { results, elapsedMs, board: inspection.boardView() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/inspection/withdraw') {
        const raw = await readBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}');
        const ok = inspection.withdraw({
          museum: body.museum, itemId: body.itemId, evidenceId: body.evidenceId,
        });
        if (!ok) { sendJSON(res, 404, { error: '撤件目标不存在（仅限本馆本件）' }); return; }
        const view = inspection.itemView(body.museum, body.itemId);
        sendJSON(res, 200, { ok: true, item: view });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/inspection/review') {
        const raw = await readBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}');
        await inspection.ready();
        const result = await inspection.review({
          museum: body.museum, itemId: body.itemId, evidence: body.evidence,
        });
        sendJSON(res, 200, result);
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
  server.inspection = inspection;
  return server;
}
