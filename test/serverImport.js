import path from 'node:path';
import { fileURLToPath } from 'node:url';
export { createAppServer } from '../src/server.js';
export const ROOT_DIR_FOR_TESTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
