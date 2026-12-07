import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Search, Settings, X } from 'lucide-react';
import { api, matchesTokens, providerState } from './api.js';
import { ProviderCard } from './components/ProviderCard.jsx';
import { SetupPanel } from './components/SetupPanel.jsx';

const FILTER_TABS = [
  { key: 'all', label: '全部' },
  { key: 'connected', label: '已连接' },
  { key: 'unconnected', label: '未连接' },
  { key: 'attention', label: '需处理' }
];

export function App() {
  const [view, setView] = useState(null);
  const [busy, setBusy] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupForm, setSetupForm] = useState({ magpie: '', clash: '', controller: '' });
  const [providerQuery, setProviderQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [drafts, setDrafts] = useState(() => new Map());
  const [openDropdownId, setOpenDropdownId] = useState(null);
  const [applyNow, setApplyNow] = useState(false);
  const [notice, setNotice] = useState({ text: '', kind: '' });

  const generationRef = useRef(0);
  const setupInitializedRef = useRef(false);
  const noticeTimerRef = useRef(0);
  const busyRef = useRef(false);
  const openDropdownRef = useRef(null);
  const searchInputRef = useRef(null);

  busyRef.current = busy;
  openDropdownRef.current = openDropdownId;

  const showNotice = useCallback((text, kind = '') => {
    clearTimeout(noticeTimerRef.current);
    setNotice({ text: text || '', kind });
    if (text && kind === 'is-success') {
      noticeTimerRef.current = window.setTimeout(() => {
        setNotice((prev) => (prev.text === text ? { text: '', kind: '' } : prev));
      }, 5500);
    }
  }, []);

  useEffect(() => () => clearTimeout(noticeTimerRef.current), []);

  useEffect(() => {
    if (busy) document.body.setAttribute('aria-busy', 'true');
    else document.body.removeAttribute('aria-busy');
  }, [busy]);

  const load = useCallback(async () => {
    const current = ++generationRef.current;
    const nextView = await api('./api/status');
    if (current !== generationRef.current) return;
    setView(nextView);
    if (!setupInitializedRef.current && nextView.setup) {
      setupInitializedRef.current = true;
      setSetupForm({
        magpie: nextView.setup.magpie || '',
        clash: nextView.setup.clash || '',
        controller: nextView.setup.controller || ''
      });
    }
    if (!nextView.online) {
      setSetupOpen(true);
    }
  }, []);

  const act = useCallback(
    async (work, successMessage) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      showNotice('正在处理…', '');
      try {
        await work();
        await load();
        showNotice(successMessage, 'is-success');
      } catch (error) {
        showNotice(error.message || '操作失败。', 'paused');
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [load, showNotice]
  );

  // Initial fetch & 3-second polling (paused while busy or dropdown is open)
  useEffect(() => {
    load().catch((error) => showNotice(error.message || '加载失败。', 'paused'));
    const timer = window.setInterval(() => {
      if (!busyRef.current && openDropdownRef.current === null) {
        load().catch(() => {});
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [load, showNotice]);

  const providers = useMemo(() => (view?.online ? view.providers : []), [view]);
  const targets = useMemo(() => (view?.online ? view.targets : []), [view]);

  const stats = useMemo(() => {
    let connected = 0;
    let attention = 0;
    let unconnected = 0;
    for (const provider of providers) {
      const state = providerState(provider);
      if (state === 'connected') connected++;
      else if (state === 'attention') attention++;
      else unconnected++;
    }
    return {
      total: providers.length,
      connected,
      unconnected,
      attention,
      targets: targets.length
    };
  }, [providers, targets]);

  const visibleProviders = useMemo(() => {
    return providers.filter((provider) => {
      if (statusFilter !== 'all' && providerState(provider) !== statusFilter) {
        return false;
      }
      if (!providerQuery.trim()) return true;
      const parts = [
        provider.name,
        provider.id,
        provider.route?.target?.name || '',
        provider.route?.target?.kind === 'direct' ? '直连 direct' : '',
        provider.route?.port ? String(provider.route.port) : ''
      ];
      return matchesTokens(parts.join(' '), providerQuery);
    });
  }, [providers, statusFilter, providerQuery]);

  const setupHint = view?.setup?.controller
    ? `控制器 ${view.setup.controller}`
    : view?.online
      ? '已自动发现本机 Clash 控制器'
      : '请检查 Magpie 与 Clash 配置目录及控制器';

  const handleFieldChange = (field, value) => {
    setSetupForm((prev) => ({ ...prev, [field]: value }));
  };

  const handleSetupSubmit = () => {
    void act(async () => {
      await api('./api/setup', setupForm);
      setSetupOpen(false);
    }, '已连接本机 Clash。');
  };

  const handleDraftChange = useCallback((providerId, serializedOrNull) => {
    setDrafts((prev) => {
      const next = new Map(prev);
      if (serializedOrNull === null) next.delete(providerId);
      else next.set(providerId, serializedOrNull);
      return next;
    });
  }, []);

  const handleApply = useCallback(
    (provider, targetJson) => {
      if (!targetJson) {
        showNotice('请先选择出口。', 'paused');
        return;
      }
      const wasSaved = Boolean(provider.route);
      void act(
        async () => {
          await api('./api/choose', { provider: provider.id, target: JSON.parse(targetJson) });
          setDrafts((prev) => {
            if (!prev.has(provider.id)) return prev;
            const next = new Map(prev);
            next.delete(provider.id);
            return next;
          });
        },
        wasSaved ? '已更新供应商出口。' : '已安装并连接供应商。'
      );
    },
    [act, showNotice]
  );

  const handleDisconnect = useCallback(
    (providerId) => {
      void act(
        () => api('./api/disconnect', { provider: providerId }),
        '已解除该供应商的插件管理。'
      );
    },
    [act]
  );

  const handleResetFilters = () => {
    setProviderQuery('');
    setStatusFilter('all');
    searchInputRef.current?.focus();
  };

  const connClass = !view ? 'is-loading' : view.online ? 'is-online' : 'is-offline';
  const connLabel = !view ? '检测连接中' : view.online ? 'Clash 已连接' : 'Clash 未连接';

  const filterCounts = {
    all: stats.total,
    connected: stats.connected,
    unconnected: stats.unconnected,
    attention: stats.attention
  };

  return (
    <>
      <main className="shell">
        <header className="topbar">
          <div className="brand">
            <div className="title-row">
              <h1>供应商节点</h1>
              <span id="connection-pill" className={`conn-pill ${connClass}`}>
                <span className="dot" aria-hidden="true" />
                <span id="connection-text">{connLabel}</span>
              </span>
            </div>
          </div>
          <div className="topbar-actions">
            <button
              id="toggle-setup"
              type="button"
              className={`btn btn-secondary${setupOpen ? ' is-open' : ''}`}
              aria-expanded={setupOpen}
              aria-controls="setup"
              onClick={() => setSetupOpen((prev) => !prev)}
            >
              <Settings className="icon" strokeWidth={1.75} aria-hidden="true" />
              <span>连接设置</span>
            </button>
            <button
              id="refresh"
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => void act(async () => {}, '列表已刷新。')}
            >
              <RefreshCw
                className={`icon icon-refresh${busy ? ' is-spinning' : ''}`}
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span>刷新</span>
            </button>
          </div>
        </header>

        <section className="overview" aria-label="运行概览">
          <div className="stat-card">
            <span className="stat-label">供应商</span>
            <strong id="stat-total" className="stat-value">{stats.total}</strong>
          </div>
          <div className="stat-card">
            <span className="stat-label">已连接</span>
            <strong id="stat-connected" className="stat-value is-accent">{stats.connected}</strong>
          </div>
          <div className="stat-card">
            <span className="stat-label">需处理</span>
            <strong
              id="stat-attention"
              className={`stat-value${stats.attention > 0 ? ' is-warn' : ''}`}
            >
              {stats.attention}
            </strong>
          </div>
          <div className="stat-card">
            <span className="stat-label">可用出口</span>
            <strong id="stat-targets" className="stat-value">{stats.targets}</strong>
          </div>
        </section>

        <SetupPanel
          open={setupOpen}
          onToggle={() => setSetupOpen((prev) => !prev)}
          hint={setupHint}
          formValues={setupForm}
          onChangeField={handleFieldChange}
          onSubmit={handleSetupSubmit}
          busy={busy}
        />

        <div className="controls-bar" aria-label="筛选供应商">
          <div className="search-box">
            <Search className="icon search-icon" strokeWidth={1.75} aria-hidden="true" />
            <input
              ref={searchInputRef}
              id="provider-search"
              type="search"
              value={providerQuery}
              onChange={(e) => setProviderQuery(e.target.value)}
              placeholder="搜索供应商名称或已选出口…"
              autoComplete="off"
              aria-label="搜索供应商"
            />
            {providerQuery && (
              <button
                id="clear-provider-search"
                type="button"
                className="icon-clear"
                aria-label="清除搜索"
                onClick={() => {
                  setProviderQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <X className="icon" strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
          </div>

          <div id="status-filters" className="filter-tabs" role="tablist" aria-label="按连接状态筛选">
            {FILTER_TABS.map((tab) => {
              const active = statusFilter === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`filter-tab${active ? ' is-active' : ''}`}
                  onClick={() => setStatusFilter(tab.key)}
                >
                  {tab.label}{' '}
                  <span className="tab-count">{filterCounts[tab.key]}</span>
                </button>
              );
            })}
          </div>
        </div>

        <section id="providers" className="provider-grid" aria-label="供应商">
          {!view ? (
            <div className="empty">
              <p className="empty-title">正在加载供应商与节点…</p>
            </div>
          ) : !view.online ? (
            <div className="empty">
              <p className="empty-title">无法连接到本地环境</p>
              {view.message && <p className="empty-desc">{view.message}</p>}
            </div>
          ) : !providers.length ? (
            <div className="empty">
              <p className="empty-title">暂无可配置的供应商</p>
              <p className="empty-desc">请先在 Magpie 中保存一个供应商，再刷新。</p>
            </div>
          ) : !visibleProviders.length ? (
            <div className="empty">
              <p className="empty-title">没有匹配的供应商</p>
              <p className="empty-desc">尝试调整搜索关键词或切换上方的状态筛选。</p>
              <button type="button" className="btn btn-secondary" onClick={handleResetFilters}>
                清除筛选条件
              </button>
            </div>
          ) : (
            visibleProviders.map((provider) => (
              <ProviderCard
                key={provider.id}
                provider={provider}
                targets={targets}
                draftValue={drafts.get(provider.id) || ''}
                hasDraft={drafts.has(provider.id)}
                isDropdownOpen={openDropdownId === provider.id}
                onDropdownOpenChange={(open) =>
                  setOpenDropdownId(open ? provider.id : null)
                }
                onDraftChange={handleDraftChange}
                onApply={handleApply}
                onDisconnect={handleDisconnect}
                onMissingSelection={() => showNotice('请先选择出口。', 'paused')}
                applyNow={applyNow}
                onApplyNowChange={setApplyNow}
                busy={busy}
              />
            ))
          )}
        </section>
      </main>

      <div className="toast-dock" aria-live="polite">
        <p id="notice" role="status" aria-live="polite" className={notice.kind}>
          {notice.text}
        </p>
      </div>
    </>
  );
}
