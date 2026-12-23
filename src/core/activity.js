const DEFAULT_CAPACITY = 200;

/** In-memory ring buffer of request metadata for the dashboard. Never stores prompts or answers. */
export class ActivityLog {
  #entries = [];

  constructor(capacity = DEFAULT_CAPACITY) {
    this.capacity = capacity;
  }

  add(entry) {
    this.#entries.push({ time: new Date().toISOString(), ...entry });
    if (this.#entries.length > this.capacity) this.#entries.shift();
  }

  recent(limit = 50) {
    return this.#entries.slice(-limit).reverse();
  }
}
