import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESTART_EXIT_CODE } from './restart.js';

const SOURCE_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(SOURCE_DIR, 'server.js');
const RESTART_DELAY_MS = 500;

let child = null;
let stopping = false;

function log(message) {
  console.log(`[${new Date().toISOString()}] [supervisor] ${message}`);
}

function startServer() {
  child = spawn(process.execPath, [SERVER_ENTRY], {
    stdio: 'inherit',
    env: { ...process.env, SUPERVISED: '1' },
  });
  child.on('error', (error) => {
    console.error(`[supervisor] could not start server: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    child = null;
    if (!stopping && code === RESTART_EXIT_CODE) {
      log('restarting after dashboard request');
      setTimeout(startServer, RESTART_DELAY_MS);
      return;
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
}

function stop(signal) {
  stopping = true;
  if (!child) process.exit(0);
  if (process.platform !== 'win32' || signal !== 'SIGINT') child.kill(signal);
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
startServer();
