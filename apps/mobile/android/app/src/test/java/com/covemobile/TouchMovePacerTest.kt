package com.covemobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TouchMovePacerTest {
  private var now = 100L
  private var active = true
  private var due: Long? = null
  private var tail: Runnable? = null
  private val times = mutableListOf<Long>()
  private val sent = mutableListOf<String>()
  private val pacer = TouchMovePacer({ now }, { task, delay ->
    check(tail == null)
    tail = task
    due = now + delay
  }, { task ->
    check(tail === task)
    tail = null
    due = null
  }, { active }) { packet ->
    times.add(now)
    sent.add("${packet["phase"]}:${packet["y"]}")
  }

  private fun send(y: Int, phase: String = "move") {
    pacer.send(mapOf("type" to "touch", "phase" to phase, "y" to y))
  }

  private fun fire() {
    val task = checkNotNull(tail)
    now = checkNotNull(due)
    due = null
    tail = null
    task.run()
  }

  @Test fun motionNeverUsesALocalDisplayTimerOrReplaysAQueueOfOldSamples() {
    send(0, "start")
    // Finish between slots to exercise the scheduled final position.
    for (i in 0..998) {
      now = 100L + i
      send(i)
    }
    fire()
    val moves = times.drop(1)
    assertEquals(126, moves.size)
    assertEquals("move:998", sent.last())
    assertTrue(moves.zipWithNext().all { (a,b) -> b - a in 7..9 })
    assertFalse(pacer.needsHeartbeat())
    now += 150
    assertTrue(pacer.needsHeartbeat())
  }

  @Test fun contactChangesFlushTheLastPointButCancelAndLossOfFocusDiscardIt() {
    send(0, "start")
    send(1)
    send(2)
    send(3, "start")
    send(4)
    send(5)
    send(6, "end")
    assertEquals(listOf("start:0","move:1","move:2","start:3","move:4","move:5","end:6"), sent)
    send(7)
    send(8)
    send(9, "cancel")
    assertEquals(null, tail)
    assertFalse(sent.contains("move:8"))
    send(10, "start")
    send(11)
    send(12)
    active = false
    fire()
    assertEquals("move:11", sent.last())
  }

  @Test fun aLateCallbackCannotReplayAnOldPointOrRunIntoTheNextGesture() {
    send(0, "start")
    send(1)
    send(2)
    val old = checkNotNull(tail)
    now += 40
    send(3)
    send(4, "end")
    send(5, "start")
    old.run()
    assertEquals(listOf("start:0","move:1","move:3","end:4","start:5"), sent)
  }
}
