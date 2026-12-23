/** Exit code the server uses to ask the supervisor to start it again. 75 is EX_TEMPFAIL. */
export const RESTART_EXIT_CODE = 75;

const RESTART_DELAY_MS = 150;

export function isSupervised(env = process.env) {
  return env.SUPERVISED === '1';
}

/** Schedules process.exit(75) when a supervisor is listening. Injectable for tests. */
export function planRestart({ env = process.env, exit = (code) => process.exit(code), delayMs = RESTART_DELAY_MS } = {}) {
  if (!isSupervised(env)) {
    return { ok: true, restart: false, detail: 'Restart only works when started with npm start (the supervisor). Exit this process and run npm start again to apply a port or host change.' };
  }
  setTimeout(() => exit(RESTART_EXIT_CODE), delayMs);
  return { ok: true, restart: true, detail: 'Server is restarting to apply host/port changes.' };
}
