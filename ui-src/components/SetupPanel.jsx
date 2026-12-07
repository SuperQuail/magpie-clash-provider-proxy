import { useEffect, useRef } from 'react';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';

export function SetupPanel({
  open,
  onToggle,
  hint,
  formValues,
  onChangeField,
  onSubmit,
  busy
}) {
  const panelRef = useRef(null);
  const formRef = useRef(null);

  useEffect(() => {
    if (open && panelRef.current) {
      panelRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [open]);

  if (!open) return null;

  const handleSubmit = (event) => {
    event.preventDefault();
    if (!formRef.current?.reportValidity()) return;
    onSubmit();
  };

  return (
    <section ref={panelRef} id="setup" className="setup-panel" aria-label="本机连接设置">
      <button
        type="button"
        className="setup-summary"
        onClick={onToggle}
        aria-expanded={open}
      >
        <div className="setup-summary-left">
          <SlidersHorizontal className="icon" strokeWidth={1.75} aria-hidden="true" />
          <span className="setup-title">本机连接设置</span>
          <span id="setup-hint" className="setup-hint">{hint}</span>
        </div>
        <ChevronDown className="icon chevron is-open" strokeWidth={1.8} aria-hidden="true" />
      </button>

      <form ref={formRef} id="settings" className="settings-form" onSubmit={handleSubmit}>
        <div className="settings-grid">
          <label className="field">
            <span className="field-label">Magpie 配置目录</span>
            <input
              name="magpie"
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="C:\Users\...\magpie"
              value={formValues.magpie}
              onChange={(e) => onChangeField('magpie', e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">Clash 配置目录</span>
            <input
              name="clash"
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="C:\Users\...\clash-verge-rev"
              value={formValues.clash}
              onChange={(e) => onChangeField('clash', e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">Clash 本机控制器地址（留空自动检测）</span>
            <input
              name="controller"
              autoComplete="off"
              spellCheck={false}
              placeholder="127.0.0.1:9097"
              value={formValues.controller}
              onChange={(e) => onChangeField('controller', e.target.value)}
            />
          </label>
        </div>
        <div className="settings-footer">
          <span className="settings-note">
            仅接受本机地址或 Windows 命名管道；切换目录前需先解除已连接的供应商。
          </span>
          <button
            id="connect-settings"
            type="submit"
            className="btn btn-primary"
            disabled={busy}
          >
            检查连接
          </button>
        </div>
      </form>
    </section>
  );
}
