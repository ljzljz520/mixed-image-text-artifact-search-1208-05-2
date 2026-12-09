import { randomUUID } from 'node:crypto';
import { WorkerPool } from './pool.mjs';
import { querySeat } from './engine.mjs';

const TERMINAL = new Set(['done', 'no_image', 'error']);

export function normalizeSeat(raw, index, batchId) {
  if (!raw || typeof raw !== 'object') throw new Error(`第 ${index + 1} 席不是有效请求对象`);
  const type = raw.type;
  if (!['no-image', 'image', 'blank', 'text'].includes(type)) {
    throw new Error(`第 ${index + 1} 席类型无效：${String(type)}（应为 no-image/image/blank/text）`);
  }
  return {
    sid: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `${batchId}-s${index}`,
    index,
    type,
    sampleId: raw.sampleId ?? null,
    kind: raw.kind ?? null,
    label: raw.label ?? null,
    text: typeof raw.text === 'string' ? raw.text : '',
    image: raw.image ?? null,
    imageName: raw.imageName ?? null,
    status: 'queued',
    result: null,
    error: null,
    startedAt: null,
    finishedAt: null,
  };
}

export function seatView(seat) {
  return {
    sid: seat.sid,
    index: seat.index,
    type: seat.type,
    kind: seat.kind,
    sampleId: seat.sampleId,
    label: seat.label,
    imageName: seat.imageName,
    text: seat.type === 'text' ? seat.text : undefined,
    hasImage: seat.type === 'image' || seat.type === 'blank' ? Boolean(seat.image) : undefined,
    status: seat.status,
    error: seat.error,
    startedAt: seat.startedAt,
    finishedAt: seat.finishedAt,
    result: seat.result,
  };
}

export function batchView(batch) {
  return {
    id: batch.id,
    createdAt: batch.createdAt,
    finishedAt: batch.finishedAt,
    done: batch.done,
    total: batch.seats.length,
    seats: batch.seats.map(seatView),
  };
}

export class BatchManager {
  constructor(options = {}) {
    this.pool = new WorkerPool(options.poolSize ?? 2, options.workerFile ?? new URL('./worker.mjs', import.meta.url));
    this.batches = new Map();
  }

  create(rawSeats) {
    if (!Array.isArray(rawSeats) || rawSeats.length === 0) throw new Error('批次至少包含 1 个席位');
    if (rawSeats.length > 500) throw new Error('单批最多 500 席');
    const batchId = `b${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const batch = {
      id: batchId,
      createdAt: Date.now(),
      finishedAt: null,
      done: false,
      seats: rawSeats.map((raw, i) => normalizeSeat(raw, i, batchId)),
      listeners: new Set(),
    };
    this.batches.set(batchId, batch);
    if (this.batches.size > 64) {
      const oldest = this.batches.keys().next().value;
      if (oldest !== batchId) this.batches.delete(oldest);
    }

    for (const seat of batch.seats) {
      if (seat.type === 'no-image') {
        // 无图席在入批瞬间即给出终态，绝不进入 worker 队列、不等待任何图像任务。
        seat.status = 'no_image';
        seat.finishedAt = Date.now();
        seat.result = querySeat(seat);
        this.#emit(batch, { kind: 'seat', seat: seatView(seat) });
        continue;
      }
      this.pool
        .run(
          { kind: 'query', seat },
          {
            onStart: () => {
              seat.status = 'processing';
              seat.startedAt = Date.now();
              this.#emit(batch, { kind: 'seat', seat: seatView(seat) });
            },
          },
        )
        .then((result) => {
          seat.status = 'done';
          seat.finishedAt = Date.now();
          seat.result = result;
          this.#emit(batch, { kind: 'seat', seat: seatView(seat) });
          this.#checkDone(batch);
        })
        .catch((err) => {
          seat.status = 'error';
          seat.finishedAt = Date.now();
          seat.error = err instanceof Error ? err.message : String(err);
          this.#emit(batch, { kind: 'seat', seat: seatView(seat) });
          this.#checkDone(batch);
        });
    }

    this.#checkDone(batch);
    return batch;
  }

  get(id) {
    return this.batches.get(id) ?? null;
  }

  subscribe(id, listener) {
    const batch = this.batches.get(id);
    if (!batch) return null;
    batch.listeners.add(listener);
    return () => batch.listeners.delete(listener);
  }

  whenDone(id, timeoutMs = 120000) {
    const batch = this.batches.get(id);
    if (!batch) return Promise.reject(new Error(`批次不存在：${id}`));
    if (batch.done) return Promise.resolve(batch);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(`批次 ${id} 等待超时`));
      }, timeoutMs);
      const unsubscribe = this.subscribe(id, (event) => {
        if (event.kind === 'batch') {
          clearTimeout(timer);
          unsubscribe();
          resolve(batch);
        }
      });
    });
  }

  #emit(batch, event) {
    for (const listener of batch.listeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者（如已关闭的 SSE）异常不影响批次推进
      }
    }
  }

  #checkDone(batch) {
    if (batch.done) return;
    if (batch.seats.every((s) => TERMINAL.has(s.status))) {
      batch.done = true;
      batch.finishedAt = Date.now();
      this.#emit(batch, { kind: 'batch', batch: batchView(batch) });
    }
  }

  async close() {
    await this.pool.terminate();
  }
}
