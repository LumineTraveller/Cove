package com.covemobile

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Point
import android.graphics.PointF
import android.graphics.drawable.GradientDrawable
import android.os.*
import android.view.Gravity
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.widget.Button
import com.facebook.react.bridge.ReadableMap
import com.oney.WebRTCModule.CoveScreenRuntime

/** Android binds the service. Receiving phone control and routing the focused
 * desktop viewer's physical devices are mutually exclusive. */
class RemoteTouchService : AccessibilityService() {
  companion object {
    internal var availabilityListener: ((Boolean) -> Unit)? = null
    var current: RemoteTouchService? = null
      private set(value) {
        if (field === value) return
        field = value
        availabilityListener?.invoke(value != null)
      }
    private const val LEASE = 6_000L
    private const val PULSE = 1_500L
  }

  private val main = Handler(Looper.getMainLooper())
  private val windows by lazy { getSystemService(WindowManager::class.java) }
  private val keyguard by lazy { getSystemService(KeyguardManager::class.java) }
  private val power by lazy { getSystemService(PowerManager::class.java) }
  private var marker: RemoteTapMarker? = null
  private val gestures = RemoteGestures(this, { point, duration ->
    if (point == null) clearMarker() else if (mayTouch()) {
      val active = marker ?: RemoteTapMarker(this).also { marker = it }
      active.show(point, duration)
    }
  }) { mayTouch() }
  internal fun clearMarker() { marker?.clear() }
  private val keys = RemoteKeys(this)
  private var ownerStop: ((String) -> Unit)? = null
  private var liveProjection: (() -> Boolean)? = null
  private var sendPulse: ((Long) -> Unit)? = null
  private var lastAck = 0L
  private var lastPulse = 0L
  private var stopButton: Button? = null
  private var localTouch = false
  private var blocked = false
  private var controller: CoveControllerView? = null
  private var keyFilter = false
  private var mouseFilter = false
  private var afterRotation = 0L
  private val screenOff = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (intent.action == Intent.ACTION_SCREEN_OFF) revoke("屏幕已锁定，远控已关闭")
    }
  }
  private val watchdog = object : Runnable {
    override fun run() {
      if (ownerStop == null || sendPulse == null) return
      if (!valid()) {
        revoke("远控连接已中断")
        return
      }
      lastPulse = SystemClock.elapsedRealtime()
      sendPulse?.invoke(lastPulse)
      main.postDelayed(this, PULSE)
    }
  }

  override fun onServiceConnected() {
    super.onServiceConnected()
    if (current !== this) {
      current?.endRoute()
      current?.revoke("远控服务已重启")
    }
    current = this
    endRoute()
    observeWindows(false)
  }

  internal fun route(view: CoveControllerView, keyboard: Boolean, mouse: Boolean): Boolean {
    if (current !== this || ownerStop != null || !unlocked()) return false
    val captureMouse = Build.VERSION.SDK_INT >= 34 && mouse
    if (controller === view && keyFilter == keyboard && mouseFilter == captureMouse) return true
    if (controller !== view) endRoute()
    val info = serviceInfo ?: return false
    info.flags = if (keyboard) info.flags or AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS
      else info.flags and AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS.inv()
    if (Build.VERSION.SDK_INT >= 34)
      info.motionEventSources = if (captureMouse) InputDevice.SOURCE_MOUSE else 0
    return try {
      serviceInfo = info
      controller = view
      keyFilter = keyboard
      mouseFilter = captureMouse
      true
    } catch (_: RuntimeException) { endRoute(); false }
  }

  internal fun unroute(view: CoveControllerView) {
    if (controller === view) endRoute()
  }

  private fun endRoute() {
    val previous = controller
    controller = null
    keyFilter = false
    mouseFilter = false
    runCatching {
      val info = serviceInfo ?: return@runCatching
      info.flags = info.flags and AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS.inv()
      if (Build.VERSION.SDK_INT >= 34) info.motionEventSources = 0
      serviceInfo = info
    }
    previous?.serviceEnded()
  }

  override fun onKeyEvent(event: KeyEvent): Boolean =
    keyFilter && controller?.externalKey(event) == true

  override fun onMotionEvent(event: MotionEvent) {
    if (mouseFilter) controller?.externalMouse(event)
  }

  private fun observeWindows(active: Boolean) {
    val info = serviceInfo ?: return
    info.eventTypes = if (active) AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED else 0
    if (Build.VERSION.SDK_INT >= 33) {
      info.flags = if (active) info.flags or AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR
        else info.flags and AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR.inv()
    }
    serviceInfo = info
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    if (stopButton == null || event?.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
    val pkg = event.packageName?.toString() ?: return
    // Suspend while Android owns a protected surface. No window text or
    // content is needed to make the decision.
    blocked = protectedWindow(pkg)
    if (blocked) {
      gestures.reset(false)
      keys.reset()
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    if (stopButton == null) return
    gestures.reset(false)
    keys.reset()
    afterRotation = SystemClock.elapsedRealtime() + 300
    stopButton?.let { button ->
      button.post {
        if (button !== stopButton || !button.isAttachedToWindow) return@post
        val params = button.layoutParams as WindowManager.LayoutParams
        val area = size()
        params.x = params.x.coerceIn(0, (area.x - button.width).coerceAtLeast(0))
        params.y = params.y.coerceIn(0, (area.y - button.height).coerceAtLeast(0))
        windows.updateViewLayout(button, params)
      }
    }
  }

  override fun onInterrupt() {
    endRoute()
    revoke("系统已暂停远控服务")
  }
  override fun onUnbind(intent: Intent?): Boolean {
    endRoute()
    if (current === this) current = null
    revoke("远控服务已关闭")
    return super.onUnbind(intent)
  }
  override fun onDestroy() {
    endRoute()
    if (current === this) current = null
    revoke("远控服务已关闭")
    super.onDestroy()
  }

  @Suppress("DEPRECATION")
  private fun size() = Point().also { windows.defaultDisplay.getRealSize(it) }
  private fun unlocked() = power.isInteractive && !keyguard.isKeyguardLocked
  fun displayReady(): Boolean {
    val size = size()
    return unlocked() && size.x > 8 && size.y > 8 && CoveScreenRuntime.captureMatchesDisplay(size.x, size.y)
  }

  fun watch(onStop: (String) -> Unit) {
    endRoute()
    ownerStop?.invoke("共享会话已切换")
    ownerStop = onStop
    val filter = IntentFilter(Intent.ACTION_SCREEN_OFF)
    if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenOff, filter, RECEIVER_NOT_EXPORTED)
    else registerReceiver(screenOff, filter)
  }

  fun startControl(name: String, live: () -> Boolean, pulse: (Long) -> Unit): Boolean {
    if (ownerStop == null || stopButton != null || !displayReady() || !live()) return false
    val d = resources.displayMetrics.density
    val button = Button(this).apply {
      text = "结束远控"
      contentDescription = "$name 正在远程控制，点按结束远控"
      setTextColor(Color.WHITE)
      textSize = 14f
      setPadding((14 * d).toInt(), 0, (14 * d).toInt(), 0)
      minHeight = (44 * d).toInt()
      background = GradientDrawable().apply {
        cornerRadius = 24 * d
        setColor(Color.rgb(181, 43, 56))
      }
      setOnClickListener { revoke("") }
    }
    val params = WindowManager.LayoutParams(
      WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
      WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.END
      x = (12 * d).toInt()
      y = (size().y * .26f).toInt()
    }
    makeMovable(button, params)
    windows.addView(button, params)
    stopButton = button
    liveProjection = live
    sendPulse = pulse
    blocked = false
    afterRotation = 0
    observeWindows(true)
    lastAck = SystemClock.elapsedRealtime()
    main.postDelayed(watchdog, PULSE)
    return true
  }

  private fun makeMovable(button: Button, params: WindowManager.LayoutParams) {
    val slop = ViewConfiguration.get(this).scaledTouchSlop
    var startX = 0f
    var startY = 0f
    var fromX = 0
    var fromY = 0
    var dragging = false
    button.setOnTouchListener { view, event ->
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          // The owner must be able to stop even under continuous remote input.
          localTouch = true
          gestures.reset(false)
          keys.reset()
          startX = event.rawX
          startY = event.rawY
          fromX = params.x
          fromY = params.y
          dragging = false
          view.isPressed = true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = event.rawX - startX
          val dy = event.rawY - startY
          if (dx * dx + dy * dy > slop * slop) dragging = true
          if (dragging && view.isAttachedToWindow) {
            view.isPressed = false
            val area = size()
            params.x = (fromX - dx.toInt()).coerceIn(0, (area.x - view.width).coerceAtLeast(0))
            params.y = (fromY + dy.toInt()).coerceIn(0, (area.y - view.height).coerceAtLeast(0))
            windows.updateViewLayout(view, params)
          }
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          view.isPressed = false
          localTouch = false
          if (event.actionMasked == MotionEvent.ACTION_UP && !dragging) view.performClick()
        }
      }
      true
    }
  }

  fun renew(tick: Long) {
    if (sendPulse != null && tick > lastAck && tick <= lastPulse && valid()) lastAck = tick
  }

  private fun overStopButton(point: PointF): Boolean {
    val button = stopButton ?: return true
    val origin = IntArray(2)
    button.getLocationOnScreen(origin)
    return point.x >= origin[0] && point.x < origin[0] + button.width &&
      point.y >= origin[1] && point.y < origin[1] + button.height
  }

  private fun valid() = current === this && stopButton != null && unlocked() &&
    liveProjection?.invoke() == true && SystemClock.elapsedRealtime() - lastAck < LEASE
  private fun mayTouch() = !localTouch && valid() && !blocked &&
    SystemClock.elapsedRealtime() >= afterRotation && displayReady()

  fun receive(input: ReadableMap) {
    if (stopButton == null) return
    if (!valid()) { revoke("手机远控授权已结束"); return }
    if (!mayTouch()) return
    try {
      val type = input.getString("type")
      if (type == "text") {
        keys.commit(input.getString("text") ?: return)
        return
      }
      if (type == "key") {
        keys.send(input.getString("code") ?: return, input.getBoolean("down"))
        return
      }
      val size = size()
      val x = input.getDouble("x")
      val y = input.getDouble("y")
      if (x !in 0.0..1.0 || y !in 0.0..1.0) return
      val point = PointF((x * (size.x - 1)).toFloat(), (y * (size.y - 1)).toFloat())
      when (type) {
        "pointer" -> gestures.move(point)
        "button" -> {
          val down = input.getBoolean("down")
          when (input.getString("button")) {
            "left" -> if (down) {
              if (!overStopButton(point)) gestures.press(point)
            } else gestures.release(point)
            "right" -> if (down) performGlobalAction(GLOBAL_ACTION_BACK)
            "middle" -> if (down) performGlobalAction(GLOBAL_ACTION_HOME)
          }
        }
        "wheel" -> {
          val dx = input.getDouble("deltaX")
          val dy = input.getDouble("deltaY")
          if (dx in -1200.0..1200.0 && dy in -1200.0..1200.0)
            gestures.scroll(point, dx, dy, size.x, size.y)
        }
      }
    } catch (_: RuntimeException) {
      gestures.reset()
      keys.reset()
    }
  }

  private fun revoke(reason: String) { ownerStop?.invoke(reason) }

  fun finishControl() {
    val watching = ownerStop != null
    ownerStop = null
    sendPulse = null
    liveProjection = null
    main.removeCallbacks(watchdog)
    gestures.reset(!blocked && unlocked())
    marker = null
    keys.reset()
    stopButton?.let { runCatching { windows.removeViewImmediate(it) } }
    stopButton = null
    localTouch = false
    if (watching) runCatching { unregisterReceiver(screenOff) }
    runCatching { observeWindows(false) }
  }
}

internal fun protectedWindow(pkg: String) =
  pkg == "android" || pkg == "com.android.systemui" || pkg == "com.android.settings" ||
    pkg.endsWith(".permissioncontroller") || pkg.endsWith(".packageinstaller") ||
    pkg.endsWith(".securitycenter") || pkg.endsWith(".settings.intelligence")
