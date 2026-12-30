package com.covemobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SingleTouchMotionTest {
  private val session = "7dcaf89a-374c-42df-badd-4f1978bcad02"
  private val motion = SingleTouchMotion()
  private val sent = mutableListOf<String>()
  private val point = mapOf("id" to 31, "x" to .25, "y" to .5)
  private val move = mapOf("type" to "touch", "phase" to "move", "contacts" to listOf(point))

  private fun begin() {
    assertFalse(motion.forward(move))
    assertTrue(motion.arm(checkNotNull(motion.offer), session) { sent.add(it) })
  }

  @Test fun onlyTheLatestObservedMoveMayActivateTheSingleContactSender() {
    assertNull(motion.offer)
    assertFalse(motion.forward(move))
    val stale = checkNotNull(motion.offer)
    assertFalse(motion.forward(move))
    assertFalse(motion.arm(stale, session) { error("stale") })
    val current = checkNotNull(motion.offer)
    assertFalse(motion.arm(current, "$session\"") { error("invalid session") })
    assertTrue(motion.arm(current, session) { sent.add(it) })
    assertFalse(motion.arm(current, session) { error("duplicate") })
    assertTrue(motion.forward(move))
    assertEquals(listOf(
      """42["remote-control:input",{"sessionId":"$session","input":{"type":"touch","phase":"move","contacts":[{"id":31,"x":0.25,"y":0.5}]}}]"""
    ), sent)
  }

  @Test fun everyEdgeNewFingerOrInvalidPointReturnsOwnershipToTheNormalSender() {
    for (barrier in listOf(
      move + ("phase" to "end"), move + ("phase" to "cancel"), move + ("phase" to "start"),
      move + ("contacts" to listOf(point, point + ("id" to 2))),
      move + ("contacts" to listOf(point + ("id" to 2))),
      move + ("contacts" to listOf(point + ("x" to Double.NaN))),
      move + ("contacts" to listOf(point + ("y" to 1.01))),
      mapOf("type" to "key"), mapOf("type" to "pointer"),
    )) {
      begin()
      assertFalse(motion.forward(barrier))
      assertFalse(motion.forward(move))
    }
    assertTrue(sent.isEmpty())
  }

  @Test fun releaseAndWriteFailureNeverRetainTheSocket() {
    begin()
    motion.clear()
    assertFalse(motion.forward(move))
    var attempts = 0
    assertTrue(motion.arm(checkNotNull(motion.offer), session) { attempts++; error("closed") })
    assertFalse(motion.forward(move))
    assertFalse(motion.forward(move))
    assertEquals(1, attempts)
    assertTrue(sent.isEmpty())
  }
}
