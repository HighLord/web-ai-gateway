import { ProviderError } from '../errors.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class QueueFullError extends ProviderError {
  constructor(maxQueueLength) {
    super('queue_full', `Request queue is full (maximum ${maxQueueLength} waiting requests)`);
  }
}

/**
 * Limits how many tasks run at once and spaces out their start times, so bursts of API calls
 * do not become bursts of provider traffic. (Ported from the Google AI proxy, generalised.)
 */
export class RequestLimiter {
  constructor({ maxConcurrent = 1, minIntervalMs = 0, maxQueueLength = 20 } = {}) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.maxQueueLength = Math.max(0, maxQueueLength);
    this.activeCount = 0;
    this.waiters = [];
    this.nextStartAt = 0;
  }

  get queued() {
    return this.waiters.length;
  }

  /** `priority: true` puts the task at the front of the waiting line (used for steering). */
  async run(task, { priority = false } = {}) {
    await this.#acquire(priority);
    try {
      await this.#waitForStartTime();
      return await task();
    } finally {
      this.#release();
    }
  }

  #acquire(priority) {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return Promise.resolve();
    }
    if (this.waiters.length >= this.maxQueueLength) return Promise.reject(new QueueFullError(this.maxQueueLength));
    return new Promise((resolve) => {
      if (priority) this.waiters.unshift(resolve);
      else this.waiters.push(resolve);
    });
  }

  #release() {
    const next = this.waiters.shift();
    // The slot is handed over directly, so activeCount stays unchanged.
    if (next) next();
    else this.activeCount -= 1;
  }

  async #waitForStartTime() {
    const now = Date.now();
    const startAt = Math.max(now, this.nextStartAt);
    // Reserve the next start time before sleeping so concurrent tasks stay spaced out.
    this.nextStartAt = startAt + this.minIntervalMs;
    if (startAt > now) await sleep(startAt - now);
  }
}

/** One limiter per provider, rebuilt when that provider's limits change. */
export class LimiterRegistry {
  #entries = new Map();

  forProvider(provider, limits = {}) {
    const signature = JSON.stringify(limits);
    const existing = this.#entries.get(provider);
    if (existing && existing.signature === signature) return existing.limiter;
    const limiter = new RequestLimiter(limits);
    this.#entries.set(provider, { signature, limiter });
    return limiter;
  }
}
