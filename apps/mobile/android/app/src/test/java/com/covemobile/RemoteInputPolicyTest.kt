package com.covemobile

import android.text.InputType
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteInputPolicyTest {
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
