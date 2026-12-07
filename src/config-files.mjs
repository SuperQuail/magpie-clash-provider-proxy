import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readProfileIndex } from './clash.mjs';

export function defaultDirectories(env = process.env, home = homedir()) {
  const magpie = env.MAGPIE_CLASH_MAGPIE_DIR ||
    (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, 'magpie') : join(home, '.config', 'magpie'));
  const clash = env.MAGPIE_CLASH_CLASH_DIR ||
    (env.APPDATA ? join(env.APPDATA, 'io.github.clash-verge-rev.clash-verge-rev') : '');
  return { magpie, clash };
}

async function safeFile(root, parts) {
  const resolved = await realpath(join(root, ...parts));
  const subpath = relative(root, resolved);
  if (!subpath || isAbsolute(subpath) || /^\.\.(?:[\\/]|$)/u.test(subpath)) {
    throw new Error('文件位于应用配置目录之外。');
  }
  return resolved;
}

export async function applicationFiles(paths) {
  if (![paths.magpie, paths.clash].every((path) => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('请填写 Magpie 和 Clash 的绝对配置目录。');
  }
  let magpie, clash, providerFile, profileFile, runtimeFile;
  try {
    magpie = await realpath(paths.magpie);
    providerFile = await safeFile(magpie, ['providers.json']);
  } catch {
    throw new Error('找不到 Magpie 的 providers.json。请检查配置目录，并先保存一个供应商。');
  }
  try {
    clash = await realpath(paths.clash);
    profileFile = await safeFile(clash, ['profiles.yaml']);
    runtimeFile = await safeFile(clash, ['clash-verge.yaml']);
  } catch {
    throw new Error('找不到 Clash 的订阅或运行配置。请检查 Clash 数据目录。');
  }
  const indexSource = await readFile(profileFile, 'utf8');
  const index = readProfileIndex(indexSource);
  let scriptFile;
  try {
    scriptFile = await safeFile(clash, ['profiles', index.scriptFile]);
  } catch {
    throw new Error('请先打开 Clash 的全局扩展脚本并保存一次。');
  }
  return { providerFile, profileFile, runtimeFile, scriptFile, index, indexSource };
}

export function readProviders(source) {
  const document = JSON.parse(source.replace(/^\uFEFF/u, ''));
  if (!Array.isArray(document?.providers) ||
      document.providers.some((provider) => !provider || typeof provider.id !== 'string') ||
      new Set(document.providers.map((provider) => provider.id)).size !== document.providers.length) {
    throw new Error('当前 Magpie 的供应商文件格式无法识别。');
  }
  return document;
}

export function visibleProviders(source) {
  return readProviders(source).providers
    .filter((provider) => !provider.hidden && !provider.quiet && !provider.forgot)
    .map((provider) => ({
      id: provider.id,
      name: provider.name || provider.id,
      hasOverrides: Boolean(Object.keys(provider.accountProxies || {}).length)
    }));
}

export function providerProxy(source, id) {
  const provider = readProviders(source).providers.find((entry) => entry.id === id);
  return provider ? { found: true, proxy: provider.proxy ?? null } : { found: false, proxy: null };
}

export function setProviderProxy(source, id, expected, next) {
  const document = readProviders(source);
  const provider = document.providers.find((entry) => entry.id === id);
  if (!provider) throw new Error('Magpie 中找不到该供应商，请刷新。');
  if ((provider.proxy ?? null) !== expected) {
    throw new Error('供应商代理已在 Magpie 中更改，请刷新后重试。');
  }
  if (expected === next) return source;
  if (next === null) delete provider.proxy;
  else provider.proxy = next;
  return JSON.stringify(document, null, 2) + '\n';
}

export async function sameFile(file, expected) {
  try {
    const current = await readFile(file, 'utf8');
    return current === expected;
  } catch (error) {
    if (error.code === 'ENOENT' && expected === null) return true;
    throw error;
  }
}

export async function writeFileIfCurrent(file, expected, next) {
  if (expected === next) return;
  const temp = join(dirname(file), '.magpie-clash-' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, next, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    if (!await sameFile(file, expected)) throw new Error('应用配置刚被修改，请刷新后重试。');
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function readOptional(file) {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function staleLock(path) {
  let owner;
  try {
    const text = await readFile(path, 'utf8');
    try { owner = JSON.parse(text); }
    catch { return Date.now() - (await stat(path)).mtimeMs > 60_000 ? text : null; }
    if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return null;
    try { process.kill(owner.pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return text; }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return null;
}

export function stateStore(directory) {
  const file = join(directory, 'magpie-clash-proxy.json');
  const journal = join(directory, 'magpie-clash-transaction.json');
  const lock = join(directory, 'magpie-clash.lock');
  return {
    async withLock(action) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const owner = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
      for (let attempt = 0; attempt < 25; attempt++) {
        try {
          await writeFile(lock, owner, { flag: 'wx', encoding: 'utf8', mode: 0o600 });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const stale = await staleLock(lock);
          if (stale !== null && await readOptional(lock) === stale) await rm(lock, { force: true });
          await delay(80);
          continue;
        }
        try { return await action(); }
        finally {
          if (await readOptional(lock) === owner) await rm(lock, { force: true });
        }
      }
      throw new Error('另一个 Magpie 进程正在读取或应用代理设置，请稍后重试。');
    },
    async read() {
      const bytes = await readOptional(file);
      const data = bytes !== null ? JSON.parse(bytes) : {
        version: 1,
        ...defaultDirectories(),
        controller: '',
        routes: {}
      };
      if (data.version !== 1 || !data.routes || Array.isArray(data.routes)) {
        throw new Error('插件状态文件格式无法识别。');
      }
      return { bytes, data };
    },
    async write(previous, data) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFileIfCurrent(file, previous, JSON.stringify(data, null, 2) + '\n');
    },
    async readJournal() {
      const bytes = await readOptional(journal);
      return bytes === null ? null : JSON.parse(bytes);
    },
    async prepare(data) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(journal, JSON.stringify(data), { flag: 'wx', encoding: 'utf8', mode: 0o600 });
    },
    async backupScript(bytes) {
      const backups = join(directory, 'backups');
      await mkdir(backups, { recursive: true, mode: 0o700 });
      await writeFile(join(backups, randomUUID() + '.js'), bytes, {
        flag: 'wx', encoding: 'utf8', mode: 0o600
      });
    },
    async clearJournal() { await rm(journal, { force: true }); }
  };
}
