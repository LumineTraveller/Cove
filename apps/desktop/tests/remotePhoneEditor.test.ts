import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPhoneEditor } from '../src/features/remote-control/phoneEditor';

function fixture() {
  const editor = Object.assign(new EventTarget(), {
    value: '',
    setAttribute() {},
    removeAttribute() {},
    ownerDocument: { activeElement: null as unknown, hasFocus: () => true, hidden: false },
  });
  editor.ownerDocument.activeElement = editor;
  const text: string[] = [];
  const destroy = bindPhoneEditor(editor as unknown as HTMLTextAreaElement, edit => text.push(edit.text));
  const fire = (type: string, fields = {}) => editor.dispatchEvent(Object.assign(new Event(type), fields));
  const key = (key: string, fields = {}) => {
    let stopped = false;
    fire('keydown', { key, code: key, ...fields, stopPropagation: () => { stopped = true } });
    return stopped;
  };
  return { editor, text, fire, key, destroy };
}

test('only confirmed text crosses the wire, with either Chromium composition ordering', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  t.after(f.destroy);
  assert.equal(f.key('n', { keyCode: 229 }), true);
  f.fire('compositionstart');
  f.editor.value = 'nihao';
  f.fire('input', { isComposing: true });
  assert.equal(f.key('Enter'), true);
  assert.equal(f.key('ArrowDown'), true);
  assert.equal(f.key('F11'), false);
  assert.deepEqual(f.text, []);
  f.editor.value = '你好';
  f.fire('input', { isComposing: true });
  f.fire('compositionend', { data: '你好' });
  t.mock.timers.tick(1);
  f.fire('compositionstart');
  f.editor.value = '世界。';
  f.fire('compositionend', { data: '世界。' });
  f.fire('input', { isComposing: false });
  t.mock.timers.tick(1);
  assert.deepEqual(f.text, ['你好', '世界。']);
  assert.equal(f.editor.value, '');
  assert.equal(f.key('a'), true);
  f.editor.value = 'a';
  f.fire('input');
  assert.deepEqual(f.text, ['你好', '世界。', 'a']);
  assert.equal(f.key('ArrowDown'), false);
  assert.equal(f.key('Enter'), false);
  assert.equal(f.key('Backspace'), false);
  assert.equal(f.key('v', { ctrlKey: true }), false);
});

test('cancel, loss of focus, teardown and late events drop incomplete edits', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  for (const event of ['cancel', 'blur', 'hidden', 'destroy']) {
    f.fire('compositionstart');
    f.editor.value = '输入中';
    f.fire('compositionend', { data: event === 'cancel' ? '' : f.editor.value });
    if (event === 'blur') f.fire('blur');
    if (event === 'hidden') f.editor.ownerDocument.hidden = true;
    if (event === 'destroy') f.destroy();
    t.mock.timers.tick(1);
    f.editor.ownerDocument.hidden = false;
    assert.deepEqual(f.text, []);
  }
  f.editor.value = 'late';
  f.fire('input');
  assert.deepEqual(f.text, []);
});
