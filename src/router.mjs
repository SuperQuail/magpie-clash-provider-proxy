import { readFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import {
  availableTargets, extractUserScript, findController, identifiers, publicSelections, readRuntime, reject,
  renderRuntime, renderScript, restoreSelections, routesFor, typedTarget
} from './clash.mjs';
import {
  applicationFiles, providerProxy, sameFile, setProviderProxy, stateStore,
  visibleProviders, writeFileIfCurrent
} from './config-files.mjs';

function requireId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,79}$/iu.test(id)) {
    throw new Error('Magpie 供应商 ID 无效。');
  }
}

function proxyUrl(port) { return 'http://127.0.0.1:' + port; }
function assigned(routes, id) { return Object.hasOwn(routes, id) ? routes[id] : null; }

async function portFree(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

async function portReady(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (result) => { socket.destroy(); resolve(result); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(1_000, () => finish(false));
  });
}

async function choosePort(routes) {
  const used = new Set(Object.values(routes).map((route) => route.port));
  for (let port = 17891; port <= 17989; port++) {
    if (!used.has(port) && await portFree(port)) return port;
  }
  throw new Error('找不到可用的本地代理端口。');
}

export class ProviderRouter {
  #pending = Promise.resolve();
  #store;
  #findController;
  #applyReconciled;

  constructor(directory, options = {}) {
    this.#store = stateStore(directory);
    this.#findController = options.findController || findController;
    this.#applyReconciled = options.portReady || portReady;
  }

  run(task) {
    const result = this.#pending.then(() => this.#store.withLock(task));
    this.#pending = result.catch(() => {});
    return result;
  }

  async context(data) {
    const files = await applicationFiles(data);
    const [runtime, script, providers] = await Promise.all([
      readFile(files.runtimeFile, 'utf8'),
      readFile(files.scriptFile, 'utf8'),
      readFile(files.providerFile, 'utf8')
    ]);
    const controller = await this.#findController(readRuntime(runtime), data.controller);
    return { files, runtime, script, providers, controller };
  }

  async configure(paths) {
    return this.run(async () => {
      await this.#recover();
      const current = await this.#store.read();
      if (Object.keys(current.data.routes).length &&
          (paths.magpie !== current.data.magpie || paths.clash !== current.data.clash)) {
        throw new Error('更换配置目录前，请先解除该插件管理的供应商。');
      }
      if (typeof paths.controller !== 'string' || paths.controller.length > 100) {
        throw new Error('请输入本机控制器地址，例如 127.0.0.1:9097。');
      }
      const next = {
        ...current.data,
        magpie: String(paths.magpie || '').trim(),
        clash: String(paths.clash || '').trim(),
        controller: paths.controller.trim()
      };
      await this.context(next);
      await this.#store.write(current.bytes, next);
    });
  }

  async status() {
    return this.run(async () => {
      const disk = await this.#store.read();
      const setup = { magpie: disk.data.magpie, clash: disk.data.clash, controller: disk.data.controller };
      try {
        const { current, context, have } = await this.#reconcile();
        return {
          setup, online: true, targets: availableTargets(have),
          providers: visibleProviders(context.providers).map((provider) => {
            const route = assigned(current.data.routes, provider.id);
            if (!route) return provider;
            const { selector } = identifiers(provider.id);
            return {
              ...provider,
              route: {
                target: route.target,
                port: route.port,
                paused: route.paused || !have[selector] ||
                  providerProxy(context.providers, provider.id).proxy !== proxyUrl(route.port),
                bound: providerProxy(context.providers, provider.id).proxy === proxyUrl(route.port)
              }
            };
          })
        };
      } catch (error) {
        return { setup, online: false, providers: [], targets: [], message: publicError(error) };
      }
    });
  }

  async maintain() {
    return this.run(async () => {
      const state = await this.#store.read();
      if (!Object.keys(state.data.routes).length && !await this.#store.readJournal()) return;
      await this.#reconcile();
    });
  }

  async choose(id, target) {
    return this.run(async () => {
      requireId(id);
      const { current, context, have } = await this.#reconcile();
      if (!visibleProviders(context.providers).some((provider) => provider.id === id)) {
        throw new Error('请先在 Magpie 中保存该供应商。');
      }
      if (!typedTarget(have, target)) throw new Error('该出口已不可用，请刷新后重选。');
      const previous = assigned(current.data.routes, id);
      const selected = { name: target.name, kind: target.kind };
      if (previous) {
        const actual = providerProxy(context.providers, id).proxy;
        if (actual !== proxyUrl(previous.port)) {
          throw new Error('供应商代理已手动改动。请先解除插件管理，再重新连接。');
        }
        const { selector } = identifiers(id);
        const choices = have[selector]?.all;
        const next = structuredClone(current.data);
        next.routes[id] = { ...previous, target: selected, paused: false, pauseApplied: false };
        if (selected.kind === 'direct' && choices?.includes(reject) && !choices.includes(selected.name)) {
          await this.#changeInstallation(current, context, next, id);
          return;
        }
        if (!choices?.includes(selected.name)) {
          throw new Error('Clash 缺少该供应商入口。请重新激活订阅，或解除后重新连接。');
        }
        try {
          await context.controller.select(selector, selected.name);
          if ((await context.controller.proxies())[selector]?.now !== selected.name) {
            throw new Error('Clash 没有保留供应商出口。');
          }
          await this.#store.write(current.bytes, next);
        } catch (error) {
          await context.controller.select(selector, previous.paused ? reject : previous.target.name)
            .catch(() => context.controller.select(selector, reject)).catch(() => {});
          throw error;
        }
        return;
      }
      const next = structuredClone(current.data);
      next.routes[id] = {
        port: await choosePort(current.data.routes),
        target: selected,
        previousProxy: providerProxy(context.providers, id).proxy,
        paused: false
      };
      await this.#changeInstallation(current, context, next, id);
    });
  }

  async disconnect(id) {
    return this.run(async () => {
      requireId(id);
      const { current, context } = await this.#reconcile();
      if (!assigned(current.data.routes, id)) return;
      const next = structuredClone(current.data);
      delete next.routes[id];
      await this.#changeInstallation(current, context, next, id);
    });
  }

  async #changeInstallation(current, context, next, id) {
    const before = assigned(current.data.routes, id);
    const after = assigned(next.routes, id);
    const provider = providerProxy(context.providers, id);
    const ownsBinding = provider.found && (!before || provider.proxy === proxyUrl(before.port));
    const nextProxy = after ? proxyUrl(after.port) : before.previousProxy;
    const script = renderScript(context.script, routesFor(next.routes));
    const live = await context.controller.call('GET', '/configs');
    const originalSelections = await publicSelections(context.controller);
    const runtime = renderRuntime(context.runtime, routesFor(next.routes),
      routesFor(current.data.routes), live);
    const journal = {
      version: 1, id, before: current.data, next,
      scriptBefore: context.script, scriptAfter: script,
      originalSelections,
      binding: ownsBinding ? { before: provider.proxy, after: nextProxy } : null
    };
    if (!await sameFile(context.files.profileFile, context.files.indexSource) ||
        !await sameFile(context.files.runtimeFile, context.runtime)) {
      throw new Error('Clash 刚切换了订阅，请刷新后重试。');
    }
    await this.#store.backupScript(context.script);
    await this.#store.prepare(journal);
    try {
      if (before && journal.binding) await this.#changeBinding(context.files, journal, true);
      await writeFileIfCurrent(context.files.scriptFile, context.script, script);
      if (!await sameFile(context.files.runtimeFile, context.runtime)) {
        throw new Error('Clash 刚重新生成了运行配置，请刷新后重试。');
      }
      await context.controller.reload(runtime);
      await restoreSelections(context.controller, originalSelections);
      await this.#verifyAndApply(context.controller, next.routes);
      if (after && journal.binding) await this.#changeBinding(context.files, journal, true);
      await this.#store.write(current.bytes, next);
    } catch (error) {
      try { await this.#rollback(journal); }
      catch {
        throw new Error(publicError(error) + ' 自动恢复尚未完成。恢复 Clash 连接后刷新即可重试。');
      }
      throw error;
    }
    await this.#store.clearJournal();
  }

  async #changeBinding(files, journal, forward) {
    const from = forward ? journal.binding.before : journal.binding.after;
    const to = forward ? journal.binding.after : journal.binding.before;
    const source = await readFile(files.providerFile, 'utf8');
    const actual = providerProxy(source, journal.id);
    if (!actual.found || actual.proxy === to) return;
    if (!forward && actual.proxy !== from) return; // A later manual change has priority.
    const updated = setProviderProxy(source, journal.id, from, to);
    await writeFileIfCurrent(files.providerFile, source, updated);
    if (providerProxy(await readFile(files.providerFile, 'utf8'), journal.id).proxy !== to) {
      throw new Error('Magpie 没有保留供应商代理设置。');
    }
  }

  async #verifyAndApply(controller, routes) {
    const have = await controller.proxies();
    for (const [id, route] of Object.entries(routes)) {
      const { selector } = identifiers(id);
      if (!have[selector]?.all?.includes(reject) || !await this.#applyReconciled(route.port)) {
        throw new Error('Clash 未成功应用供应商的选择组或端口。');
      }
      const target = !route.paused && typedTarget(have, route.target) &&
        have[selector].all.includes(route.target.name) ? route.target.name : reject;
      if (!route.paused && target === reject) {
        throw new Error('Clash 中的指定出口在应用过程中发生变化。');
      }
      await controller.select(selector, target);
      if ((await controller.proxies())[selector]?.now !== target) {
        throw new Error('Clash 没有保留供应商出口。');
      }
    }
  }

  async #recover() {
    const journal = await this.#store.readJournal();
    if (!journal) return;
    if (journal.version !== 1) throw new Error('存在无法识别的安装恢复记录。');
    const current = await this.#store.read();
    if (JSON.stringify(journal.next) === JSON.stringify(current.data)) {
      await this.#store.clearJournal();
      return;
    }
    await this.#rollback(journal);
  }

  async #rollback(journal) {
    const context = await this.context(journal.before);
    if (journal.binding) await this.#changeBinding(context.files, journal, false);
    if (context.script === journal.scriptAfter) {
      await writeFileIfCurrent(context.files.scriptFile, journal.scriptAfter, journal.scriptBefore);
    }
    const live = await context.controller.call('GET', '/configs');
    await context.controller.reload(renderRuntime(context.runtime, routesFor(journal.before.routes),
      routesFor({ ...journal.before.routes, ...journal.next.routes }), live,
      extractUserScript(journal.scriptBefore).version));
    await restoreSelections(context.controller, journal.originalSelections || {});
    await this.#verifyAndApply(context.controller, journal.before.routes);
    await this.#store.clearJournal();
  }

  async #reconcile() {
    await this.#recover();
    let current = await this.#store.read();
    const context = await this.context(current.data);
    const have = await context.controller.proxies();
    const next = structuredClone(current.data);
    let changed = false;
    for (const [id, route] of Object.entries(next.routes)) {
      const { selector } = identifiers(id);
      const group = have[selector];
      const present = group?.all?.includes(route.target.name) && typedTarget(have, route.target);
      if (!present && !route.paused) {
        route.paused = true;
        route.pauseApplied = false;
        changed = true;
      }
    }
    if (changed) {
      await this.#store.write(current.bytes, next);
      current = await this.#store.read();
    }
    const applied = structuredClone(current.data);
    let recorded = false;
    for (const [id, route] of Object.entries(applied.routes)) {
      const { selector } = identifiers(id);
      const group = have[selector];
      const expected = route.paused ? reject : route.target.name;
      if (group?.all?.includes(expected) &&
          (group.now !== expected || (route.paused && !route.pauseApplied))) {
        await context.controller.select(selector, expected);
        group.now = expected;
        if (route.paused && !route.pauseApplied) {
          route.pauseApplied = true;
          recorded = true;
        }
      }
    }
    if (recorded) {
      await this.#store.write(current.bytes, applied);
      current = await this.#store.read();
    }
    return { current, context, have };
  }
}

export function publicError(error) {
  const text = error instanceof Error ? error.message : String(error);
  return /^[\u4e00-\u9fff]/u.test(text) ? text : '无法访问本地应用配置或控制器。请检查插件的应用目录和权限。';
}
