package com.covemobile

import android.content.Context
import android.database.ContentObserver
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.PointF
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import android.view.Window
import android.view.WindowManager
import com.oney.WebRTCModule.CoveScreenRuntime
import kotlin.math.roundToInt

private const val SHOW_TAPS = "show_touches"
private const val TAP_TAIL_MS = 115L

private class TouchPaint(density: Float) {
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
  val radius = 8f * density
  fun dot(canvas: Canvas, x: Float, y: Float) {
    paint.color = 0x66000000
    canvas.drawCircle(x, y, radius * 1.12f, paint)
    paint.color = 0xdfffffff.toInt()
    canvas.drawCircle(x, y, radius, paint)
  }
}

/** System show_touches is readable, but a private setting on Android. Use
 * the user's setting for physical taps and avoid painting a second local dot. */
internal object ShareTouches {
  private val main = Handler(Looper.getMainLooper())
  private var session: String? = null
  private var context: Context? = null
  private var system = false
  private var layer: LocalDots? = null
  private val hide = Runnable { clear() }
  private val observer = object : ContentObserver(main) {
    override fun onChange(selfChange: Boolean) {
      system = context?.let { systemEnabled(it) } == true
      if (system) clear()
    }
  }

  fun systemEnabled(context: Context) = runCatching {
    Settings.System.getInt(context.contentResolver, SHOW_TAPS, 0) == 1
  }.getOrDefault(false)

  @JvmStatic fun begin(app: Context, id: String) {
    main.post {
      if (CoveScreenRuntime.controlProjection(id) == null) return@post
      finish()
      session = id
      context = app.applicationContext
      system = systemEnabled(app)
      runCatching {
        app.contentResolver.registerContentObserver(Settings.System.getUriFor(SHOW_TAPS), false, observer)
      }
    }
  }

  @JvmStatic fun end(id: String?) {
    if (id == null) return
    main.post { if (session == id) finish() }
  }

  private fun finish() {
    clear()
    runCatching { context?.contentResolver?.unregisterContentObserver(observer) }
    context = null
    session = null
    RemoteTouchService.current?.clearMarker()
  }

  fun clear() {
    main.removeCallbacks(hide)
    layer?.let { it.host.overlay.remove(it) }
    layer = null
  }

  // Each React Native Modal owns a Dialog with a separate Android window.
  // Only Cove's own, explicitly presented windows are registered here.
  fun attach(window: Window) {
    if (session == null) return
    val callback = window.callback ?: return
    if (callback !is ModalTouches) window.callback = ModalTouches(window.decorView, callback)
  }

  private class ModalTouches(private val decor: View, private val original: Window.Callback) :
      Window.Callback by original {
    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
      local(decor, event)
      return original.dispatchTouchEvent(event)
    }
    override fun onWindowFocusChanged(hasFocus: Boolean) {
      if (!hasFocus && layer?.host === decor) clear()
      original.onWindowFocusChanged(hasFocus)
    }
    override fun onDetachedFromWindow() {
      if (layer?.host === decor) clear()
      original.onDetachedFromWindow()
    }
  }

  fun local(view: View, event: MotionEvent) {
    val id = session ?: return
    if (system || !event.isFromSource(InputDevice.SOURCE_TOUCHSCREEN) ||
        CoveScreenRuntime.controlProjection(id) == null) return
    if (event.actionMasked == MotionEvent.ACTION_CANCEL || !view.isAttachedToWindow) { clear(); return }
    if (layer?.host !== view) {
      clear()
      layer = LocalDots(view).also { view.overlay.add(it) }
    }
    main.removeCallbacks(hide)
    layer?.show(event)
    if (event.actionMasked == MotionEvent.ACTION_UP) main.postDelayed(hide, TAP_TAIL_MS)
  }

  private class LocalDots(val host: View) : Drawable() {
    private val brush = TouchPaint(host.resources.displayMetrics.density)
    private val positions = FloatArray(20)
    private var count = 0
    fun show(event: MotionEvent) {
      val skip = if (event.actionMasked == MotionEvent.ACTION_POINTER_UP) event.actionIndex else -1
      count = 0
      for (i in 0 until event.pointerCount) {
        if (i == skip || count >= 10) continue
        positions[count * 2] = event.getX(i)
        positions[count * 2 + 1] = event.getY(i)
        count++
      }
      setBounds(0, 0, host.width, host.height)
      invalidateSelf()
    }
    override fun draw(canvas: Canvas) {
      for (i in 0 until count) brush.dot(canvas, positions[i * 2], positions[i * 2 + 1])
    }
    override fun setAlpha(alpha: Int) {}
    override fun setColorFilter(filter: ColorFilter?) {}
    @Deprecated("Deprecated in Drawable") override fun getOpacity() = PixelFormat.TRANSLUCENT
  }
}

/** Accessibility gestures are injected downstream of Android's physical tap
 * visualization. Show only the coordinates of strokes actually dispatched by
 * this authorized receiver. The window is small and never receives input. */
internal class RemoteTapMarker(private val service: RemoteTouchService) {
  private val windows = service.getSystemService(WindowManager::class.java)
  private val brush = TouchPaint(service.resources.displayMetrics.density)
  private val half = (brush.radius * 1.3f).roundToInt()
  private val dot = object : View(service) {
    override fun onDraw(canvas: Canvas) { brush.dot(canvas, half.toFloat(), half.toFloat()) }
  }.apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
  private val hide = Runnable { clear() }
  private val layout = WindowManager.LayoutParams(
    half * 2, half * 2, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
      WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
    PixelFormat.TRANSLUCENT,
  ).apply {
    gravity = Gravity.TOP or Gravity.LEFT
    if (Build.VERSION.SDK_INT >= 30) {
      setFitInsetsTypes(0)
      layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
    }
  }
  private var attached = false

  fun show(point: PointF, duration: Long = 0) {
    dot.removeCallbacks(hide)
    layout.x = point.x.roundToInt() - half
    layout.y = point.y.roundToInt() - half
    runCatching {
      if (!attached) { windows.addView(dot, layout); attached = true }
      else windows.updateViewLayout(dot, layout)
      if (duration > 0) dot.postDelayed(hide, duration + TAP_TAIL_MS)
    }.onFailure { clear() }
  }

  fun clear() {
    dot.removeCallbacks(hide)
    if (attached) runCatching { windows.removeViewImmediate(dot) }
    attached = false
  }
}
