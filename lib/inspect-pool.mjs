import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';

/**
 * 每席默认切块大小。500 张的席切成 4 块，4 席共 16 块摊到 4 个 worker，既流水并行
 * 又避免小块消息往返过多；小于 125 张的席整席直发。块大小与判定结果无关。
 */
export const INSPECT_CHUNK = 125;

/**
 * 取景核查专用的 worker 池。每个 worker 常驻一份视角模板，逐席/逐批接收样片。
 * 池大小固定，任务按消息 id 归位，完成顺序不影响席位归属。
 *
 * 注意：该池只做“逐张图的视角判定”，状态机与工单仍由主线程串行维护，
 * 因而馆别隔离、阈值开关是确定的、不依赖线程完成顺序。
 */
export class InspectPool {
  constructor(size = 4, workerFile = new URL('./inspect-worker.mjs', import.meta.url)) {
    this.size = Math.max(1, size);
    this.workerFile = workerFile;
    this.slots = [];
    this.queue = [];
    this.pending = new Map();
    this.seq = 0;
    this.closed = false;
    this.warmMs = null;
    for (let i = 0; i < this.size; i++) this.#spawn();
  }

  #spawn() {
    const worker = new Worker(this.workerFile);
    const slot = { worker, busy: false };
    worker.on('message', (msg) => this.#onMessage(slot, msg));
    worker.on('error', (err) => {
      for (const [id, job] of this.pending) {
        if (job.slot === slot) {
          this.pending.delete(id);
          slot.busy = false;
          job.reject(err);
        }
      }
      this.#pump();
    });
    worker.on('exit', (code) => {
      if (this.closed) return;
      const idx = this.slots.indexOf(slot);
      if (idx >= 0) this.slots.splice(idx, 1);
      if (code !== 0) this.#spawn();
    });
    this.slots.push(slot);
  }

  /** 预热：让每个 worker 预先构建模板，避免首批请求承担构建耗时。 */
  async warm() {
    const t0 = performance.now();
    await Promise.all(this.slots.map(() => this.#submit({ kind: 'warm' }).catch(() => null)));
    this.warmMs = performance.now() - t0;
    return this.warmMs;
  }

  /**
   * 提交一整席样片，返回逐张判定结果（与输入顺序一一对应）。
   * 默认按固定小块切分并并行提交，使一席的样片分散到所有 worker：
   * 即使某个 worker 一时被外部负载占住，其余 worker 仍能接住剩下的块，
   * 不会让整席卡在单个 worker 上。块大小只影响消息往返，不影响判定结果。
   */
  async inspectSeat(evidences, chunkSize = INSPECT_CHUNK) {
    if (evidences.length === 0) return [];
    if (!(chunkSize > 0) || chunkSize >= evidences.length) {
      return this.#submit({ kind: 'inspect-seat', evidences });
    }
    const chunks = [];
    for (let i = 0; i < evidences.length; i += chunkSize) {
      chunks.push(evidences.slice(i, i + chunkSize));
    }
    const parts = await Promise.all(
      chunks.map((chunk) => this.#submit({ kind: 'inspect-seat', evidences: chunk })),
    );
    const out = [];
    for (const part of parts) out.push(...part);
    return out;
  }

  #submit(task) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.queue.push({ id, task, resolve, reject });
      this.#pump();
    });
  }

  #pump() {
    while (!this.closed && this.queue.length > 0) {
      const slot = this.slots.find((s) => !s.busy);
      if (!slot) break;
      const job = this.queue.shift();
      slot.busy = true;
      this.pending.set(job.id, { ...job, slot });
      slot.worker.postMessage({ id: job.id, task: job.task });
    }
  }

  #onMessage(slot, msg) {
    const job = this.pending.get(msg.id);
    if (!job) return;
    this.pending.delete(msg.id);
    slot.busy = false;
    if (msg.ok) job.resolve(msg.result);
    else job.reject(new Error(msg.error || 'worker 判定失败'));
    this.#pump();
  }

  async close() {
    this.closed = true;
    this.queue.length = 0;
    for (const job of this.pending.values()) job.reject(new Error('worker 池已关闭'));
    this.pending.clear();
    await Promise.all(this.slots.map((s) => s.worker.terminate().catch(() => {})));
    this.slots.length = 0;
  }
}
