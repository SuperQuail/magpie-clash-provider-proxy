import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { stringify } from 'yaml';

const binary = process.env.MAGPIE_CLASH_TEST_MAGPIE;
const bun = process.env.MAGPIE_CLASH_TEST_BUN;
const root = fileURLToPath(new URL('../', import.meta.url));

async function port() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const selected = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return selected;
}

async function fixtureCore(binary, folder, children) {
  const controlPort = await port();
  const runtime = join(folder, 'clash-verge.yaml');
  await mkdir(join(folder, 'profiles'), { recursive: true });
  await Promise.all([
    writeFile(runtime, stringify({
      'external-controller': '127.0.0.1:' + controlPort,
      mode: 'rule',
      'log-level': 'silent',
      proxies: [{ name: 'Fixture node', type: 'http', server: '127.0.0.1', port: 9 }],
      'proxy-groups': [{ name: 'Fixture group', type: 'select', proxies: ['Fixture node'] }],
      rules: ['MATCH,REJECT']
    })),
    writeFile(join(folder, 'profiles', 'Script.js'), 'function main(conf) { return conf; }\n'),
    writeFile(join(folder, 'profiles.yaml'),
      'current: TEST\nitems:\n  - uid: Script\n    type: script\n    file: Script.js\n')
  ]);
  const core = spawn(binary, ['-d', folder, '-f', runtime], { stdio: 'ignore', windowsHide: true });
  children.push(core);
  for (let attempt = 0; attempt < 35; attempt++) {
    try {
      if ((await fetch('http://127.0.0.1:' + controlPort + '/version')).ok) return;
    } catch { /* Wait for the test controller. */ }
    await delay(100);
  }
  assert.fail('The local Mihomo fixture did not start.');
}

test('Magpie installs the folder and serves the Bun plugin page',
  { skip: !(binary && bun), timeout: 35_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'magpie-clash-host-'));
    const children = [];
    let host;
    t.after(async () => {
      for (const child of children.reverse()) {
        if (child.exitCode === null && child.signalCode === null) {
          const quit = once(child, 'exit');
          child.kill();
          await quit;
        }
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    });
    const pagePort = await port();
    const gatewayPort = await port();
    const key = randomBytes(16).toString('hex');
    const coreBinary = process.env.MAGPIE_CLASH_TEST_MIHOMO;
    const chromiumModule = process.env.MAGPIE_CLASH_TEST_PLAYWRIGHT;
    const chromiumBinary = process.env.MAGPIE_CLASH_TEST_BROWSER;
    const fullUi = Boolean(coreBinary && chromiumModule && chromiumBinary);
    const clash = join(dir, 'clash');
    const magpie = join(dir, 'config', 'magpie');
    const env = {
      ...process.env,
      XDG_CONFIG_HOME: join(dir, 'config'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      MAGPIE_ADDR: '127.0.0.1:' + gatewayPort,
      MAGPIE_BUN: bun,
      MAGPIE_WEB_KEY: key,
      MAGPIE_CLASH_CLASH_DIR: clash,
      MAGPIE_NO_ACCOUNTS: '1',
      MAGPIE_NO_STATS: '1',
      DO_NOT_TRACK: '1'
    };
    const options = { cwd: dir, env, windowsHide: true };
    await promisify(execFile)(binary, ['plugin', 'add', root], { ...options, timeout: 12_000 });
    const file = join(env.XDG_CONFIG_HOME, 'magpie', 'plugins.json');
    const installed = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(installed.plugins.length, 1);
    installed.plugins[0].options = { port: await port() };
    await writeFile(file, JSON.stringify(installed));
    const providersFile = join(magpie, 'providers.json');
    if (fullUi) {
      await fixtureCore(coreBinary, clash, children);
      await writeFile(providersFile,
        JSON.stringify({ providers: [{ id: 'a', name: 'Fixture supplier', chat: 'http://127.0.0.1:9/v1' }] }));
    }

    host = spawn(binary, ['web', '--addr', '127.0.0.1:' + pagePort, '--no-open'],
      { ...options, stdio: 'ignore' });
    children.push(host);
    const origin = 'http://127.0.0.1:' + pagePort;
    let cookie;
    for (let attempt = 0; attempt < 50; attempt++) {
      if (host.exitCode !== null) break;
      try {
        const login = await fetch(origin + '/?k=' + key, {
          redirect: 'manual', signal: AbortSignal.timeout(800)
        });
        cookie = login.headers.get('set-cookie')?.split(';', 1)[0];
        if (cookie) break;
      } catch { /* Wait for the isolated web host. */ }
      await delay(150);
    }
    assert.ok(cookie, 'The isolated Magpie web server should log in with its test key.');
    const headers = { cookie };
    const listing = await fetch(origin + '/api/plugin-pages', { headers });
    assert.equal(listing.status, 200);
    const result = await listing.json();
    const pages = Array.isArray(result) ? result : result.pages;
    const entry = pages?.find((item) => JSON.stringify(item).includes('magpie-clash-provider-proxy'));
    assert.ok(entry, 'The plugin is registered as a Magpie page.');
    assert.equal(typeof entry.service, 'string');
    const pluginPage = new URL(entry.url, origin);
    assert.equal((await fetch(pluginPage, { headers })).status, 200);
    const service = new URL(entry.service, pluginPage);
    const view = await fetch(service, { headers, redirect: 'follow' });
    assert.equal(view.status, 200);
    const html = await view.text();
    assert.match(html, /供应商节点/u);
    const token = html.match(/name="session" content="([a-f0-9]{64})"/u)?.[1];
    assert.ok(token, 'The page contains the local service session.');
    const status = await fetch(new URL('./api/status', service), {
      headers: { ...headers, origin: 'null', 'x-magpie-clash-token': token }
    });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).online, fullUi);
    if (chromiumModule && chromiumBinary) {
      const { chromium } = await import(pathToFileURL(chromiumModule));
      const browser = await chromium.launch({
        executablePath: chromiumBinary,
        args: ['--disable-background-networking']
      });
      try {
        const page = await browser.newPage({ viewport: { width: 900, height: 690 } });
        await page.goto(origin + '/?k=' + key, { waitUntil: 'domcontentloaded' });
        const sidebar = page.getByText(/^Provider Proxy$/u).first();
        await sidebar.click({ timeout: 8_000 });
        let pane;
        for (let poll = 0; poll < 40; poll++) {
          pane = page.frames().find((frame) => frame.url().includes('/_magpie/service/'));
          if (pane) break;
          await delay(150);
        }
        assert.ok(pane, 'The Magpie sidebar opens the plugin service in its iframe.');
        const heading = pane.getByRole('heading', { name: '供应商节点' });
        await heading.waitFor({ timeout: 8_000 });
        if (fullUi) {
          await heading.click();
          const select = pane.getByRole('combobox', { name: 'Fixture supplier的出口' });
          await select.click();
          await pane.getByRole('option', { name: /Fixture node/u }).click({ timeout: 6_000 });
          assert.equal(JSON.parse(await select.getAttribute('data-value')).name, 'Fixture node');
          const request = page.waitForResponse((response) =>
            response.url().endsWith('/api/choose') && response.request().method() === 'POST',
            { timeout: 6000 });
          await pane.getByRole('button', { name: '安装并连接' }).press('Enter');
          const install = await request.catch(async (error) => {
            throw new Error(error.message + ' Page notice: ' + await pane.locator('#notice').textContent() +
              ' Selected: ' + await select.getAttribute('data-value'));
          });
          assert.equal(install.status(), 200, (await install.text()).slice(0, 200));
          await pane.getByText('已安装并连接供应商。').waitFor({ timeout: 8_000 });
          assert.match(JSON.parse(await readFile(providersFile, 'utf8')).providers[0].proxy,
            /^http:\/\/127\.0\.0\.1:\d+$/u);
          await select.click();
          await pane.getByRole('option', { name: /Fixture group/u }).click();
          await pane.getByRole('button', { name: '应用' }).click();
          await pane.getByText('代理组 · Fixture group').waitFor({ timeout: 6_000 });
        } else {
          await pane.getByText(/找不到 Magpie 的 providers\.json/u).waitFor({ timeout: 6_000 });
        }
      } finally {
        await browser.close();
      }
    }
  });
