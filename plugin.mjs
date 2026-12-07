import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ProviderRouter, publicError } from './src/router.mjs';

const token = randomBytes(32).toString('hex');
let service;
const defaultPort = 17890;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']]
]);

function send(response, status, type, content) {
  response.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  });
  response.end(content);
}

function json(response, status, data) {
  send(response, status, 'application/json; charset=utf-8', JSON.stringify(data));
}

function isAuthorized(claim) {
  return typeof claim === 'string' && /^[a-f0-9]{64}$/u.test(claim) &&
    timingSafeEqual(Buffer.from(claim), Buffer.from(token));
}

async function bodyOf(request) {
  const type = request.headers['content-type']?.split(';', 1)[0]?.toLowerCase();
  if (type !== 'application/json' && type !== 'text/plain') {
    throw new Error('请求格式无效。');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw new Error('请求过大。');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

export async function startService(directory, port = defaultPort, router = new ProviderRouter(directory)) {
  const server = createServer(async (request, response) => {
    try {
      const address = server.address();
      if (request.headers.host !== '127.0.0.1:' + address.port) {
        json(response, 403, { error: '只接受本机插件页面访问。' });
        return;
      }
      const path = new URL(request.url, 'http://127.0.0.1').pathname;
      if (path.startsWith('/api/') && request.headers.origin === 'null') {
        response.setHeader('access-control-allow-origin', 'null');
        response.setHeader('access-control-allow-credentials', 'true');
        response.setHeader('vary', 'Origin');
        if (request.method === 'OPTIONS') {
          response.writeHead(204, {
            'access-control-allow-methods': 'GET, POST',
            'access-control-allow-headers': 'content-type, x-magpie-clash-token'
          });
          response.end();
          return;
        }
      }
      if (request.method === 'GET' && assets.has(path)) {
        const [file, type] = assets.get(path);
        const content = await readFile(new URL('./ui/' + file, import.meta.url), 'utf8');
        if (file === 'index.html') {
          response.setHeader('content-security-policy',
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' " +
            'http://127.0.0.1:' + address.port +
            "; base-uri 'none'; form-action 'none'; frame-ancestors 'self' http://wails.localhost https://wails.localhost wails:");
        }
        send(response, 200, type, content.replace('%SESSION_TOKEN%', token));
        return;
      }
      const posted = request.method === 'POST' && path.startsWith('/api/') ?
        await bodyOf(request) : null;
      if (!isAuthorized(request.headers['x-magpie-clash-token'] || posted?.session)) {
        json(response, 403, { error: '请从 Magpie 插件页面重新打开。' });
        return;
      }
      if (request.method === 'GET' && path === '/api/status') {
        json(response, 200, await router.status());
      } else if (request.method === 'POST' && path === '/api/setup') {
        await router.configure(posted);
        json(response, 200, { ok: true });
      } else if (request.method === 'POST' && path === '/api/choose') {
        const { provider, target } = posted;
        await router.choose(provider, target);
        json(response, 200, { ok: true });
      } else if (request.method === 'POST' && path === '/api/disconnect') {
        const { provider } = posted;
        await router.disconnect(provider);
        json(response, 200, { ok: true });
      } else {
        json(response, 404, { error: '找不到此操作。' });
      }
    } catch (error) {
      if (!response.headersSent) json(response, 400, { error: publicError(error) });
      else response.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
  });
  let checking = false;
  const maintain = async () => {
    if (checking) return;
    checking = true;
    try { await router.maintain(); }
    catch { /* The page displays the current problem. */ }
    finally { checking = false; }
  };
  const timer = setInterval(maintain, 1_000);
  timer.unref();
  server.once('close', () => clearInterval(timer));
  void maintain();
  return server;
}

export default {
  id: 'magpie-clash-provider-proxy',
  async server(input, options = {}) {
    const port = Number.isInteger(options.port) && options.port > 0 && options.port <= 65535 ?
      options.port : defaultPort;
    service ??= startService(join(input.directory, 'routing'), port);
    try {
      await service;
    } catch (error) {
      service = undefined;
      await input.client?.app?.log?.({
        body: { service: 'magpie-clash-provider-proxy', level: 'error', message: publicError(error) }
      });
    }
    return {};
  }
};
