import { useRef } from 'react';
import { Activity, AlertTriangle, MinusCircle } from 'lucide-react';
import { providerInitials, providerState, serializeTarget } from '../api.js';
import { TargetSelect } from './TargetSelect.jsx';

function RouteIcon({ level }) {
  if (level === 'paused') {
    return <AlertTriangle className="icon" strokeWidth={1.75} aria-hidden="true" />;
  }
  if (level === 'active') {
    return <Activity className="icon" strokeWidth={1.8} aria-hidden="true" />;
  }
  return <MinusCircle className="icon" strokeWidth={1.7} aria-hidden="true" />;
}

export function ProviderCard({
  provider,
  targets,
  draftValue,
  hasDraft,
  isDropdownOpen,
  onDropdownOpenChange,
  onDraftChange,
  onApply,
  onDisconnect,
  onMissingSelection,
  applyNow,
  onApplyNowChange,
  busy
}) {
  const triggerRef = useRef(null);
  const saved = provider.route;
  const state = providerState(provider);

  const savedChoice = saved && !saved.paused ? serializeTarget(saved.target) : '';
  const rawChoice = hasDraft ? draftValue : savedChoice;
  const availableValues = new Set(targets.map((entry) => serializeTarget(entry)));
  const currentValue = availableValues.has(rawChoice) ? rawChoice : '';

  const isDirty = Boolean(currentValue) && currentValue !== savedChoice;
  const emphasizePrimary = !saved || saved.paused || isDirty;
  const controlDisabled = Boolean(saved && !saved.bound) || !targets.length;

  let badgeClass = 'status-badge';
  let badgeText = '未连接';
  if (state === 'attention') {
    badgeClass += ' is-paused';
    badgeText = !saved.bound ? '外部已变更' : '已暂停';
  } else if (state === 'connected') {
    if (saved.target.kind === 'direct') {
      badgeClass += ' is-direct';
      badgeText = '直连中';
    } else {
      badgeClass += ' is-connected';
      badgeText = '已连接';
    }
  }

  const level = saved?.paused || (saved && !saved.bound) ? 'paused' : saved ? 'active' : '';
  const outlet = saved?.target.kind === 'direct'
    ? '直连（DIRECT）'
    : saved
      ? (saved.target.kind === 'node' ? '节点 · ' : '代理组 · ') + saved.target.name
      : '';
  const statusText = !saved
    ? '未连接'
    : !saved.bound
      ? '代理设置已在 Magpie 中更改'
      : saved.paused
        ? '已暂停，请重新选择'
        : outlet;

  const cardClass =
    'provider' +
    (state === 'connected' ? ' is-connected' : state === 'attention' ? ' is-paused' : '');

  const handleSelect = (serialized, { applyNow: shouldApplyNow }) => {
    if (serialized === savedChoice) {
      onDraftChange(provider.id, null);
    } else {
      onDraftChange(provider.id, serialized);
    }
    if (shouldApplyNow) {
      onApply(provider, serialized);
    }
  };

  const handleApplyClick = () => {
    if (!currentValue) {
      onMissingSelection();
      triggerRef.current?.focus();
      return;
    }
    onApply(provider, currentValue);
  };

  return (
    <article className={cardClass} data-provider-id={provider.id}>
      <div className="card-head">
        <div className="card-identity">
          <div className="provider-avatar" aria-hidden="true">
            {providerInitials(provider.name)}
          </div>
          <div className="card-titles">
            <h2>{provider.name}</h2>
            <span className="port-tag">
              {saved?.port ? `127.0.0.1:${saved.port}` : provider.id}
            </span>
          </div>
        </div>
        <span className={badgeClass}>
          <span className="dot" aria-hidden="true" />
          <span>{badgeText}</span>
        </span>
      </div>

      <div className="identity">
        <p className={`route-line${level ? ` ${level}` : ''}`}>
          <RouteIcon level={level} />
          <span>{statusText}</span>
        </p>
        {saved?.paused && (
          <p className="meta-note">原选择 {saved.target.name}</p>
        )}
        {provider.hasOverrides && (
          <p className="meta-note">已有账号或 API Key 的专用代理设置优先。</p>
        )}
      </div>

      <div className="provider-form">
        <div className="picker-label-row">
          <span className="picker-label">目标出口</span>
          {isDirty && <span className="dirty-pill">待应用</span>}
        </div>

        <TargetSelect
          providerName={provider.name}
          targets={targets}
          value={currentValue}
          disabled={controlDisabled}
          isOpen={isDropdownOpen}
          onOpenChange={onDropdownOpenChange}
          onSelect={handleSelect}
          applyNow={applyNow}
          onApplyNowChange={onApplyNowChange}
          triggerRef={triggerRef}
        />

        <div className="card-actions">
          <button
            type="button"
            className={`btn btn-apply ${emphasizePrimary ? 'btn-primary' : 'btn-secondary'}`}
            disabled={controlDisabled || busy}
            onClick={handleApplyClick}
          >
            {saved ? '应用' : '安装并连接'}
          </button>
          {saved && (
            <button
              type="button"
              className="btn btn-danger-ghost"
              disabled={busy}
              onClick={() => onDisconnect(provider.id)}
            >
              解除
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
