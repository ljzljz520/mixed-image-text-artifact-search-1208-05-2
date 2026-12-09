import { Worker } from 'node:worker_threads';

let messageSeq = 0;

/**
 * Fixed-size worker pool. Every job carries its own identity and results are
 * routed back by message id — completion order never determines seat ownership.
 */
export class WorkerPool {
  constructor(size = 2, workerFile) {
    this.size = Math.max(1, size);
    this.workerFile = workerFile;
    this.slots = [];
    this.queue = [];
    this.pending = new Map();
    this.busy = 0;
    this.closed = false;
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
          this.busy = Math.max(0, this.busy - 1);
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

  run(task, options = {}) {
    return new Promise((resolve, reject) => {
      const id = ++messageSeq;
      this.queue.push({ id, task, resolve, reject, onStart: options.onStart ?? null, transfer: options.transfer ?? [] });
      this.#pump();
    });
  }

  #pump() {
    while (!this.closed && this.busy < this.size && this.queue.length > 0) {
      const slot = this.slots.find((s) => !s.busy);
      if (!slot) break;
      const job = this.queue.shift();
      slot.busy = true;
      this.busy += 1;
      this.pending.set(job.id, { ...job, slot });
      job.onStart?.();
      slot.worker.postMessage({ id: job.id, task: job.task }, job.transfer);
    }
  }

  #onMessage(slot, msg) {
    const job = this.pending.get(msg.id);
    if (!job) return;
    this.pending.delete(msg.id);
    slot.busy = false;
    this.busy = Math.max(0, this.busy - 1);
    if (msg.ok) job.resolve(msg.result);
    else job.reject(new Error(msg.error || 'worker 任务失败'));
    this.#pump();
  }

  async terminate() {
    this.closed = true;
    this.queue.length = 0;
    for (const job of this.pending.values()) job.reject(new Error('worker 池已关闭'));
    this.pending.clear();
    await Promise.all(this.slots.map((s) => s.worker.terminate().catch(() => {})));
    this.slots.length = 0;
  }
}
