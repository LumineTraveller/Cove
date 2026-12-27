package com.covemobile

import android.app.AlertDialog
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.WindowManager
import android.widget.Toast
import androidx.core.app.NotificationCompat
import com.facebook.react.bridge.*
import com.facebook.react.common.LifecycleState
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.oney.WebRTCModule.CoveScreenRuntime

/** A notification can bring the phone owner back to Cove. It cannot approve
 * a request. Only the native dialog in a resumed activity issues a grant. */
class CoveRemoteReceiverModule(private val context: ReactApplicationContext) :
  ReactContextBaseJavaModule(context), LifecycleEventListener {
  private val main = Handler(Looper.getMainLooper())
  private val notifications = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
  private val notificationId = 0x43c1
  private var producer: String? = null
  private var projectionId: String? = null
  private var projection: MediaProjection? = null
  private var session: String? = null
  private var service: RemoteTouchService? = null
  private var request: String? = null
  private var name = ""
  private var response: Promise? = null
  private var approvedUntil = 0L
  private var dialog: AlertDialog? = null
  private var projectionCallback: MediaProjection.Callback? = null
  private val expire = Runnable { answer(false) }

  override fun getName() = "CoveRemoteReceiver"

  private val availabilityChanged: (Boolean) -> Unit = { enabled ->
    if (context.hasActiveReactInstance()) {
      context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit("CoveRemoteServiceAvailability", enabled)
    }
  }

  init {
    context.addLifecycleEventListener(this)
    main.post { RemoteTouchService.availabilityListener = availabilityChanged }
  }

  @ReactMethod fun available(promise: Promise) {
    main.post { promise.resolve(RemoteTouchService.current != null) }
  }

  @ReactMethod fun systemTouchDots(promise: Promise) {
    promise.resolve(ShareTouches.systemEnabled(context))
  }

  @ReactMethod fun prepare(capture: String, producerId: String, promise: Promise) {
    main.post {
      stop()
      val active = CoveScreenRuntime.controlProjection(capture)
      val input = RemoteTouchService.current
      if (active == null || input == null || !input.displayReady() ||
          context.currentActivity?.isInMultiWindowMode == true) {
        promise.resolve(false)
        return@post
      }
      val callback = object : MediaProjection.Callback() {
        override fun onStop() {
          if (projection === active) stop("屏幕共享已结束")
        }
        override fun onCapturedContentVisibilityChanged(visible: Boolean) {
          if (!visible && projection === active) stop("共享画面已不可见，远控已关闭")
        }
      }
      try {
        active.registerCallback(callback, main)
        projectionCallback = callback
        projection = active
        producer = producerId
        projectionId = capture
        service = input
        input.watch { reason -> if (service === input) stop(reason) }
        promise.resolve(true)
      } catch (e: RuntimeException) {
        stop()
        promise.reject("E_CAPTURE", "无法确认当前屏幕共享", e)
      }
    }
  }

  private fun live(): Boolean = projection != null &&
    CoveScreenRuntime.controlProjection(projectionId) === projection &&
    service === RemoteTouchService.current && service?.displayReady() == true

  @ReactMethod fun confirm(producerId: String, requestId: String, controller: String, promise: Promise) {
    main.post {
      if (producerId != producer || request != null || session != null || !live()) {
        promise.resolve(false)
        return@post
      }
      request = requestId
      name = controller.take(48)
      response = promise
      main.postDelayed(expire, 28_000)
      if (!showDialog()) notifyOwner()
    }
  }

  private fun showDialog(): Boolean {
    val activity = context.currentActivity ?: return false
    if (context.lifecycleState != LifecycleState.RESUMED || activity.isFinishing || activity.isDestroyed ||
        response == null || dialog != null) return false
    if (!live()) {
      answer(false)
      return true
    }
    return try {
      notifications.cancel(notificationId)
      val alert = AlertDialog.Builder(activity)
        .setTitle("允许远程控制手机？")
        .setMessage("「$name」申请控制你的整个手机屏幕，可在其他应用中点击、滑动、输入文字。\n\n只允许你信任的人。点「结束远控」即可收回控制。")
        .setNegativeButton("拒绝") { _, _ -> answer(false) }
        .setPositiveButton("允许本次控制") { _, _ -> answer(true) }
        .setOnCancelListener { answer(false) }
        .create()
      dialog = alert
      alert.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
      alert.show()
      alert.getButton(AlertDialog.BUTTON_POSITIVE).filterTouchesWhenObscured = true
      true
    } catch (_: RuntimeException) {
      dialog = null
      answer(false)
      true
    }
  }

  private fun notifyOwner() {
    val channel = "cove-remote-requests"
    if (Build.VERSION.SDK_INT >= 26) {
      notifications.createNotificationChannel(NotificationChannel(channel, "远控请求", NotificationManager.IMPORTANCE_HIGH))
    }
    val open = PendingIntent.getActivity(context, notificationId, Intent(context, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val notification = NotificationCompat.Builder(context, channel)
      .setSmallIcon(android.R.drawable.stat_sys_warning)
      .setContentTitle("收到远控申请")
      .setContentText("点按返回 Cove，确认是否允许 $name 控制手机")
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setContentIntent(open).setTimeoutAfter(28_000).setAutoCancel(true).build()
    if (notifications.areNotificationsEnabled() && runCatching {
        notifications.notify(notificationId, notification)
      }.isSuccess) return
    Toast.makeText(context, "收到远控申请，请返回 Cove 确认", Toast.LENGTH_LONG).show()
  }

  private fun answer(allow: Boolean) {
    val pending = response
    response = null
    main.removeCallbacks(expire)
    notifications.cancel(notificationId)
    dialog?.dismiss()
    dialog = null
    val accepted = allow && pending != null && context.lifecycleState == LifecycleState.RESUMED && live()
    approvedUntil = if (accepted) SystemClock.elapsedRealtime() + 5000 else 0
    if (!accepted) request = null
    pending?.resolve(accepted)
  }

  @ReactMethod fun dismiss(producerId: String, requestId: String) {
    main.post { if (producerId == producer && requestId == request) answer(false) }
  }

  @ReactMethod fun begin(producerId: String, requestId: String, sessionId: String, promise: Promise) {
    main.post {
      val input = service
      if (producer != producerId || requestId != request || response != null || session != null ||
          approvedUntil <= SystemClock.elapsedRealtime() || sessionId.isBlank() || input == null || !live()) {
        promise.resolve(false)
        return@post
      }
      request = null
      approvedUntil = 0
      session = sessionId
      val started = runCatching {
        input.startControl(name, { projection != null && projection === CoveScreenRuntime.controlProjection(projectionId) }) { tick ->
          emit("pulse", producerId, sessionId, tick, null)
        }
      }.getOrDefault(false)
      if (!started) stop("无法显示结束远控按钮，已停止远控")
      promise.resolve(started)
    }
  }

  @ReactMethod fun input(sessionId: String, event: ReadableMap) {
    main.post {
      if (session == sessionId) service?.receive(event)
    }
  }

  @ReactMethod fun renew(sessionId: String, tick: Double) {
    main.post { if (sessionId == session) service?.renew(tick.toLong()) }
  }

  @ReactMethod fun end(producerId: String) {
    main.post { if (producerId == producer) stop() }
  }

  private fun stop(reason: String? = null) {
    val old = producer
    producer = null
    session = null
    service?.finishControl()
    service = null
    answer(false)
    name = ""
    projectionCallback?.let { runCatching { projection?.unregisterCallback(it) } }
    projectionCallback = null
    projection = null
    projectionId = null
    if (old != null && reason != null) emit("ended", old, null, 0, reason)
  }

  private fun emit(type: String, owner: String, active: String?, tick: Long, reason: String?) {
    if (!context.hasActiveReactInstance()) return
    val event = Arguments.createMap().apply {
      putString("type", type)
      putString("producerId", owner)
      putString("sessionId", active)
      putDouble("tick", tick.toDouble())
      if (!reason.isNullOrEmpty()) putString("reason", reason)
    }
    context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      .emit("CoveRemoteReceiverState", event)
  }

  override fun onHostResume() { main.post { if (response != null) showDialog() } }
  override fun onHostPause() { if (dialog != null) answer(false) }
  override fun onHostDestroy() { stop("手机已退出房间") }
  override fun invalidate() {
    context.removeLifecycleEventListener(this)
    main.post {
      if (RemoteTouchService.availabilityListener === availabilityChanged)
        RemoteTouchService.availabilityListener = null
      stop()
    }
    super.invalidate()
  }
}
