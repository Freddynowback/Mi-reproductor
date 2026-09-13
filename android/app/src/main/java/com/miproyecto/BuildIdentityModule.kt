package com.miproyecto

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class BuildIdentityModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName(): String = "BuildIdentity"

  @ReactMethod
  fun getRomanceIdentity(promise: Promise) {
    promise.resolve(BuildConfig.ROMANCE_IDENTITY)
  }
}
