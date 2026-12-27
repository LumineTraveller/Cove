package com.covemobile

import android.text.InputType
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent

/** In-memory MotionEvent fixtures only. No keys or touches are dispatched to other applications. */
internal object ControllerInputNativeTest {
  fun run(): String {
    val sent = mutableListOf<ControllerPacket>()
    val input = ControllerInput { sent.add(it) }
    val view = ControllerViewport(1000, 850, 2.0)
    check(view.at(50f, 50f, false) == null)
    check(view.at(500f, 425f, false) == ControllerPoint(.5, .5))
    check(view.at(-100f, 800f, true) == ControllerPoint(.0, 1.0))
    fun motion(action: Int, vararg contacts: Pair<Int, Float>, mouse: Boolean = false,
               buttons: Int = 0, scroll: Float = 0f) {
      val props = Array(contacts.size) { i -> MotionEvent.PointerProperties().apply {
        id = contacts[i].first
        toolType = if (mouse) MotionEvent.TOOL_TYPE_MOUSE else MotionEvent.TOOL_TYPE_FINGER
      } }
      val coords = Array(contacts.size) { i -> MotionEvent.PointerCoords().apply {
        x = contacts[i].second
        y = 425f
        if (mouse) setAxisValue(MotionEvent.AXIS_VSCROLL, scroll)
      } }
      val event = MotionEvent.obtain(5, 10, action, contacts.size, props, coords, 0, buttons,
        1f, 1f, 0, 0, if (mouse) InputDevice.SOURCE_MOUSE else InputDevice.SOURCE_TOUCHSCREEN, 0)
      try {
        if (mouse) input.mouse(event, view.at(event.x, event.y, input.dragging))
        else input.touch(event, view)
      } finally { event.recycle() }
    }
    motion(MotionEvent.ACTION_DOWN, 31 to 100f)
    input.pulse()
    motion(MotionEvent.ACTION_POINTER_DOWN or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT), 31 to 100f, 1 to 550f)
    motion(MotionEvent.ACTION_MOVE, 1 to 900f, 31 to 120f)
    motion(MotionEvent.ACTION_POINTER_UP, 1 to 910f, 31 to 120f)
    motion(MotionEvent.ACTION_UP, 31 to 120f)
    check(sent.map { it["phase"] } == listOf("start", "move", "start", "move", "move", "end", "end"))
    check(((sent[4]["contacts"] as List<*>)[1] as Map<*, *>)["x"] == .91)
    check(((sent[5]["contacts"] as List<*>)[0] as Map<*, *>)["id"] == 31)
    check(!input.held)
    sent.clear()
    motion(MotionEvent.ACTION_DOWN, 5 to 150f)
    motion(MotionEvent.ACTION_CANCEL, 5 to 150f)
    motion(MotionEvent.ACTION_MOVE, 5 to 800f)
    check(sent.map { it["phase"] } == listOf("start", "cancel"))
    sent.clear()
    motion(MotionEvent.ACTION_DOWN, 0 to 400f, mouse = true, buttons = MotionEvent.BUTTON_SECONDARY)
    motion(MotionEvent.ACTION_BUTTON_PRESS, 0 to 400f, mouse = true, buttons = MotionEvent.BUTTON_SECONDARY)
    motion(MotionEvent.ACTION_MOVE, 0 to 700f, mouse = true, buttons = MotionEvent.BUTTON_SECONDARY)
    motion(MotionEvent.ACTION_UP, 0 to 700f, mouse = true)
    motion(MotionEvent.ACTION_SCROLL, 0 to 770f, mouse = true, scroll = 1f)
    check(sent.map { it["type"] } == listOf("button", "pointer", "button", "wheel"))
    check(sent[0]["button"] == "right" && sent[0]["down"] == true && sent[2]["down"] == false)
    check(sent.last()["deltaY"] == -120.0)
    sent.clear()
    check(!input.key(KeyEvent.KEYCODE_BACK, KeyEvent.ACTION_DOWN, 0))
    check(!input.key(KeyEvent.KEYCODE_F11, KeyEvent.ACTION_DOWN, 0))
    check(input.key(KeyEvent.KEYCODE_META_LEFT, KeyEvent.ACTION_DOWN, 0))
    check(input.key(KeyEvent.KEYCODE_D, KeyEvent.ACTION_DOWN, 0))
    check(input.key(KeyEvent.KEYCODE_D, KeyEvent.ACTION_DOWN, 1))
    check(sent.last()["repeat"] == true)
    input.reset()
    check(sent.map { it["code"] } == listOf("MetaLeft", "KeyD", "KeyD", "KeyD", "MetaLeft"))
    check(!input.held)
    check(RemoteKeys.validCommit("你好，Cove！🙂"))
    check(!RemoteKeys.validCommit("内嵌\n换行"))
    check(!RemoteKeys.validCommit("长".repeat(257)))
    check(RemoteKeys.isPassword(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD))
    check(RemoteKeys.isPassword(InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD))
    check(!RemoteKeys.isPassword(InputType.TYPE_CLASS_TEXT))
    return "PASS multi-touch, reorder, cancel, hold, mouse drag/wheel, key releases, IME and password guards.\n"
  }
}
