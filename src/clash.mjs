import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { isIP } from 'node:net';
import { Script } from 'node:vm';
import { parse, parseDocument } from 'yaml';

export const reject = 'REJECT';
const direct = 'DIRECT';
const begin = '/* magpie-clash-provider-proxy:begin-user */';
const end = '/* magpie-clash-provider-proxy:end-user */';
const builtinNames = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL'];
const groupPrefix = 'Magpie Provider ';
const listenerPrefix = 'magpie-provider-';

export function identifiers(providerId) {
  const suffix = createHash('sha256').update(providerId).digest('hex').slice(0, 20);
  return { selector: groupPrefix + suffix, listener: listenerPrefix + suffix };
}

// This function is embedded verbatim in installed v1 scripts.
export function addProviderRoutes(config, routes, owned) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('The existing Clash script must return a configuration object.');
  }
  const groups = config['proxy-groups'] || [];
  const listeners = config.listeners || [];
  if (!Array.isArray(groups) || !Array.isArray(listeners)) {
    throw new Error('Clash proxy-groups and listeners must be lists.');
  }
  const builtins = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL'];
  const publicGroups = groups.filter((group) =>
    !owned.some((route) => route.selector === group.name && group.type === 'select' &&
      group['default-selected'] === 'REJECT' && group.proxies?.[0] === 'REJECT'));
  const publicListeners = listeners.filter((listener) =>
    !owned.some((route) => route.listener === listener.name && route.selector === listener.proxy &&
      Number(listener.port) === route.port && listener.listen === '127.0.0.1'));
  const groupNames = publicGroups.map((group) => group.name)
    .filter((name) => !builtins.includes(name));
  for (const route of routes) {
    if (publicGroups.some((group) => group.name === route.selector) ||
        publicListeners.some((listener) => listener.name === route.listener)) {
      throw new Error('Clash 已存在同名选择组或监听入口，请检查全局脚本。');
    }
    if (publicListeners.some((listener) => String(listener.port) === String(route.port))) {
      throw new Error('Clash already has a listener on port ' + route.port + '.');
    }
  }
  config['proxy-groups'] = publicGroups.concat(routes.map((route) => ({
    name: route.selector,
    type: 'select',
    proxies: ['REJECT'].concat(groupNames),
    'include-all': true,
    'default-selected': 'REJECT',
    'empty-fallback': 'REJECT'
  })));
  config.listeners = publicListeners.concat(routes.map((route) => ({
    name: route.listener,
    type: 'http',
    listen: '127.0.0.1',
    port: route.port,
    proxy: route.selector
  })));
  return config;
}

function addDirectTarget(config, routes) {
  for (const route of routes) {
    const group = config['proxy-groups'].find((item) => item.name === route.selector);
    // REJECT must stay first so an unavailable selection never falls back to DIRECT.
    group.proxies.splice(1, 0, 'DIRECT');
  }
  return config;
}

export function routesFor(providers) {
  return Object.entries(providers).map(([id, route]) => ({
    ...identifiers(id),
    port: route.port
  }));
}

export function extractUserScript(script) {
  const starts = script.split(begin);
  const ends = script.split(end);
  if (starts.length === 1 && ends.length === 1) return { original: script, managed: false };
  if (starts.length !== 2 || ends.length !== 2 || !starts[1].includes(end)) {
    throw new Error('Clash 全局脚本的安装标记不完整，请先恢复脚本。');
  }
  const markerData = decodeMarker(script);
  if (!markerData) throw new Error('Clash 全局脚本的插件段已被修改，请先恢复脚本。');
  const original = starts[1].split(end)[0].slice(1, -1);
  if (script !== wrapUserScript(original, markerData.routes, markerData.version)) {
    throw new Error('Clash 全局脚本的插件段已被修改，请先恢复脚本。');
  }
  return { original, managed: true, version: markerData.version };
}

function decodeMarker(script) {
  const match = script.match(/^\/\* magpie-clash-provider-proxy:v([12]) ([A-Za-z0-9_-]+) \*\//);
  if (!match) return null;
  try {
    const routes = JSON.parse(Buffer.from(match[2], 'base64url').toString('utf8'));
    return Array.isArray(routes) ? { routes, version: Number(match[1]) } : null;
  } catch {
    return null;
  }
}

function wrapUserScript(original, routes, version = 2) {
  const encoded = Buffer.from(JSON.stringify(routes)).toString('base64url');
  const apply = version === 1 ? [
    '  return (' + addProviderRoutes.toString() + ')(input, ' + JSON.stringify(routes) + ', []);'
  ] : [
    '  const routes = ' + JSON.stringify(routes) + ';',
    '  const next = (' + addProviderRoutes.toString() + ')(input, routes, []);',
    '  return (' + addDirectTarget.toString() + ')(next, routes);'
  ];
  return [
    '/* magpie-clash-provider-proxy:v' + version + ' ' + encoded + ' */',
    'const __magpieUserMain = (function () {',
    begin,
    original,
    end,
    'return typeof main === "function" ? main : null;',
    '})();',
    'function main(config, profileName) {',
    '  const input = __magpieUserMain ? __magpieUserMain(config, profileName) : config;',
    ...apply,
    '}',
    ''
  ].join('\n');
}

export function renderScript(current, routes) {
  const { original } = extractUserScript(current);
  const script = routes.length ? wrapUserScript(original, routes) : original;
  try {
    new Script(script);
  } catch {
    throw new Error('现有 Clash 全局脚本无法合并，配置尚未写入。');
  }
  return script;
}

export function readProfileIndex(source) {
  const index = parse(source);
  if (!index || typeof index.current !== 'string' || !index.current) {
    throw new Error('请先在 Clash 中激活一个订阅。');
  }
  const entry = index.items?.find((item) => item.uid === 'Script');
  if (!entry || entry.type !== 'script' || typeof entry.file !== 'string' ||
      !/^[^/\\:]+\.js$/iu.test(entry.file)) {
    throw new Error('请先在 Clash 的全局扩展脚本编辑器中保存一次脚本。');
  }
  return { profile: index.current, scriptFile: entry.file };
}

export function readRuntime(source) {
  const document = parseDocument(source, { uniqueKeys: true });
  if (document.errors.length || !document.contents) {
    throw new Error('无法读取 Clash 当前运行配置。');
  }
  return document;
}

export function renderRuntime(source, routes, owned = [], live = null, scriptVersion = 2) {
  const document = readRuntime(source);
  const config = document.toJS();
  const next = addProviderRoutes(config, routes, owned);
  if (scriptVersion >= 2) addDirectTarget(next, routes);
  document.set('proxy-groups', next['proxy-groups']);
  document.set('listeners', next.listeners);
  if (typeof live?.mode === 'string' && ['rule', 'global', 'direct'].includes(live.mode.toLowerCase())) {
    document.set('mode', live.mode.toLowerCase());
  }
  if (typeof live?.tun?.enable === 'boolean' && config.tun &&
      typeof config.tun === 'object' && !Array.isArray(config.tun)) {
    document.setIn(['tun', 'enable'], live.tun.enable);
  }
  return document.toString();
}

export function readControllerOptions(runtime, override = '') {
  const namedPipe = runtime.get('external-controller-pipe');
  const candidates = [];
  if (!override && typeof namedPipe === 'string' && namedPipe.startsWith('\\\\.\\pipe\\')) {
    candidates.push({ socketPath: namedPipe, kind: 'pipe' });
  }
  const address = override || runtime.get('external-controller');
  if (typeof address === 'string' && address) {
    let url;
    try { url = new URL('http://' + address); } catch { /* Handled below. */ }
    const host = url?.hostname.replace(/^\[|\]$/g, '');
    if (host && (host === 'localhost' || host === '::1' ||
        (isIP(host) === 4 && host.startsWith('127.'))) &&
        url.port && !url.username && url.href === 'http://' + url.host + '/' &&
        !url.search && !url.hash) {
      candidates.push({
        hostname: host,
        port: Number(url.port),
        secret: runtime.get('secret'),
        kind: 'http'
      });
    }
  }
  if (!candidates.length) throw new Error('请在 Clash 设置中启用仅本机可访问的外部控制器。');
  return candidates;
}

export class ClashController {
  constructor(transport) { this.transport = transport; }

  async call(method, path, body) {
    const { secret, kind, ...endpoint } = this.transport;
    const headers = {};
    const payload = body === undefined ? null : JSON.stringify(body);
    if (typeof secret === 'string' && secret) headers.authorization = 'Bearer ' + secret;
    if (payload !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    return new Promise((resolve, rejectRequest) => {
      const req = request({ ...endpoint, path, method, headers, agent: false }, (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) req.destroy(new Error('Clash 响应过大。'));
          else chunks.push(chunk);
        });
        response.on('error', rejectRequest);
        response.on('end', () => {
          if (response.statusCode < 200 || response.statusCode >= 300) {
            rejectRequest(new Error('Clash 控制器拒绝请求（HTTP ' + response.statusCode + '）。'));
            return;
          }
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve(text ? JSON.parse(text) : null);
          } catch {
            rejectRequest(new Error('Clash 控制器返回了无法识别的数据。'));
          }
        });
      });
      req.setTimeout(12_000, () => req.destroy(new Error('Clash 控制器连接超时。')));
      req.once('error', rejectRequest);
      req.end(payload);
    });
  }

  async proxies() {
    const response = await this.call('GET', '/proxies');
    if (!response?.proxies || typeof response.proxies !== 'object') {
      throw new Error('当前 Clash 控制器未返回代理列表。');
    }
    return response.proxies;
  }

  async select(selector, name) {
    await this.call('PUT', '/proxies/' + encodeURIComponent(selector), { name });
  }

  async reload(yaml) {
    await this.call('PUT', '/configs?force=true', { payload: yaml });
  }
}

export async function findController(document, override = '') {
  for (const transport of readControllerOptions(document, override)) {
    const controller = new ClashController(transport);
    try {
      if (await controller.call('GET', '/version')) return controller;
    } catch { /* Another local transport may be available. */ }
  }
  throw new Error('无法连接本机 Clash 控制器。请检查 Clash 正在运行，并确认外部控制器已启用。');
}

export async function publicSelections(controller) {
  const proxies = await controller.proxies();
  return Object.fromEntries(Object.entries(proxies).filter(([name, entry]) =>
    !name.startsWith(groupPrefix) && entry.type === 'Selector' && entry.all?.includes(entry.now)
  ).map(([name, entry]) => [name, entry.now]));
}

export async function restoreSelections(controller, selections) {
  const proxies = await controller.proxies();
  for (const [name, target] of Object.entries(selections)) {
    if (proxies[name]?.type === 'Selector' && proxies[name].all?.includes(target) &&
        proxies[name].now !== target) {
      await controller.select(name, target);
    }
  }
}

export function availableTargets(proxies) {
  const targets = Object.entries(proxies).filter(([name, proxy]) =>
    proxy && typeof proxy.type === 'string' &&
    !builtinNames.includes(name) && !name.startsWith(groupPrefix)
  ).map(([name, proxy]) => ({
    name,
    kind: Array.isArray(proxy.all) ? 'group' : 'node'
  })).sort((left, right) =>
    left.kind.localeCompare(right.kind) || left.name.localeCompare(right.name, 'zh')
  );
  if (Object.hasOwn(proxies, direct)) targets.unshift({ name: direct, kind: 'direct' });
  return targets;
}

export function typedTarget(proxies, target) {
  if (!target || typeof target.name !== 'string') return false;
  return availableTargets(proxies).some((candidate) =>
    candidate.name === target.name && candidate.kind === target.kind);
}

