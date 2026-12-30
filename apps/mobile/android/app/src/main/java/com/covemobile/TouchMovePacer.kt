package com.covemobile

/** Keep the latest absolute position between contact changes. The callback
 * runs on the view's UI thread, independently of the React frame timer. */
internal class TouchMovePacer(
  private val now: () -> Long,
  private val schedule: (Runnable, Long) -> Unit,
  private val unschedule: (Runnable) -> Unit,
  private val active: () -> Boolean,
  private val emit: (ControllerPacket) -> Unit,
) {
  private var pending: ControllerPacket? = null
  private var due = 0L
  private var lastMove = 0L
  private val tail = Runnable {
    val packet = pending ?: return@Runnable
    pending = null
    move(packet, now())
  }

  fun send(packet: ControllerPacket) {
    val touch = packet["type"] == "touch"
    val phase = packet["phase"]
    if (touch && phase == "move") {
      val at = now()
      // Allow one millisecond of clock quantization at 120 Hz. A stall
      // cannot accumulate a credit for a subsequent burst.
      if (at + 1 >= due) {
        discard()
        move(packet, at)
      } else {
        val scheduled = pending != null
        pending = packet
        if (!scheduled) schedule(tail, due - at)
      }
      return
    }
    val last = pending
    discard()
    if (last != null && phase != "cancel") move(last, now())
    if (touch) {
      due = 0L
      lastMove = now()
    }
    emit(packet)
  }

  fun needsHeartbeat(): Boolean = pending == null && now() - lastMove >= 120

  private fun discard() {
    if (pending != null) unschedule(tail)
    pending = null
  }

  private fun move(packet: ControllerPacket, at: Long) {
    if (!active()) return
    lastMove = at
    due = maxOf(at, due) + 8
    emit(packet)
  }
}
