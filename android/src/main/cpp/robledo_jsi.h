// robledo's client on a phone, as JSI functions on `globalThis.__robledo`.
#pragma once

#include <jsi/jsi.h>

namespace robledo {

/**
 * Puts `__robledo` on the runtime's global object: status, checking and
 * receiving an update, readiness, over the Rust client. `ream android:*`
 * calls it from the app's library (robledo's `reamNative.android.jsi`),
 * before the bundle runs, on the JS thread.
 */
void install(facebook::jsi::Runtime& rt);

} // namespace robledo
