import { sanitizeRemoteControlInput, type RemoteControlInput } from '@cove/client-core';

/** Keep the platform IME in charge of pre-edit and candidate navigation.
 * All other shortcuts/keys bubble to the ordinary remote keyboard handler. */
export function bindPhoneEditor(
  editor: HTMLTextAreaElement,
  emit: (event: Extract<RemoteControlInput, { type: 'text' }>) => void,
) {
  let composing = false;
  let pending: ReturnType<typeof setTimeout> | null = null;
  const reset = () => {
    if (pending !== null) clearTimeout(pending);
    pending = null;
    composing = false;
    editor.removeAttribute('data-composing');
    editor.value = '';
  };
  const commit = () => {
    const value = editor.value;
    reset();
    const doc = editor.ownerDocument;
    if (!value || doc.hidden || !doc.hasFocus() || doc.activeElement !== editor) return;
    const edit = sanitizeRemoteControlInput({ type: 'text', text: value });
    if (edit?.type === 'text') emit(edit);
  };
  const start = () => {
    if (pending !== null) commit();
    composing = true;
    editor.setAttribute('data-composing', 'true');
  };
  const end = (event: CompositionEvent) => {
    if (!composing || !event.data) { reset(); return; }
    composing = false;
    // Chromium can deliver the final input on either side of compositionend.
    // A synchronous final input consumes the value and clears this timer.
    pending = setTimeout(commit, 0);
  };
  const input = (event: Event) => {
    if (composing || (event as InputEvent).isComposing) return;
    commit();
  };
  const key = (event: KeyboardEvent) => {
    if (event.code === 'F11') return;
    if (composing || event.isComposing || event.keyCode === 229 ||
        event.key === 'Process' || event.key === 'Dead' ||
        (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey)) {
      // Allow the browser to edit the local pre-edit buffer, but do not send
      // the virtual keys a second time from React's surface key handlers.
      event.stopPropagation();
    }
  };
  const prevent = (event: Event) => event.preventDefault();
  editor.addEventListener('compositionstart', start);
  editor.addEventListener('compositionend', end);
  editor.addEventListener('input', input);
  editor.addEventListener('keydown', key);
  editor.addEventListener('paste', prevent);
  editor.addEventListener('drop', prevent);
  editor.addEventListener('blur', reset);
  return () => {
    editor.removeEventListener('compositionstart', start);
    editor.removeEventListener('compositionend', end);
    editor.removeEventListener('input', input);
    editor.removeEventListener('keydown', key);
    editor.removeEventListener('paste', prevent);
    editor.removeEventListener('drop', prevent);
    editor.removeEventListener('blur', reset);
    reset();
  };
}
