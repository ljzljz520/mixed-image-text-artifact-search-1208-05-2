// npm test：先跑引擎级验收（批次 1/2/31/32/33、隔离、无图不阻塞、8 万性能），
// 再启动真实 HTTP 服务做端到端校验（JSON 序列化、worker 回填、SSE、并发健康检查）。
import http from 'node:http';
import { runChecks, formatReport, SCORE_TOLERANCE } from '../lib/selftest.mjs';
import { createApp } from '../lib/server.mjs';
import { buildDemoSeats } from '../lib/samples.mjs';

const results = [];
function check(name, pass, detail = '') {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitBatch(base, batchId, timeoutMs = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const res = await fetch(`${base}/api/batches/${batchId}`);
    const view = await res.json();
    if (view.done) return view;
    await sleep(100);
  }
  throw new Error(`批次 ${batchId} 轮询超时`);
}

async function main() {
  const engineReport = await runChecks();
  console.log(formatReport(engineReport));
  const engineOk = engineReport.ok;

  const server = createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  console.log(`\n── HTTP 端到端校验（${base}）──`);

  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    check('GET /api/health 返回引擎状态', health.ok && health.corpusSize === 48 && health.deckSize === 33,
      `corpus=${health.corpusSize} deck=${health.deckSize} workers=${health.workerPool}`);

    const deckResp = await (await fetch(`${base}/api/samples/deck`)).json();
    const deck = deckResp.seats;
    check('GET /api/samples/deck 返回 33 席完整样本（含图片 base64）',
      deck.length === 33 && deck.filter((s) => s.image?.base64).length === 27,
      `seats=${deck.length} imageSeats=${deck.filter((s) => s.image?.base64).length}`);

    const qRes = await fetch(`${base}/api/query`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'text', text: '青花缠枝莲纹瓷瓶' }),
    });
    const q = await qRes.json();
    check('POST /api/query 文字独查返回榜单且榜首为 C01',
      q.status === 'done' && q.ranking?.[0]?.itemId === 'C01', `top=${q.ranking?.[0]?.itemId} score=${q.score?.toFixed(4)}`);

    // 四类同排演示批次
    const demo = buildDemoSeats();
    const demoCreate = await (await fetch(`${base}/api/batches`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seats: demo }),
    })).json();
    check('POST /api/batches 创建四类同排演示批次', demoCreate.batchId && demoCreate.batch.seats.length === 6,
      `batchId=${demoCreate.batchId}`);
    const demoView = await waitBatch(base, demoCreate.batchId);
    const byId = Object.fromEntries(demoView.seats.map((s) => [s.sid, s]));
    const noImg1 = byId['demo-noimg-1'];
    const noImg2 = byId['demo-noimg-2'];
    check('无图席不出相似榜且状态为 no_image',
      noImg1?.status === 'no_image' && noImg1.result?.ranking === null && noImg1.result?.score === null &&
      noImg2?.status === 'no_image' && noImg2.result?.ranking === null,
      `noimg1=${noImg1?.status} noimg2=${noImg2?.status}`);
    const blank = byId['demo-blank-1'];
    check('空白照片席正常出榜且被识别为空白帧（按独查参照评分）',
      blank?.status === 'done' && blank.result?.blank?.blank === true && Array.isArray(blank.result?.ranking) && blank.result.ranking.length === 48,
      `blankStats=${JSON.stringify(blank?.result?.blank)} top=${blank?.result?.ranking?.[0]?.itemId}`);
    check('内容图席榜首命中源藏品（C01 / C04）',
      byId['demo-photo-1']?.result?.ranking?.[0]?.itemId === 'C01' &&
      byId['demo-photo-2']?.result?.ranking?.[0]?.itemId === 'C04',
      `p1=${byId['demo-photo-1']?.result?.ranking?.[0]?.itemId} p2=${byId['demo-photo-2']?.result?.ranking?.[0]?.itemId}`);
    check('文字席榜首命中 C01', byId['demo-text-1']?.result?.ranking?.[0]?.itemId === 'C01',
      `top=${byId['demo-text-1']?.result?.ranking?.[0]?.itemId}`);

    // HTTP 全量 33 席：批次分数 vs 逐件 HTTP 独查参考
    const refs = new Map();
    for (const seat of deck) {
      const r = await (await fetch(`${base}/api/query`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(seat),
      })).json();
      refs.set(seat.sampleId, r);
    }
    const fullCreate = await (await fetch(`${base}/api/batches`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seats: deck }),
    })).json();
    const fullView = await waitBatch(base, fullCreate.batchId, 120000);
    let httpMaxErr = 0;
    for (const seatView of fullView.seats) {
      const ref = refs.get(seatView.sampleId);
      const br = new Map(seatView.result.ranking.map((r) => [r.itemId, r.score]));
      for (const [itemId, refScore] of new Map(ref.ranking.map((r) => [r.itemId, r.score]))) {
        httpMaxErr = Math.max(httpMaxErr, Math.abs(br.get(itemId) - refScore));
      }
    }
    check(`HTTP 33 席批次分数相对逐件独查最大误差 ≤ ${SCORE_TOLERANCE}`, httpMaxErr <= SCORE_TOLERANCE,
      `maxError=${httpMaxErr.toExponential(3)}`);

    // 无图席不阻塞：重图批次 + 并发健康检查
    const heavy = new Uint8Array(1600 * 1200 * 4);
    let lcg = 7;
    for (let i = 0; i < heavy.length; i += 4) {
      lcg = (Math.imul(lcg, 1664525) + 1013904223) >>> 0;
      heavy[i] = lcg & 255; heavy[i + 1] = (lcg >>> 8) & 255; heavy[i + 2] = (lcg >>> 16) & 255; heavy[i + 3] = 255;
    }
    const heavyPayload = {
      seats: [
        { id: 'block-noimg', type: 'no-image', label: '阻塞测试无图席' },
        { id: 'block-heavy', type: 'image', label: '1600x1200 重图席', image: { w: 1600, h: 1200, data: Buffer.from(heavy).toString('base64') } },
      ],
    };
    const createT0 = Date.now();
    const heavyCreate = await (await fetch(`${base}/api/batches`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(heavyPayload),
    })).json();
    const createMs = Date.now() - createT0;
    const immediateNoImg = heavyCreate.batch.seats[0];
    check('重图批次创建响应中无图席已即时终态',
      immediateNoImg.status === 'no_image' && immediateNoImg.result?.ranking === null,
      `createMs=${createMs} noimgStatus=${immediateNoImg.status}`);

    const healthLatencies = [];
    const healthProbes = Array.from({ length: 6 }, async (_, i) => {
      const t = Date.now();
      const h = await (await fetch(`${base}/api/health`)).json();
      healthLatencies.push(Date.now() - t);
      return h.ok;
    });
    const probesOk = (await Promise.all(healthProbes)).every(Boolean);
    check('重图处理期间 /api/health 仍快速响应（事件循环未被阻塞）',
      probesOk && Math.max(...healthLatencies) < 3000, `latencies=[${healthLatencies.join(',')}]ms`);

    const heavyView = await waitBatch(base, heavyCreate.batchId, 60000);
    const heavySeat = heavyView.seats.find((s) => s.sid === 'block-heavy');
    check('重图席最终完成并出榜', heavySeat?.status === 'done' && heavySeat.result?.ranking?.length === 48,
      `status=${heavySeat?.status} score=${heavySeat?.result?.score?.toFixed(4)}`);

    // SSE 冒烟：连接事件流应立即收到 snapshot
    const sseBatch = await (await fetch(`${base}/api/batches`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seats: [{ type: 'text', text: '白玉谷纹璧' }] }),
    })).json();
    const sseRes = await fetch(`${base}/api/batches/${sseBatch.batchId}/events`);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let chunk = '';
    const sseT0 = Date.now();
    while (!chunk.includes('event: snapshot') && Date.now() - sseT0 < 5000) {
      const { value, done } = await reader.read();
      if (done) break;
      chunk += decoder.decode(value, { stream: true });
    }
    await reader.cancel().catch(() => {});
    check('SSE 事件流可连接并推送 snapshot', chunk.includes('event: snapshot') && chunk.includes('"seats"'),
      `bytes=${chunk.length}`);

    // 静态窗页面
    const page = await fetch(`${base}/`);
    const html = await page.text();
    check('检索窗首页与静态资源可访问', page.status === 200 && html.includes('藏品检索窗'), `htmlBytes=${html.length}`);
    const js = await fetch(`${base}/app.js`);
    check('前端 app.js 可访问', js.status === 200, `status=${js.status}`);

    // ── 取景缺失核查 / 补拍派工 HTTP 端到端 ──
    const sample = await (await fetch(`${base}/api/samples/inspection`)).json();
    check('GET /api/samples/inspection 返回器物目录与四视角样片',
      Array.isArray(sample.items) && sample.items.length > 0 && sample.evidence.length === sample.items.length * 4,
      `items=${sample.items?.length} evidence=${sample.evidence?.length}`);

    // 先把整套样本灌入 → 全部应收视角交齐、工单关闭
    const seeded = await (await fetch(`${base}/api/inspection/seat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ evidence: sample.evidence }),
    })).json();
    check('POST /api/inspection/seat 灌入整套样本后全部视角已交齐',
      seeded.results?.every((r) => r.ok) && seeded.board.orders.every((o) => o.status === 'closed'),
      `ok=${seeded.results?.filter((r) => r.ok).length}/${seeded.results?.length} openOrders=${seeded.board.orders.filter((o) => o.status === 'open').length}`);

    // 撤回甲馆 C01 正面 → 只对正面建工单
    const target = sample.items.find((it) => it.museum === '甲馆' && it.itemId === 'C01');
    const frontEv = sample.evidence.find((e) => e.museum === target.museum && e.itemId === target.itemId && e.view === 'front');
    const boardBefore = await (await fetch(`${base}/api/inspection/board`)).json();
    const wd = await (await fetch(`${base}/api/inspection/withdraw`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ museum: target.museum, itemId: target.itemId, evidenceId: frontEv.evidenceId }),
    })).json();
    const itemAfter = wd.item;
    const frontAfter = itemAfter.views.find((v) => v.view === 'front');
    check('撤件后仅正面缺面概率过线、仅正面进工单',
      frontAfter.status === 'withdrawn' && frontAfter.missingProb >= boardBefore.threshold
        && itemAfter.order?.views?.every((v) => v.view === 'front'),
      `front=${frontAfter.status} prob=${frontAfter.missingProb} order=${JSON.stringify(itemAfter.order?.views?.map((v) => v.view))}`);

    // 撤件隔离：邻馆同号件（乙馆 C01）不受影响
    const neighbor = sample.items.find((it) => it.itemId === 'C01' && it.museum === '乙馆');
    const neighborResp = await (await fetch(`${base}/api/inspection/items/${encodeURIComponent(neighbor.museum)}/${encodeURIComponent(neighbor.itemId)}`)).json();
    check('邻馆同号件的正面保持已交齐（撤件不串馆）',
      neighborResp.item.views.find((v) => v.view === 'front').status === 'covered',
      `neighbor=${neighbor.museum}/${neighbor.itemId} front=${neighborResp.item.views.find((v) => v.view === 'front').status}`);
  } finally {
    await server.manager.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }

  const httpOk = results.every((r) => r.pass);
  console.log('\n───────────────────────────────────────────────');
  console.log(`引擎验收：${engineOk ? 'PASS' : 'FAIL'}（最大误差 ${engineReport.maxScoreError}，8万特征 ${engineReport.performance.extraction.wallMs}ms）`);
  console.log(`HTTP 端到端：${httpOk ? 'PASS' : 'FAIL'}（${results.filter((r) => r.pass).length}/${results.length}）`);
  const failed = results.filter((r) => !r.pass);
  if (failed.length) console.log('失败项：\n' + failed.map((r) => ` - ${r.name} ${r.detail}`).join('\n'));
  process.exit(engineOk && httpOk ? 0 : 1);
}

main().catch((err) => {
  console.error('验证脚本异常：', err);
  process.exit(2);
});
