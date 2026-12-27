package com.covemobile

import android.text.InputType
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteInputPolicyTest {
  @Test fun stationaryContinuationUsesTheDisplayedPixel() {
    assertTrue(sameTouchPixel(534f, 1369f, 534f, 1369f))
    assertTrue(sameTouchPixel(533.51f, 1369.49f, 534.49f, 1368.51f))
    assertFalse(sameTouchPixel(534.49f, 1369f, 534.5f, 1369f))
    assertFalse(sameTouchPixel(534f, 1369.5f, 534f, 1369.49f))
  }

  @Test fun editingNeverForwardsPhysicalKeysToPasswordEditors() {
    for (variation in listOf(InputType.TYPE_TEXT_VARIATION_PASSWORD,
        InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD, InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD)) {
      assertTrue(RemoteKeys.isPassword(InputType.TYPE_CLASS_TEXT or variation or InputType.TYPE_TEXT_FLAG_MULTI_LINE))
    }
    assertTrue(RemoteKeys.isPassword(InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD))
    assertFalse(RemoteKeys.isPassword(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_NORMAL))
    assertFalse(RemoteKeys.isPassword(InputType.TYPE_CLASS_NUMBER))
  }

  @Test fun protectedSystemWindowsAreOutsideTheControlSurface() {
    for (pkg in listOf("android", "com.android.systemui", "com.android.settings",
      "com.android.permissioncontroller", "com.google.android.permissioncontroller",
      "com.android.packageinstaller", "com.miui.securitycenter")) {
      assertTrue(pkg, protectedWindow(pkg))
    }
    assertFalse(protectedWindow("com.cove.mobile"))
    assertFalse(protectedWindow("com.google.android.deskclock"))
  }
}
