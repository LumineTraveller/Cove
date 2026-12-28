import { useRef, useState } from 'react';
import { Check, LoaderCircle, RefreshCw } from 'lucide-react';
import { normalizeUpdateServerUrl } from '../../../../electron/update-server-url';
import type { UpdateSettings } from '../../../../electron/update-settings-types';

const PREFILL_STORAGE_KEY = 'cove:update-prefill-current-server';

export function readPrefillPreference() {
  try { return window.localStorage.getItem(PREFILL_STORAGE_KEY) !== 'off'; }
  catch { return true; }
}

export function UpdateSourceSettings({ settings, currentServerUrl, busy, loadError, onSaved, onCheck }: {
  settings: UpdateSettings | null;
  currentServerUrl?: string;
  busy: boolean;
  loadError: string;
  onSaved(settings: UpdateSettings): void;
  onCheck(): Promise<void>;
}) {
  const submitting = useRef(false);
  const [prefill, setPrefill] = useState(readPrefillPreference);
  const [editing, setEditing] = useState<{ savedUrl: string; value: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const savedUrl = settings?.serverUrl ?? '';
  const currentHttpsUrl = normalizeUpdateServerUrl(currentServerUrl) ?? '';
  const suggestedUrl = prefill ? currentHttpsUrl : '';
  const draft = settings ? (editing?.savedUrl === savedUrl ? editing.value : savedUrl || suggestedUrl) : '';
  const changed = draft !== savedUrl;
  const unavailable = !settings || busy || saving;

  const changePrefill = (enabled: boolean) => {
    setPrefill(enabled);
    if (enabled && !savedUrl && !draft.trim()) setEditing(null);
    setFeedback(null);
    try { window.localStorage.setItem(PREFILL_STORAGE_KEY, enabled ? 'on' : 'off'); }
    catch { /* The setting still applies for this view. */ }
  };

  const submit = async (check: boolean) => {
    if (unavailable || submitting.current) return;
    submitting.current = true;
    setFeedback(null);
    try {
      if (changed) {
        setSaving(true);
        const updater = window.coveUpdater;
        if (!updater?.saveSettings) throw new Error('请重启客户端后设置更新地址。');
        const result = await updater.saveSettings(draft);
        if (!result.ok) throw new Error(result.error ?? '保存失败，请重试。');
        if (!result.settings.serverUrl) changePrefill(false);
        setEditing(null);
        onSaved(result.settings);
        setFeedback({ error: false, message: result.settings.automaticEnabled
          ? '已保存，自动更新优先使用此服务器。' : '已保存，自动更新已关闭。' });
        setSaving(false);
      }
      // The main process uses only persisted settings. Never check the old
      // source while a displayed edit or suggestion is still being saved.
      if (check) await onCheck();
    } catch (error) {
      setFeedback({ error: true, message: error instanceof Error ? error.message : '保存失败，请重试。' });
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return <section className="update-source-settings" aria-label="更新来源设置">
    <form onSubmit={event => { event.preventDefault(); void submit(true); }}>
      <label className="field" htmlFor="update-server-url">
        <span>更新服务器地址</span>
        <input id="update-server-url" type="url" value={draft} placeholder="https://updates.example.com"
          autoComplete="off" spellCheck={false} disabled={unavailable}
          aria-describedby="update-server-help"
          onChange={event => { setEditing({ savedUrl, value: event.target.value }); setFeedback(null); }} />
      </label>
      {currentHttpsUrl && (
        <label className="update-source-prefill">
          <input type="checkbox" checked={prefill} disabled={unavailable}
            onChange={event => changePrefill(event.target.checked)} />
          <span>默认填入当前服务器地址</span>
        </label>
      )}
      <p id="update-server-help" className="update-source-help">
        {changed && draft.trim() ? '此地址尚未保存。' : ''}
        保存后优先从此服务器更新，失败时尝试 GitHub。保存空地址可关闭自动更新。
      </p>
      <div className="update-source-actions">
        <button type="submit" className="update-check-button" disabled={unavailable}>
          {busy || saving ? <LoaderCircle size={15} className="update-status-spin" /> : <RefreshCw size={15} />}
          {saving ? '保存中…' : busy ? '更新中…' : !settings ? '检查更新'
            : !draft.trim() ? (changed ? '清空地址并检查 GitHub' : '通过 GitHub 检查更新')
            : changed ? '保存并检查更新' : '检查更新'}
        </button>
        {changed && <button type="button" className="update-secondary-action" disabled={unavailable}
          onClick={() => void submit(false)}><Check size={15} />仅保存地址</button>}
      </div>
      {!settings && !loadError && <p className="update-source-help" role="status">正在读取更新设置…</p>}
      {loadError && <p className="update-action-error" role="alert">{loadError}</p>}
      {feedback && <p className={feedback.error ? 'update-action-error' : 'update-source-feedback'}
        role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
    </form>
  </section>;
}
