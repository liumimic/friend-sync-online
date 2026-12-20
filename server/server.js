'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { RoomStore } = require('./room-store');

const publicRoot = path.resolve(__dirname, '../public');
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 16384) {
      req.resume();
      fail(413, '请求体过大');
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    fail(400, 'JSON 格式错误');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, '需要 JSON 对象');
  return body;
}

async function serveStatic(urlPath, res) {
  let file;
  if (urlPath === '/shared/questions.js') {
    file = path.resolve(__dirname, '../shared/questions.js');
  } else {
    const root = await fs.realpath(publicRoot);
    file = await fs.realpath(path.join(root, urlPath === '/' ? 'index.html' : urlPath.slice(1)));
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) fail(403, '禁止访问');
  }
  if (!(await fs.stat(file)).isFile()) fail(404, '文件不存在');
  const content = await fs.readFile(file);
  res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
  res.end(content);
}

function createServer(options = {}) {
  const store = new RoomStore(options);
  const server = http.createServer(async (req, res) => {
    try {
      // Inspect the raw path before URL normalization can erase traversal segments.
      const [raw, query] = req.url.split('?');
      let route;
      try {
        route = decodeURIComponent(raw);
      } catch {
        fail(400, '路径编码无效');
      }
      if (!route.startsWith('/') || /[\\:\x00]/.test(route) ||
          route.split('/').some(part => part.startsWith('.') || part.endsWith(' '))) {
        fail(403, '禁止访问');
      }
      const get = req.method === 'GET';
      const post = req.method === 'POST';
      if (!route.startsWith('/api/')) {
        if (!get && req.method !== 'HEAD') fail(404, '路径不存在');
        return await serveStatic(route, res);
      }
      if (get && route === '/api/health') {
        return json(res, 200, { ok: true, activeRooms: store.rooms.size });
      }
      const body = post ? await readBody(req) : {};
      if (post && route === '/api/rooms') {
        return json(res, 201, { ok: true, ...store.createRoom(body) });
      }
      const match = /^\/api\/rooms\/([A-Z0-9]{6})\/([a-z-]+)$/.exec(route);
      if (!match) fail(404, '接口不存在');
      const [, id, action] = match;
      const token = req.headers['x-player-token'] || (get && new URLSearchParams(query).get('token'));
      if (get && action === 'events') return store.subscribe(id, token, res);
      if (post && action === 'join') return json(res, 200, { ok: true, ...store.joinRoom(id, body) });
      let state;
      if (get && action === 'state') state = store.getPlayerState(id, token);
      else if (post && action === 'answer') state = store.submitAnswer(id, token, body);
      else if (post && action === 'next') state = store.nextQuestion(id, token);
      else if (post && action === 'rematch') state = store.rematch(id, token);
      else if (post && action === 'add-bot') state = store.addBot(id, token);
      else fail(404, '接口不存在');
      json(res, 200, { ok: true, state });
    } catch (error) {
      const missing = ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code);
      const status = error.status || (missing ? 404 : 500);
      json(res, status, { ok: false, error: error.status ? error.message :
        missing ? '文件不存在' : '服务器内部错误' });
    }
  });
  const close = server.close.bind(server);
  server.close = callback => {
    store.destroy();
    return close(callback);
  };
  return server;
}

module.exports = { createServer };

if (require.main === module) {
  createServer().listen(process.env.PORT || 4174, process.env.HOST || '0.0.0.0');
}
