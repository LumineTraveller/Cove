package com.covemobile

import android.os.Build
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import kotlin.math.abs
import kotlin.math.min

internal fun InputDevice.externalController(): Boolean =
  !isVirtual && if (Build.VERSION.SDK_INT >= 29) isExternal
    else keyboardType == InputDevice.KEYBOARD_TYPE_ALPHABETIC || supportsSource(InputDevice.SOURCE_MOUSE)

internal fun InputDevice.externalKeyboard() = externalController() &&
  supportsSource(InputDevice.SOURCE_KEYBOARD) && keyboardType == InputDevice.KEYBOARD_TYPE_ALPHABETIC

internal fun InputDevice.externalMouse() = externalController() && supportsSource(InputDevice.SOURCE_MOUSE)

internal fun controllerKey(code: Int): String? = when (code) {
  in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z -> "Key" + ('A' + (code - KeyEvent.KEYCODE_A))
  in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> "Digit" + (code - KeyEvent.KEYCODE_0)
  in KeyEvent.KEYCODE_NUMPAD_0..KeyEvent.KEYCODE_NUMPAD_9 -> "Numpad" + (code - KeyEvent.KEYCODE_NUMPAD_0)
  in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F10 -> "F" + (code - KeyEvent.KEYCODE_F1 + 1)
  KeyEvent.KEYCODE_F12 -> "F12"
  KeyEvent.KEYCODE_ALT_LEFT -> "AltLeft"
  KeyEvent.KEYCODE_ALT_RIGHT -> "AltRight"
  KeyEvent.KEYCODE_CTRL_LEFT -> "ControlLeft"
  KeyEvent.KEYCODE_CTRL_RIGHT -> "ControlRight"
  KeyEvent.KEYCODE_SHIFT_LEFT -> "ShiftLeft"
  KeyEvent.KEYCODE_SHIFT_RIGHT -> "ShiftRight"
  KeyEvent.KEYCODE_META_LEFT -> "MetaLeft"
  KeyEvent.KEYCODE_META_RIGHT -> "MetaRight"
  KeyEvent.KEYCODE_CAPS_LOCK -> "CapsLock"
  KeyEvent.KEYCODE_ESCAPE -> "Escape"
  KeyEvent.KEYCODE_ENTER -> "Enter"
  KeyEvent.KEYCODE_TAB -> "Tab"
  KeyEvent.KEYCODE_SPACE -> "Space"
  KeyEvent.KEYCODE_DEL -> "Backspace"
  KeyEvent.KEYCODE_FORWARD_DEL -> "Delete"
  KeyEvent.KEYCODE_INSERT -> "Insert"
  KeyEvent.KEYCODE_MOVE_HOME -> "Home"
  KeyEvent.KEYCODE_MOVE_END -> "End"
  KeyEvent.KEYCODE_PAGE_UP -> "PageUp"
  KeyEvent.KEYCODE_PAGE_DOWN -> "PageDown"
  KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
  KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
  KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
  KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
  KeyEvent.KEYCODE_MINUS -> "Minus"
  KeyEvent.KEYCODE_EQUALS -> "Equal"
  KeyEvent.KEYCODE_LEFT_BRACKET -> "BracketLeft"
  KeyEvent.KEYCODE_RIGHT_BRACKET -> "BracketRight"
  KeyEvent.KEYCODE_BACKSLASH -> "Backslash"
  KeyEvent.KEYCODE_SEMICOLON -> "Semicolon"
  KeyEvent.KEYCODE_APOSTROPHE -> "Quote"
  KeyEvent.KEYCODE_COMMA -> "Comma"
  KeyEvent.KEYCODE_PERIOD -> "Period"
  KeyEvent.KEYCODE_SLASH -> "Slash"
  KeyEvent.KEYCODE_GRAVE -> "Backquote"
  KeyEvent.KEYCODE_NUMPAD_ADD -> "NumpadAdd"
  KeyEvent.KEYCODE_NUMPAD_SUBTRACT -> "NumpadSubtract"
  KeyEvent.KEYCODE_NUMPAD_MULTIPLY -> "NumpadMultiply"
  KeyEvent.KEYCODE_NUMPAD_DIVIDE -> "NumpadDivide"
  KeyEvent.KEYCODE_NUMPAD_DOT -> "NumpadDecimal"
  KeyEvent.KEYCODE_NUMPAD_ENTER -> "NumpadEnter"
  else -> null // Home, Back, F11, power and media keys stay local.
}

internal data class ControllerPoint(val x: Double, val y: Double) {
  fun fields() = mapOf("x" to x, "y" to y)
}

/** The unzoomed RTCView uses objectFit=contain. Ignore new presses in the bars,
 * but allow a drag to reach and lift on the last desktop pixel. */
internal class ControllerViewport(width: Int, height: Int, aspect: Double) {
  private val w = min(width.toDouble(), height * aspect)
  private val h = w / aspect
  private val left = (width - w) * .5
  private val top = (height - h) * .5

  fun at(x: Float, y: Float, clamp: Boolean): ControllerPoint? {
    if (!x.isFinite() || !y.isFinite() || !w.isFinite() || !h.isFinite() || w < 1 || h < 1) return null
    val dx = x - left
    val dy = y - top
    if (!clamp && (dx < -1 || dy < -1 || dx > w + 1 || dy > h + 1)) return null
    return ControllerPoint((dx / w).coerceIn(0.0, 1.0), (dy / h).coerceIn(0.0, 1.0))
  }
}

internal typealias ControllerPacket = Map<String, Any>

/** No Android text, clipboard or window contents enter the controller protocol. */
internal class ControllerInput(private val emit: (ControllerPacket) -> Unit) {
  private val heldKeys = mutableSetOf<String>()
  private var buttons = 0
  private var mouse: ControllerPoint? = null
  private val fingers = linkedMapOf<Int, ControllerPoint>()
  val touching get() = fingers.isNotEmpty()
  val dragging get() = buttons != 0
  val held get() = touching || dragging || heldKeys.isNotEmpty()

  fun key(keyCode: Int, action: Int, repeat: Int): Boolean {
    val code = controllerKey(keyCode) ?: return false
    if (action != KeyEvent.ACTION_UP && action != KeyEvent.ACTION_DOWN) return false
    val down = action == KeyEvent.ACTION_DOWN
    if (down && repeat > 0) {
      if (code !in heldKeys) return false
      if (KeyEvent.isModifierKey(keyCode)) return true
    } else if (down) {
      if (!heldKeys.add(code)) return true
    } else if (!heldKeys.remove(code)) return false
    emit(mapOf("type" to "key", "code" to code, "down" to down, "repeat" to (down && repeat > 0)))
    return true
  }

  fun mouse(event: MotionEvent, point: ControllerPoint?): Boolean {
    val action = event.actionMasked
    if (action == MotionEvent.ACTION_CANCEL) {
      releaseMouse()
      return true
    }
    if (point == null) return false
    if (action == MotionEvent.ACTION_SCROLL) {
      val dx = (event.getAxisValue(MotionEvent.AXIS_HSCROLL) * 120.0).coerceIn(-1200.0, 1200.0)
      val dy = (event.getAxisValue(MotionEvent.AXIS_VSCROLL) * -120.0).coerceIn(-1200.0, 1200.0)
      if (dx.isFinite() && dy.isFinite() && (abs(dx) >= 1 || abs(dy) >= 1))
        emit(point.fields() + mapOf("type" to "wheel", "deltaX" to dx, "deltaY" to dy))
      return true
    }
    if (action == MotionEvent.ACTION_HOVER_EXIT) return true
    val state = when {
      action == MotionEvent.ACTION_UP -> 0
      action == MotionEvent.ACTION_DOWN && event.buttonState == 0 -> MotionEvent.BUTTON_PRIMARY
      else -> event.buttonState and 7
    }
    if (state != buttons) setButtons(state, point)
    else if (mouse != point) emit(point.fields() + ("type" to "pointer"))
    mouse = point
    return true
  }

  private fun setButtons(next: Int, point: ControllerPoint) {
    val changed = buttons xor next
    for ((flag, name) in mouseButtons) if ((changed and flag) != 0)
      emit(point.fields() + mapOf("type" to "button", "button" to name, "down" to ((next and flag) != 0)))
    buttons = next
  }

  private fun releaseMouse() {
    mouse?.let { setButtons(0, it) }
    mouse = null
  }

  private fun frame(phase: String) {
    emit(mapOf("type" to "touch", "phase" to phase,
      "contacts" to fingers.map { (id, p) -> p.fields() + ("id" to id) }))
  }

  fun pulse() { if (touching) frame("move") }

  fun cancelTouch() {
    if (!touching) return
    fingers.clear()
    frame("cancel")
  }

  fun touch(event: MotionEvent, area: ControllerViewport) {
    val action = event.actionMasked
    if (action == MotionEvent.ACTION_CANCEL) { cancelTouch(); return }
    if (action == MotionEvent.ACTION_DOWN) cancelTouch()
    val index = event.actionIndex
    val starting = action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_POINTER_DOWN
    val ending = action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_POINTER_UP
    if (action != MotionEvent.ACTION_DOWN && !touching) return
    // Update known fingers by stable id. Android reorders array indices on UP.
    var moved = false
    for (i in 0 until event.pointerCount) {
      val id = event.getPointerId(i)
      if (!fingers.containsKey(id)) continue
      val point = area.at(event.getX(i), event.getY(i), true) ?: continue
      if (fingers[id] != point) { fingers[id] = point; moved = true }
    }
    if (moved) frame("move")
    val id = event.getPointerId(index)
    if (starting && id in 0..31 && fingers.size < 10 && !fingers.containsKey(id)) {
      fingers[id] = area.at(event.getX(index), event.getY(index), false) ?: return
      frame("start")
    } else if (ending && fingers.remove(id) != null) {
      if (action == MotionEvent.ACTION_UP && touching) cancelTouch() else frame("end")
    }
    if (action == MotionEvent.ACTION_UP) cancelTouch()
  }

  fun reset() {
    cancelTouch()
    releaseMouse()
    for (code in heldKeys.toList().asReversed())
      emit(mapOf("type" to "key", "code" to code, "down" to false))
    heldKeys.clear()
  }

  private companion object {
    val mouseButtons = listOf(MotionEvent.BUTTON_PRIMARY to "left",
      MotionEvent.BUTTON_SECONDARY to "right", MotionEvent.BUTTON_TERTIARY to "middle")
  }
}
