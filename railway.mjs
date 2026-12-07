import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { initDb } from './lib/db.mjs';
import { handleRequest } from './lib/routes.mjs';
import { tools, handleTool } from './lib/mcp-tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || process.env.COREAD_PORT || 3000);
const DB_PATH = process.env.COREAD_DB || '/data/coread.db';
const ACCESS_TOKEN = process.env.COREAD_ACCESS_TOKEN || '';

if (process.env.NODE_ENV === 'production' && ACCESS_TOKEN.length < 32) {
  throw new Error('Set COREAD_ACCESS_TOKEN to a random secret of at least 32 characters before exposing coread publicly.');
}
initDb(DB_PATH);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript',
  '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

function authorized(req) {
  if (!ACCESS_TOKEN) return process.env.NODE_ENV !== 'production';
  const header = req.headers.authorization || '';
  let supplied = '';
  if (header.startsWith('Bearer ')) supplied = header.slice(7);
  else if (header.startsWith('Basic ')) {
    try { supplied = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':'); } catch {}
  }
  const a = Buffer.from(supplied);
  const b = Buffer.from(ACCESS_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function unauthorized(res) {
  res.writeHead(401, {
    'Content-Type': 'text/plain; charset=utf-8',
    'WWW-Authenticate': 'Basic realm="coread", charset="UTF-8"',
    'Cache-Control': 'no-store',
  });
  res.end('Authentication required');
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function rpc(msg) {
  if (msg.method === 'initialize') {
    return { jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'coread', version: '0.1.0' },
    }};
  }
  if (msg.method === 'notifications/initialized' || msg.method?.startsWith('notifications/')) return null;
  if (msg.method === 'ping') return { jsonrpc: '2.0', id: msg.id, result: {} };
  if (msg.method === 'tools/list') return { jsonrpc: '2.0', id: msg.id, result: { tools } };
  if (msg.method === 'tools/call') {
    try {
      const result = handleTool(msg.params?.name, msg.params?.arguments || {});
      return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } };
    } catch (error) {
      return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(error.message || error) }], isError: true } };
    }
  }
  return msg.id === undefined ? null : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (!authorized(req)) return unauthorized(res);

  if (url.pathname === '/mcp') {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' });
      res.end();
      return;
    }
    try {
      const message = await readJson(req);
      const response = rpc(message);
      if (response) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'MCP-Protocol-Version': '2024-11-05',
        });
        res.end(JSON.stringify(response));
      } else {
        res.writeHead(202);
        res.end();
      }
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message || 'Invalid JSON' }));
    }
    return;
  }

  const handled = await handleRequest(req, res, { port: PORT });
  if (handled) return;

  const publicDir = path.join(__dirname, 'public');
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch {
    res.writeHead(400); res.end('Bad request'); return;
  }
  const filePath = path.resolve(publicDir, pathname === '/' ? 'index.html' : '.' + pathname);
  if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
    res.writeHead(404); res.end('Not found'); return;
  }
  try {
    const data = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', ...(ext === '.html' ? { 'Cache-Control': 'no-cache' } : {}) });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('Not found');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`coread Railway server listening on ${PORT}; database: ${DB_PATH}`);
});
