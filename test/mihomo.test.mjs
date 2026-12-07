import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { stringify } from 'yaml';
import { ClashController, identifiers } from '../src/clash.mjs';
import { ProviderRouter } from '../src/router.mjs';

const binary = process.env.MAGPIE_CLASH_TEST_MIHOMO;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function upstream(t, label) {
  const server = createServer((request, response) => response.end(label));
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  server.on('connect', (request, socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', () => socket.end(
      'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ' +
      Buffer.byteLength(label) + '\r\n\r\n' + label
    ));
  });
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return listen(server);
}

async function waitForVersion(controller, process) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (process.exitCode !== null) throw new Error('Isolated Mihomo exited early.');
    try { return await controller.call('GET', '/version'); }
    catch { await delay(100); }
  }
  throw new Error('Isolated Mihomo failed to start.');
}

test('actual Mihomo listens on two provider ports and obeys the assigned exits',
  { skip: !binary, timeout: 30_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'magpie-clash-mihomo-'));
    const children = [];
    t.after(async () => {
      for (const process of children) {
        if (process.exitCode === null) {
          const stopped = once(process, 'exit');
          process.kill();
          await stopped;
        }
      }
      await rm(root, { force: true, recursive: true });
    });
    const reserve = createServer();
    const controlPort = await listen(reserve);
    await new Promise((resolve) => reserve.close(resolve));
    const [hongKong, tokyo, directOrigin] = await Promise.all([
      upstream(t, 'Hong Kong'), upstream(t, 'Tokyo'), upstream(t, 'Direct origin')
    ]);
    const config = {
      'external-controller': '127.0.0.1:' + controlPort,
      mode: 'rule',
      'log-level': 'silent',
      profile: { 'store-selected': true },
      proxies: [
        { name: 'Hong Kong', type: 'http', server: '127.0.0.1', port: hongKong },
        { name: 'Tokyo', type: 'http', server: '127.0.0.1', port: tokyo }
      ],
      'proxy-groups': [{ name: 'Japan group', type: 'select', proxies: ['Tokyo'] }],
      rules: ['MATCH,REJECT']
    };
    const pipe = process.env.MAGPIE_CLASH_TEST_PIPE && process.platform === 'win32' ?
      '\\\\.\\pipe\\magpie-clash-test-' + randomUUID() : '';
    if (pipe) config['external-controller-pipe'] = pipe;
    const paths = { magpie: join(root, 'magpie'), clash: join(root, 'clash'), controller: '' };
    await mkdir(paths.magpie);
    await mkdir(join(paths.clash, 'profiles'), { recursive: true });
    const activeConfig = join(paths.clash, 'clash-verge.yaml');
    const activeScript = join(paths.clash, 'profiles', 'Script.js');
    await Promise.all([
      writeFile(join(paths.magpie, 'providers.json'),
        JSON.stringify({ providers: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] })),
      writeFile(activeConfig, stringify(config)),
      writeFile(activeScript, 'function main(c) { return c; }\n'),
      writeFile(join(paths.clash, 'profiles.yaml'),
        'current: SUB\nitems:\n  - uid: Script\n    type: script\n    file: Script.js\n')
    ]);
    const core = spawn(binary, ['-d', paths.clash, '-f', activeConfig], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'ignore']
    });
    children.push(core);
    const controller = new ClashController({ hostname: '127.0.0.1', port: controlPort });
    await waitForVersion(controller, core);
    if (pipe) assert.ok(await new ClashController({ socketPath: pipe }).call('GET', '/version'));
    const router = new ProviderRouter(join(root, 'state'));
    await router.configure(paths);
    await router.choose('a', { name: 'Hong Kong', kind: 'node' });
    await router.choose('b', { name: 'Japan group', kind: 'group' });
    const { providers } = await router.status();
    assert.notEqual(providers[0].route.port, providers[1].route.port);
    const { request } = await import('node:http');
    async function outbound(port, host = '198.51.100.10') {
      return new Promise((resolve, reject) => {
        const r = request({ host: '127.0.0.1', port, path: 'http://' + host + '/',
          headers: { host, connection: 'close' } }, (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => text += chunk);
          response.on('end', () => resolve({ status: response.statusCode, text }));
        });
        r.setTimeout(3_000, () => r.destroy(new Error('Proxy request timed out.')));
        r.on('error', reject);
        r.end();
      });
    }
    assert.deepEqual(await outbound(providers[0].route.port), { status: 200, text: 'Hong Kong' });
    assert.deepEqual(await outbound(providers[1].route.port), { status: 200, text: 'Tokyo' });
    await router.choose('a', { name: 'DIRECT', kind: 'direct' });
    assert.deepEqual(await outbound(providers[0].route.port, '127.0.0.1:' + directOrigin),
      { status: 200, text: 'Direct origin' });
    await router.choose('a', { name: 'Tokyo', kind: 'node' });
    assert.deepEqual(await outbound(providers[0].route.port), { status: 200, text: 'Tokyo' });
    assert.equal((await controller.proxies())[identifiers('b').selector].now, 'Japan group');
    const script = await readFile(activeScript, 'utf8');
    const missing = structuredClone(config);
    missing.proxies = missing.proxies.filter((proxy) => proxy.name !== 'Tokyo');
    missing['proxy-groups'] = [];
    const transformed = (input) => runInNewContext(script + '\nmain(config)', { config: input });
    await controller.reload(stringify(transformed(missing)));
    await router.maintain();
    assert.equal((await router.status()).providers[0].route.paused, true);
    await controller.reload(stringify(transformed(config)));
    await router.maintain();
    assert.equal((await controller.proxies())[identifiers('a').selector].now, 'REJECT');
    await router.choose('a', { name: 'Hong Kong', kind: 'node' });
    assert.deepEqual(await outbound(providers[0].route.port), { status: 200, text: 'Hong Kong' });
  });
