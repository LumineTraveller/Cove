package com.covemobile

/** Only MOVE for one already pressed contact. The normal Socket.IO client
 * owns all edges and must first send a matching move on its live connection. */
internal class SingleTouchMotion {
  private var sequence = 0
  private var finger = -1
  private var write: ((String) -> Unit)? = null
  private var prefix = ""

  val offer: Int? get() = if (finger >= 0 && write == null) sequence else null

  fun clear() {
    finger = -1
    write = null
    prefix = ""
  }

  fun arm(index: Int, sessionId: String, send: (String) -> Unit): Boolean {
    if (index != offer || !SESSION.matches(sessionId)) return false
    // Engine.IO v4 message, Socket.IO event in the default namespace.
    // Everything except the validated session and numeric point is fixed.
    prefix = """42["remote-control:input",{"sessionId":"$sessionId","input":{"type":"touch","phase":"move","contacts":[{"id":$finger,"x":"""
    write = send
    return true
  }

  fun forward(packet: ControllerPacket): Boolean {
    val point = (packet["contacts"] as? List<*>)?.singleOrNull() as? Map<*, *>
    val id = point?.get("id") as? Int
    val x = point?.get("x") as? Double
    val y = point?.get("y") as? Double
    if (packet["type"] != "touch" || packet["phase"] != "move" ||
        id == null || id !in 0..31 || x == null || x !in 0.0..1.0 || y == null || y !in 0.0..1.0) {
      clear()
      return false
    }
    if (finger != id) clear()
    finger = id
    sequence = if (sequence == Int.MAX_VALUE) 1 else sequence + 1
    val send = write ?: return false
    return try {
      send("""$prefix$x,"y":$y}]}}]""")
      true
    } catch (_: RuntimeException) {
      clear()
      false
    }
  }

  private companion object {
    val SESSION = Regex("[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}")
  }
}
