package com.covemobile

import android.accessibilityservice.AccessibilityService
import android.os.Build
import android.os.SystemClock
import android.text.InputType
import android.view.KeyEvent

/** Key edges and committed IME edits use the focused editor's write-only
 * operations. Older Android versions use the on-screen keyboard. */
internal class RemoteKeys(private val service: AccessibilityService) {
  private val modifiers = mutableSetOf<String>()

  fun reset() = modifiers.clear()

  fun commit(text: String) {
    if (Build.VERSION.SDK_INT < 33 || !validCommit(text)) return
    val ime = service.inputMethod ?: return
    val type = ime.currentInputEditorInfo?.inputType ?: return
    if (type == InputType.TYPE_NULL || isPassword(type)) return
    ime.currentInputConnection?.commitText(text, 1, null)
  }

  fun send(code: String, down: Boolean) {
    if (code in modifierMasks) {
      if (down) modifiers.add(code) else modifiers.remove(code)
      return
    }
    if (!down) return
    when (code) {
      "Escape" -> service.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
      "Home" -> service.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME)
      else -> sendToEditor(code)
    }
  }

  private fun sendToEditor(code: String) {
    if (Build.VERSION.SDK_INT < 33) return
    val ime = service.inputMethod ?: return
    val editor = ime.currentInputEditorInfo ?: return
    if (isPassword(editor.inputType)) return
    val connection = ime.currentInputConnection ?: return
    val key = when {
      code.length == 4 && code.startsWith("Key") && code.last() in 'A'..'Z' ->
        KeyEvent.KEYCODE_A + (code.last() - 'A')
      (code.startsWith("Digit") || code.startsWith("Numpad")) && code.last() in '0'..'9' ->
        KeyEvent.KEYCODE_0 + (code.last() - '0')
      else -> keyCodes[code] ?: return
    }
    val flags = modifiers.fold(0) { mask, modifier -> mask or (modifierMasks[modifier] ?: 0) }
    val now = SystemClock.uptimeMillis()
    for (action in intArrayOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP))
      connection.sendKeyEvent(KeyEvent(now, now, action, key, 0, flags))
  }

  companion object {
    private val unsafeText = Regex("[\\x00-\\x1f\\x7f-\\x9f\\u2028-\\u202e\\u2066-\\u2069\\ud800-\\udfff]")
    fun validCommit(text: String) = text.length in 1..256 && !unsafeText.containsMatchIn(text)

    fun isPassword(inputType: Int): Boolean {
      val variation = inputType and InputType.TYPE_MASK_VARIATION
      return when (inputType and InputType.TYPE_MASK_CLASS) {
        InputType.TYPE_CLASS_TEXT -> variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
          variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD ||
          variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
        InputType.TYPE_CLASS_NUMBER -> variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
        else -> false
      }
    }

    private val modifierMasks = mapOf(
      "ShiftLeft" to KeyEvent.META_SHIFT_ON, "ShiftRight" to KeyEvent.META_SHIFT_ON,
      "ControlLeft" to KeyEvent.META_CTRL_ON, "ControlRight" to KeyEvent.META_CTRL_ON,
      "AltLeft" to KeyEvent.META_ALT_ON, "AltRight" to KeyEvent.META_ALT_ON,
    )
    private val keyCodes = mapOf(
      "Backspace" to KeyEvent.KEYCODE_DEL, "Delete" to KeyEvent.KEYCODE_FORWARD_DEL,
      "ArrowLeft" to KeyEvent.KEYCODE_DPAD_LEFT, "ArrowRight" to KeyEvent.KEYCODE_DPAD_RIGHT,
      "ArrowUp" to KeyEvent.KEYCODE_DPAD_UP, "ArrowDown" to KeyEvent.KEYCODE_DPAD_DOWN,
      "Enter" to KeyEvent.KEYCODE_ENTER, "NumpadEnter" to KeyEvent.KEYCODE_NUMPAD_ENTER,
      "Tab" to KeyEvent.KEYCODE_TAB, "Space" to KeyEvent.KEYCODE_SPACE,
      "Comma" to KeyEvent.KEYCODE_COMMA, "Period" to KeyEvent.KEYCODE_PERIOD,
      "Slash" to KeyEvent.KEYCODE_SLASH, "Backslash" to KeyEvent.KEYCODE_BACKSLASH,
      "Minus" to KeyEvent.KEYCODE_MINUS, "Equal" to KeyEvent.KEYCODE_EQUALS,
      "Semicolon" to KeyEvent.KEYCODE_SEMICOLON, "Quote" to KeyEvent.KEYCODE_APOSTROPHE,
      "Backquote" to KeyEvent.KEYCODE_GRAVE, "BracketLeft" to KeyEvent.KEYCODE_LEFT_BRACKET,
      "BracketRight" to KeyEvent.KEYCODE_RIGHT_BRACKET,
    )
  }
}
