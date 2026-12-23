const DEFAULT_ACK_PATTERN = '^\\s*RECEIVED\\b';
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;

/** Active multi-part jobs by session id. */
const jobs = new Map();

function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

/** Queues a note to be appended to the next part of a running batch. Returns false when there is none. */
export function addSteering(sessionId, note) {
  const job = jobs.get(sessionId);
  if (!job || !job.steeringEnabled) return false;
  job.notes.push(String(note));
  return true;
}

/** Registers a job run by an adapter that batches by itself, so dashboard steering still reaches it. */
export function trackJob(sessionId, steeringEnabled) {
  if (jobs.has(sessionId)) return { takeNotes: () => [], progress() {}, done() {} };
  const job = { notes: [], steeringEnabled, current: 0, total: 1, startedAt: new Date().toISOString() };
  jobs.set(sessionId, job);
  return {
    takeNotes: () => job.notes.splice(0),
    progress: (index, total) => { job.current = index; job.total = total; },
    done: () => jobs.delete(sessionId),
  };
}

export function listJobs() {
  return [...jobs.entries()].map(([sessionId, job]) => ({
    sessionId,
    part: job.current + 1,
    totalParts: job.total,
    steeringEnabled: job.steeringEnabled,
    startedAt: job.startedAt,
  }));
}

/**
 * Sends `parts` one after another through `ask(text, index, total)`.
 * Every intermediate part must be acknowledged; the last answer is returned.
 * `options.enabled` controls steering only: with it off, parts are still sent separately.
 */
export async function runBatch(sessionId, parts, ask, options = {}) {
  if (parts.length <= 1) return ask(parts[0] ?? '', 0, 1);
  if (jobs.has(sessionId)) throw httpError(HTTP_CONFLICT, 'A batch is already running for this session', 'batch_in_progress');

  const acknowledgement = new RegExp(options.ackPattern ?? DEFAULT_ACK_PATTERN, 'i');
  const job = { notes: [], steeringEnabled: Boolean(options.enabled), current: 0, total: parts.length, startedAt: new Date().toISOString() };
  jobs.set(sessionId, job);

  try {
    let answer = '';
    for (let index = 0; index < parts.length; index += 1) {
      job.current = index;
      const notes = job.notes.splice(0).map((note) => `Additional user instruction: ${note}`);
      const text = notes.length ? `${parts[index]}\n${notes.join('\n')}` : parts[index];
      answer = await ask(text, index, parts.length);
      const isIntermediate = index < parts.length - 1;
      if (isIntermediate && !acknowledgement.test(answer)) {
        throw httpError(HTTP_BAD_GATEWAY, `Provider did not acknowledge part ${index + 1} of ${parts.length}`, 'chunk_not_acknowledged');
      }
    }
    return answer;
  } finally {
    jobs.delete(sessionId);
  }
}
