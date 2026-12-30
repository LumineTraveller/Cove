package com.covemobile

import android.app.KeyguardManager
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.hardware.input.InputManager
import android.os.PowerManager
import android.os.SystemClock
import android.view.InputDevice
import android.view.Display
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.common.LifecycleState
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.modules.websocket.WebSocketModule
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.annotations.ReactProp

internal class CoveControllerManager : SimpleViewManager<CoveControllerView>() {
  override fun getName() = "CoveControllerSurface"
  override fun createViewInstance(context: ThemedReactContext) = CoveControllerView(context)
  @ReactProp(name = "channel")
  fun channel(view: CoveControllerView, name: String?) = view.setChannel(name)
  @ReactProp(name = "videoAspect")
  fun aspect(view: CoveControllerView, value: Double) = view.setAspect(value)
  @ReactProp(name = "nativeTouch")
  fun touch(view: CoveControllerView, value: Boolean) = view.setTouch(value)
  @ReactProp(name = "hardware")
  fun hardware(view: CoveControllerView, value: Boolean) = view.setHardware(value)
  @ReactProp(name = "lease")
  fun lease(view: CoveControllerView, value: Int) = view.renew(value)
  override fun receiveCommand(view: CoveControllerView, commandId: String, args: ReadableArray?) {
    if (commandId != "armTouchMotion") return super.receiveCommand(view, commandId, args)
    if (args == null || args.size() != 4) return
    view.armMotion(args.getString(0) ?: return, args.getInt(1), args.getInt(2), args.getString(3) ?: return)
  }
  override fun onDropViewInstance(view: CoveControllerView) {
    view.setChannel(null)
    super.onDropViewInstance(view)
  }
}

/** This view is owned by the video, including when RN moves it into a Dialog.
 * It is the only possible target for accessibility key and mouse callbacks. */
internal class CoveControllerView(private val react: ThemedReactContext) :
    View(react), LifecycleEventListener, InputManager.InputDeviceListener {
  private val manager = context.getSystemService(InputManager::class.java)
  private val displays = context.getSystemService(DisplayManager::class.java)
  private val lock = context.getSystemService(KeyguardManager::class.java)
  private val power = context.getSystemService(PowerManager::class.java)
  private val origin = IntArray(2)
  private val visibleArea = Rect()
  private val directMotion = SingleTouchMotion()
  private var pendingPreview: ControllerPacket? = null
  private var previewAt = 0L
  private val motion = TouchMovePacer(
    SystemClock::uptimeMillis,
    { task, delay -> postDelayed(task, delay) },
    { task -> removeCallbacks(task) },
    { available().also { if (!it) release() } },
    ::send,
  )
  private val input = ControllerInput(motion::send)
  private var channel: String? = null
  private var nativeTouch = false
  private var hardware = false
  private var keyboardAttached = false
  private var mouseAttached = false
  private var insideVideo = false
  private var aspect = 0.0
  private var viewport = ControllerViewport(0, 0, 1.0)
  private var expiresAt = 0L
  private var bound: RemoteTouchService? = null
  private var paused = false
  private val expiry = Runnable { if (!available()) release() }
  private val pulse = object : Runnable {
    override fun run() {
      if (!available()) { release(); return }
      if (input.touching) {
        if (motion.needsHeartbeat()) input.pulse()
        postDelayed(this, 150)
      }
    }
  }

  init {
    isFocusableInTouchMode = true
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  fun setChannel(name: String?) {
    if (channel == name) return
    release()
    channel = name
    if (name != null) post { activate() }
  }

  fun setAspect(value: Double) {
    if (value == aspect) return
    aspect = value
    resize()
  }

  fun setTouch(value: Boolean) {
    if (nativeTouch != value) input.cancelTouch()
    nativeTouch = value
  }

  fun setHardware(value: Boolean) {
    if (hardware == value) return
    hardware = value
    if (!value) release() else post { activate() }
  }

  fun renew(tick: Int) {
    if (tick <= 0) return
    expiresAt = SystemClock.elapsedRealtime() + 3000
    removeCallbacks(expiry)
    if (isAttachedToWindow) {
      postDelayed(expiry, 3000)
      bindHardware()
    }
  }

  private fun resize() {
    input.cancelTouch()
    viewport = ControllerViewport(width, height, aspect)
    insideVideo = false
    bindHardware()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    resize()
  }

  private fun devices() {
    val attached = manager.inputDeviceIds.map { manager.getInputDevice(it) }.filterNotNull()
    keyboardAttached = attached.any { it.externalKeyboard() }
    mouseAttached = attached.any { it.externalMouse() }
    bindHardware()
  }
  override fun onInputDeviceAdded(id: Int) = devices()
  override fun onInputDeviceChanged(id: Int) = devices()
  override fun onInputDeviceRemoved(id: Int) { input.reset(); devices() }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    react.addLifecycleEventListener(this)
    manager.registerInputDeviceListener(this, handler)
    devices()
    post { activate() }
    postDelayed(expiry, 3000)
  }

  override fun onDetachedFromWindow() {
    release()
    removeCallbacks(expiry)
    manager.unregisterInputDeviceListener(this)
    react.removeLifecycleEventListener(this)
    super.onDetachedFromWindow()
  }

  override fun onHostResume() { paused = false; bindHardware() }
  override fun onHostPause() { paused = true; release() }
  override fun onHostDestroy() { paused = true; release() }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) bindHardware() else release()
  }

  override fun onFocusChanged(gainFocus: Boolean, direction: Int, previous: Rect?) {
    super.onFocusChanged(gainFocus, direction, previous)
    if (gainFocus) bindHardware() else release()
  }

  private fun activate() {
    if (!isAttachedToWindow || channel == null || rootView.findFocus()?.onCheckIsTextEditor() == true) return
    requestFocus()
    bindHardware()
  }

  private fun available() = channel != null && !paused && isAttachedToWindow && hasWindowFocus() &&
    isFocused && isShown && aspect > 0 && SystemClock.elapsedRealtime() < expiresAt &&
    // ThemedReactContext delegates listeners but never advances its own lifecycle.
    react.reactApplicationContext.lifecycleState == LifecycleState.RESUMED && react.hasActiveReactInstance() &&
    power.isInteractive && !lock.isKeyguardLocked && getGlobalVisibleRect(visibleArea)

  private fun bindHardware() {
    val target = if (hardware && (keyboardAttached || mouseAttached) && available()) RemoteTouchService.current else null
    if (target !== bound) {
      val prior = bound
      bound = null
      prior?.unroute(this)
      if (prior != null) input.reset()
    }
    if (target != null) {
      // Accessibility motion callbacks do not identify the display on all
      // supported SDKs. On multi-display devices use this View's events.
      val capture = mouseAttached && insideVideo && display?.displayId == Display.DEFAULT_DISPLAY &&
        displays.getDisplays(DisplayManager.DISPLAY_CATEGORY_PRESENTATION).isEmpty()
      if (target.route(this, keyboardAttached, capture)) bound = target
    }
  }

  private fun release() {
    removeCallbacks(pulse)
    directMotion.clear()
    input.reset()
    insideVideo = false
    bound?.unroute(this)
    bound = null
    parent?.requestDisallowInterceptTouchEvent(false)
  }

  fun serviceEnded() {
    bound = null
    input.reset()
    insideVideo = false
  }

  fun armMotion(owner: String, index: Int, socketId: Int, sessionId: String) {
    if (owner != channel || socketId < 0 || !nativeTouch || !input.touching ||
        index != directMotion.offer || !available()) return
    val module = try {
      react.reactApplicationContext.getNativeModule(WebSocketModule::class.java)
    } catch (_: RuntimeException) { null } ?: return
    directMotion.arm(index, sessionId) { module.send(it, socketId.toDouble()) }
  }

  private fun send(packet: ControllerPacket) {
    if (channel == null || !react.hasActiveReactInstance()) return
    val forwarded = directMotion.forward(packet)
    if (forwarded) {
      // Only the cursor preview and playback watchdog still need JS. Keep
      // them up to date without queuing every 120 Hz position on that thread.
      val at = SystemClock.uptimeMillis()
      if (at - previewAt < 32) {
        pendingPreview = packet
        return
      }
      previewAt = at
    } else {
      pendingPreview?.let { notifyController(it, true) }
      previewAt = 0L
    }
    pendingPreview = null
    notifyController(packet, forwarded)
  }

  private fun notifyController(packet: ControllerPacket, forwarded: Boolean) {
    val owner = channel ?: return
    val body = Arguments.makeNativeMap(packet)
    if (forwarded) body.putBoolean("nativeMoveSent", true)
    else directMotion.offer?.let { body.putInt("motionIndex", it) }
    body.putString("channel", owner)
    react.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      .emit("CoveControllerInput", body)
  }

  fun externalKey(event: KeyEvent): Boolean {
    if (!hardware || !available()) { release(); return false }
    if (!keyboardAttached || !event.isFromSource(InputDevice.SOURCE_KEYBOARD) ||
        event.device?.externalKeyboard() != true) return false
    if (event.keyCode == KeyEvent.KEYCODE_F11) {
      if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
        hardware = false
        release()
        send(mapOf("type" to "localExit"))
      }
      return true
    }
    return input.key(event.keyCode, event.action, event.repeatCount)
  }

  private fun mouse(event: MotionEvent, global: Boolean): Boolean {
    if (!hardware || !mouseAttached || !event.isFromSource(InputDevice.SOURCE_MOUSE) ||
        event.device?.externalMouse() != true) return false
    if (!global && !isFocused && event.actionMasked == MotionEvent.ACTION_DOWN) requestFocus()
    if (!available()) { release(); return false }
    if (bound == null) return false
    getLocationOnScreen(origin)
    val x = if (global) event.rawX - origin[0] else event.x
    val y = if (global) event.rawY - origin[1] else event.y
    val p = viewport.at(x, y, input.dragging)
    val handled = input.mouse(event, p)
    // Capture mouse at the accessibility layer only over the video. Returning
    // to the surrounding UI restores normal Android pointer dispatch.
    val inside = p != null && (global || event.actionMasked != MotionEvent.ACTION_HOVER_EXIT)
    if (inside != insideVideo) { insideVideo = inside; bindHardware() }
    return handled
  }

  fun externalMouse(event: MotionEvent) { mouse(event, true) }

  override fun onHoverEvent(event: MotionEvent) = mouse(event, false) || super.onHoverEvent(event)
  override fun onGenericMotionEvent(event: MotionEvent) = mouse(event, false) || super.onGenericMotionEvent(event)

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (event.isFromSource(InputDevice.SOURCE_MOUSE) || event.getToolType(0) == MotionEvent.TOOL_TYPE_MOUSE)
      return mouse(event, false)
    if (!nativeTouch || !event.isFromSource(InputDevice.SOURCE_TOUCHSCREEN)) return false
    if (event.actionMasked == MotionEvent.ACTION_MOVE && input.touching) {
      // Lock, focus and lease checks run at the point of delivery, including
      // the deferred tail. Don't make a system call for each discarded sample.
      input.touch(event, viewport)
      return true
    }
    if (event.actionMasked == MotionEvent.ACTION_DOWN) requestFocus()
    if (!available()) { release(); return false }
    val previous = input.touching
    input.touch(event, viewport)
    if (!previous && input.touching && event.actionMasked == MotionEvent.ACTION_DOWN) {
      // This gesture drives a remote display. Don't wait for Android's
      // local vsync to dispatch a batch of moves to the controller.
      requestUnbufferedDispatch(event)
    }
    if (previous != input.touching) parent?.requestDisallowInterceptTouchEvent(input.touching)
    // Stationary MOVE samples must not continually postpone a hold heartbeat.
    if (!input.touching) removeCallbacks(pulse)
    else if (!previous) postDelayed(pulse, 150)
    return true
  }
}
