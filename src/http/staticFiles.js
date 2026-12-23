import fs from 'node:fs';
import path from 'node:path';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
  'Cache-Control': 'no-cache',
};

/** Resolves `relativeFile` inside `rootDir`, or returns null if it would escape it. */
export function resolveInside(rootDir, relativeFile) {
  const resolved = path.resolve(rootDir, relativeFile);
  const relative = path.relative(rootDir, resolved);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return resolved;
}

export function serveStatic(res, rootDir, relativeFile) {
  const file = resolveInside(rootDir, relativeFile);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  res.writeHead(200, { 'Content-Type': MIME_TYPES[path.extname(file)] ?? 'application/octet-stream', ...SECURITY_HEADERS });
  fs.createReadStream(file).pipe(res);
  return true;
}
