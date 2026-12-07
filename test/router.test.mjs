import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { parse, stringify } from 'yaml';
import {
  extractUserScript, identifiers, readControllerOptions, renderRuntime, renderScript
} from '../src/clash.mjs';
import { ProviderRouter } from '../src/router.mjs';
import { startService } from '../plugin.mjs';

const original = '// user script\r\nfunction main(config) {\r\n  config.rules.unshift("DOMAIN,local.test,DIRECT");\r\n  return config;\r\n}\r\n';
const node = (name) => ({ name, kind: 'node' });
const group = (name) => ({ name, kind: 'group' });
const base = {
  proxies: [{ name: 'Tokyo' }, { name: 'Hong Kong' }],
  'proxy-groups': [{ name: 'Auto Japan', type: 'url-test', proxies: ['Tokyo'] }],
  listeners: [{ name: 'user-listener', port: 18900 }],
  rules: ['MATCH,DIRECT']
};

test('the wrapper preserves the user script and keeps rules on other traffic', () => {
  const routes = [{ ...identifiers('openai'), port: 17891 }];
  const generated = renderScript(original, routes);
  const result = runInNewContext(generated + '\nmain(config)', { config: structuredClone(base) });
  assert.equal(result.rules[0], 'DOMAIN,local.test,DIRECT');
  assert.equal(result.listeners[1].listen, '127.0.0.1');
  assert.equal(result.listeners[1].proxy, routes[0].selector);
  assert.equal(result['proxy-groups'][1].proxies.join('|'), 'REJECT|DIRECT|Auto Japan');
  assert.equal(extractUserScript(generated).original, original);
  assert.equal(renderScript(generated, routes), generated);
  assert.equal(renderScript(generated, []), original);
  assert.throws(() => renderScript(generated.replace('input, ', 'null, '), routes), /已被修改/u);
  assert.throws(() => renderScript('function main(', routes), /无法合并/u);
  assert.throws(() => renderRuntime(stringify(base), [{ ...routes[0], port: 18900 }]), /18900/u);
});

test('controller discovery only permits a local HTTP endpoint or Windows pipe', () => {
  const document = new Map([
    ['external-controller', '127.0.0.1:9097'],
    ['external-controller-pipe', '\\\\.\\pipe\\test-clash'],
    ['secret', 'fixture-only']
  ]);
  assert.deepEqual(readControllerOptions(document).map((option) => option.kind), ['pipe', 'http']);
  assert.deepEqual(readControllerOptions(document, '[::1]:9099').map((option) => option.port), [9099]);
  for (const address of ['0.0.0.0:9097', 'not-local.example:9097', 'unsafe@localhost:9097', '127.0.0.1:9097/path']) {
    assert.throws(() => readControllerOptions(document, address), /仅本机/u);
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'magpie-clash-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = { magpie: join(root, 'magpie'), clash: join(root, 'clash'), controller: '' };
  await mkdir(paths.magpie);
  await mkdir(join(paths.clash, 'profiles'), { recursive: true });
  const providerFile = join(paths.magpie, 'providers.json');
  const scriptFile = join(paths.clash, 'profiles', 'Script.js');
  const runtimeFile = join(paths.clash, 'clash-verge.yaml');
  const originalProviders = {
    providers: [
      { id: 'openai', name: 'OpenAI', key: 'fixture-key' },
      { id: 'anthropic', name: 'Anthropic', proxy: 'direct', accountProxies: { example: 'direct' } }
    ],
    groups: [{ id: 'existing' }]
  };
  await Promise.all([
    writeFile(providerFile, JSON.stringify(originalProviders)),
    writeFile(scriptFile, original),
    writeFile(runtimeFile, stringify(base)),
    writeFile(join(paths.clash, 'profiles.yaml'), 'current: SUB\nitems:\n  - uid: Script\n    type: script\n    file: Script.js\n')
  ]);
  return { root, paths, providerFile, scriptFile, runtimeFile, originalProviders };
}

function fakeController() {
  let current = {};
  let failNext = false;
  const writes = [];
  const controller = {
    writes,
    async call() { return { mode: 'rule' }; },
    async reload(payload) {
      if (failNext) {
        failNext = false;
        throw new Error('模拟 Clash 重载失败。');
      }
      writes.push(payload);
      const config = parse(payload);
      const nodes = config.proxies.map((proxy) => proxy.name);
      const updated = { DIRECT: { type: 'Direct' },
        ...Object.fromEntries(nodes.map((name) => [name, { type: 'Http' }])) };
      for (const entry of config['proxy-groups']) {
        const all = entry.proxies.concat(entry['include-all'] ? nodes : []);
        const remembered = current[entry.name]?.now;
        const now = all.includes(remembered) ? remembered : all[0];
        updated[entry.name] = { type: 'Selector', now, all };
      }
      current = updated;
    },
    async proxies() { return structuredClone(current); },
    async select(selector, target) {
      assert.ok(current[selector].all.includes(target));
      current[selector].now = target;
    },
    remove(name) {
      delete current[name];
      for (const proxy of Object.values(current)) {
        if (!Array.isArray(proxy.all)) continue;
        proxy.all = proxy.all.filter((item) => item !== name);
        if (proxy.now === name) proxy.now = proxy.all[0];
      }
    },
    add(name) {
      current[name] = { type: 'Http' };
      for (const [groupName, proxy] of Object.entries(current)) {
        if (groupName.startsWith('Magpie Provider ')) proxy.all.push(name);
      }
    },
    failReload() { failNext = true; }
  };
  return controller;
}

test('independent suppliers, sticky pause and scoped removal', async (t) => {
  const f = await fixture(t);
  const controller = fakeController();
  await controller.reload(stringify(base));
  const state = join(f.root, 'state');
  const router = new ProviderRouter(state, {
    findController: async () => controller, portReady: async () => true
  });
  await router.configure(f.paths);
  await router.choose('openai', node('Hong Kong'));
  await router.choose('anthropic', group('Auto Japan'));
  const installedProviders = JSON.parse(await readFile(f.providerFile, 'utf8'));
  assert.equal(installedProviders.providers[0].key, 'fixture-key');
  assert.deepEqual(installedProviders.providers[1].accountProxies, { example: 'direct' });
  assert.notEqual(installedProviders.providers[0].proxy, installedProviders.providers[1].proxy);
  const names = ['openai', 'anthropic'].map((id) => identifiers(id).selector);
  const count = controller.writes.length;
  await router.choose('openai', node('Tokyo'));
  assert.equal(controller.writes.length, count);
  assert.equal((await controller.proxies())[names[1]].now, 'Auto Japan');
  controller.remove('Tokyo');
  await router.maintain();
  controller.add('Tokyo');
  const restarted = new ProviderRouter(state, {
    findController: async () => controller, portReady: async () => true
  });
  const view = await restarted.status();
  assert.equal(view.providers.find((provider) => provider.id === 'openai').route.paused, true);
  assert.equal((await controller.proxies())[names[0]].now, 'REJECT');
  await restarted.choose('openai', node('Tokyo'));
  assert.equal((await controller.proxies())[names[0]].now, 'Tokyo');
  await restarted.disconnect('openai');
  await restarted.disconnect('anthropic');
  assert.deepEqual(JSON.parse(await readFile(f.providerFile, 'utf8')), f.originalProviders);
  assert.equal(await readFile(f.scriptFile, 'utf8'), original);
});

test('a failed reload restores the original files and can safely be retried', async (t) => {
  const f = await fixture(t);
  const controller = fakeController();
  await controller.reload(stringify(base));
  const router = new ProviderRouter(join(f.root, 'state'), {
    findController: async () => controller, portReady: async () => true
  });
  await router.configure(f.paths);
  controller.failReload();
  await assert.rejects(router.choose('openai', node('Tokyo')), /模拟 Clash/u);
  assert.equal(await readFile(f.scriptFile, 'utf8'), original);
  assert.deepEqual(JSON.parse(await readFile(f.providerFile, 'utf8')), f.originalProviders);
  await router.choose('openai', node('Tokyo'));
  assert.equal((await router.status()).providers[0].route.target.name, 'Tokyo');
});

test('an existing v1 route can pick DIRECT without disconnecting or changing ports', async (t) => {
  const f = await fixture(t);
  const legacy = (await readFile(new URL('./fixtures/clash-script-v1.txt', import.meta.url), 'utf8'))
    .replaceAll('\r\n', '\n');
  const script = extractUserScript(legacy);
  assert.equal(script.version, 1);
  const controller = fakeController();
  const selector = identifiers('openai').selector;
  const runtime = runInNewContext(legacy + '\nmain(config)', { config: structuredClone(base) });
  await controller.reload(stringify(runtime));
  await controller.select(selector, 'Tokyo');
  const currentProviders = structuredClone(f.originalProviders);
  currentProviders.providers[0].proxy = 'http://127.0.0.1:17891';
  await writeFile(f.providerFile, JSON.stringify(currentProviders));
  await writeFile(f.scriptFile, legacy);
  const directory = join(f.root, 'state');
  const router = new ProviderRouter(directory, {
    findController: async () => controller, portReady: async () => true
  });
  await router.configure(f.paths);
  await writeFile(join(directory, 'magpie-clash-proxy.json'), JSON.stringify({
    ...f.paths,
    version: 1,
    routes: { openai: { port: 17891, paused: false, target: node('Tokyo'), previousProxy: null } }
  }));
  const direct = { name: 'DIRECT', kind: 'direct' };
  assert.deepEqual((await router.status()).targets[0], direct);
  assert.equal((await controller.proxies())[selector].all.includes('DIRECT'), false);
  controller.failReload();
  await assert.rejects(router.choose('openai', direct), /模拟 Clash/u);
  assert.equal(await readFile(f.scriptFile, 'utf8'), legacy);
  assert.equal((await controller.proxies())[selector].now, 'Tokyo');
  assert.equal((await controller.proxies())[selector].all.includes('DIRECT'), false);
  await router.choose('openai', direct);
  const route = (await router.status()).providers[0].route;
  assert.deepEqual(route.target, direct);
  assert.equal(route.port, 17891);
  assert.equal(route.paused, false);
  assert.equal((await controller.proxies())[selector].now, 'DIRECT');
  assert.equal((await controller.proxies())[selector].all[0], 'REJECT');
  assert.deepEqual(JSON.parse(await readFile(f.providerFile, 'utf8')), currentProviders);
  const upgraded = extractUserScript(await readFile(f.scriptFile, 'utf8'));
  assert.equal(upgraded.version, 2);
  assert.equal(upgraded.original, script.original);
});

test('the pane serves the UI and requires the per-process token for local writes', async (t) => {
  const calls = [];
  const router = {
    async maintain() {},
    async status() { return { online: true }; },
    async choose(provider, target) { calls.push([provider, target]); }
  };
  const server = await startService(undefined, 0, router);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const html = await (await fetch(endpoint + '/')).text();
  const token = html.match(/name="session" content="([a-f0-9]{64})"/u)?.[1];
  assert.ok(token);
  const path = endpoint + '/api/choose';
  const body = JSON.stringify({ provider: 'openai', target: node('Tokyo') });
  const denied = await fetch(path, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.equal(denied.status, 403);
  const allowed = await fetch(path, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-magpie-clash-token': token }
  });
  assert.equal(allowed.status, 200);
  assert.deepEqual(calls, [['openai', node('Tokyo')]]);
});
