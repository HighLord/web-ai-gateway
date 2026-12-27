// The auto NID count: how many messages Google accepted before "Your session timed out".
import fs from 'node:fs';
import path from 'node:path';

export function readNidLimit(file) {
  try {
    const { limit } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isInteger(limit) && limit > 0 ? limit : null;
  } catch {
    return null; // nothing saved yet
  }
}

export function writeNidLimit(file, limit) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ limit, savedAt: new Date().toISOString() }));
  } catch (error) {
    console.error(`[COOKIE] Could not save the auto count: ${error.message}`);
  }
}

export function clearNidLimit(file) {
  fs.rmSync(file, { force: true });
}
