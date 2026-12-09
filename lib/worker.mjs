import { parentPort } from 'node:worker_threads';
import { querySeat } from './engine.mjs';

parentPort.on('message', (msg) => {
  const { id, task } = msg;
  try {
    if (task?.kind === 'query') {
      const result = querySeat(task.seat);
      parentPort.postMessage({ id, ok: true, result });
    } else {
      parentPort.postMessage({ id, ok: false, error: `未知任务类型：${task?.kind}` });
    }
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err instanceof Error ? err.stack || err.message : String(err) });
  }
});
