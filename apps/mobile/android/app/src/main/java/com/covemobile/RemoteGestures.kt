package com.covemobile

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.graphics.PointF
import android.os.Build
import android.os.SystemClock
import java.util.ArrayDeque
import kotlin.math.abs

/** Serialize strokes: dispatchGesture cancels any outstanding gesture. Only
 * motion may be coalesced; final releases keep their own coordinates. */
internal class RemoteGestures(
  private val service: AccessibilityService,
  private val marker: (PointF?, Long) -> Unit,
  private val allowed: () -> Boolean,
) {
  private enum class Kind { DOWN, MOVE, UP, SCROLL }
  private data class Step(val kind: Kind, val point: PointF, val end: PointF? = null)
  private val queue = ArrayDeque<Step>()
  private var finger = false
  private var running = false
  private var version = 0
  private var started = 0L
  private var stroke: GestureDescription.StrokeDescription? = null
  private var last: PointF? = null
  private var legacyPath: Path? = null

  fun press(point: PointF) {
    if (finger) return
    finger = true
    started = SystemClock.elapsedRealtime()
    if (Build.VERSION.SDK_INT < 26) {
      legacyPath = path(point, point)
      return
    }
    enqueue(Step(Kind.DOWN, point))
  }

  fun move(point: PointF) {
    if (!finger) return
    if (Build.VERSION.SDK_INT < 26) {
      legacyPath?.lineTo(point.x, point.y)
      return
    }
    if (queue.peekLast()?.kind == Kind.MOVE) queue.removeLast()
    enqueue(Step(Kind.MOVE, point))
  }

  fun release(point: PointF) {
    if (!finger) return
    finger = false
    if (Build.VERSION.SDK_INT < 26) {
      val line = legacyPath ?: return
      legacyPath = null
      line.lineTo(point.x, point.y)
      val duration = (SystemClock.elapsedRealtime() - started).coerceIn(35, 1200)
      if (!running && allowed() && dispatch(GestureDescription.StrokeDescription(line, 0, duration)))
        marker(point, duration)
      return
    }
    enqueue(Step(Kind.UP, point))
  }

  fun scroll(at: PointF, dx: Double, dy: Double, width: Int, height: Int) {
    if (finger || (dx == 0.0 && dy == 0.0)) return
    val vertical = abs(dy) >= abs(dx)
    val full = (if (vertical) height else width).toFloat()
    val delta = if (vertical) dy else dx
    val length = (full * (abs(delta) / 600.0).coerceIn(.08, .46)).toFloat()
    val offset = if (delta > 0) length / 2 else -length / 2
    val middle = (if (vertical) at.y else at.x).coerceIn(length / 2 + 2, full - length / 2 - 2)
    fun position(n: Float) = if (vertical) PointF(at.x, n) else PointF(n, at.y)
    if (queue.peekLast()?.kind == Kind.SCROLL) queue.removeLast()
    enqueue(Step(Kind.SCROLL, position(middle + offset), position(middle - offset)))
  }

  private fun path(a: PointF, b: PointF) = Path().apply {
    moveTo(a.x, a.y)
    if (a != b) lineTo(b.x, b.y)
  }

  private fun enqueue(step: Step) {
    if (queue.size >= 16) { reset(); return }
    queue.addLast(step)
    next()
  }

  private fun next() {
    if (running || queue.isEmpty()) return
    if (!allowed()) { reset(); return }
    val step = queue.removeFirst()
    val point = step.point
    if (step.kind == Kind.SCROLL) {
      if (dispatch(GestureDescription.StrokeDescription(path(point, step.end!!), 0, 165)))
        marker(point, 165)
      return
    }
    if (Build.VERSION.SDK_INT < 26) return
    val next = if (step.kind == Kind.DOWN) {
      GestureDescription.StrokeDescription(path(point, point), 0, 16, true)
    } else {
      val previous = stroke ?: return reset()
      val from = last ?: return reset()
      previous.continueStroke(path(from, point), 0, 16, step.kind != Kind.UP)
    }
    last = point
    stroke = if (step.kind == Kind.UP) null else next
    if (dispatch(next)) marker(point, if (step.kind == Kind.UP) 16 else 0)
  }

  private fun dispatch(next: GestureDescription.StrokeDescription): Boolean {
    val id = version
    running = true
    val callback = object : AccessibilityService.GestureResultCallback() {
      override fun onCompleted(gesture: GestureDescription) {
        if (id != version) return
        running = false
        next()
      }
      override fun onCancelled(gesture: GestureDescription) {
        if (id == version) reset(false)
      }
    }
    val ok = runCatching {
      service.dispatchGesture(GestureDescription.Builder().addStroke(next).build(), callback, null)
    }.getOrDefault(false)
    if (!ok) reset(false)
    return ok
  }

  fun reset(finish: Boolean = true) {
    marker(null, 0)
    ++version
    queue.clear()
    val down = stroke
    val point = last
    stroke = null
    last = null
    legacyPath = null
    running = false
    finger = false
    if (finish && Build.VERSION.SDK_INT >= 26 && down != null && point != null) {
      // End the same finger. Never generate a new down on shutdown.
      runCatching {
        val up = down.continueStroke(path(point, point), 0, 1, false)
        service.dispatchGesture(GestureDescription.Builder().addStroke(up).build(), null, null)
      }
    }
  }
}
