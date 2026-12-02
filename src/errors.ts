/**
 * robledo's errors, one per code: every failure carries a stable
 * `E_ROBLEDO_<REASON>` code, so a caller branches on `error.code` or on
 * `instanceof errors.E_ROBLEDO_…`.
 */
import { createError } from "@c9up/flare";

/** The routes' prefix does not start with `/`, or ends with one. */
export const E_ROBLEDO_INVALID_PREFIX = createError<[string]>(
	"[robledo] prefix %j must start with / and not end with one",
	"E_ROBLEDO_INVALID_PREFIX",
);

/** `services/main` used before the provider booted. */
export const E_ROBLEDO_NOT_BOOTED = createError(
	"[robledo] not booted: add @c9up/robledo/provider to reamrc.ts's providers",
	"E_ROBLEDO_NOT_BOOTED",
);

/** The app has no native robledo module: it was not built with robledo installed. */
export const E_ROBLEDO_NO_NATIVE_MODULE = createError(
	"[robledo] the NativeRobledo module is missing: build the app with @c9up/robledo installed (ream android:build)",
	"E_ROBLEDO_NO_NATIVE_MODULE",
);

/** No `XMLHttpRequest` to download with: not inside a React Native app, and none given. */
export const E_ROBLEDO_NO_HTTP_CLIENT = createError(
	"[robledo] no XMLHttpRequest: checkForUpdate runs inside a React Native app, or is given one through its request option",
	"E_ROBLEDO_NO_HTTP_CLIENT",
);

/** The server answered an update check with something other than an update. */
export const E_ROBLEDO_BAD_RESPONSE = createError<[string]>(
	"[robledo] %s",
	"E_ROBLEDO_BAD_RESPONSE",
);

/** The phone refused an update: bad signature, altered file, wrong runtime… */
export const E_ROBLEDO_REFUSED = createError<[string, string]>(
	"[robledo] update %s refused: %s",
	"E_ROBLEDO_REFUSED",
);

/**
 * The phone refused an update that is not newer than the newest it accepted
 * (or than the bundle inside the app): an old, validly signed update replayed
 * by the server or something in front of it. A deliberate rollback is
 * published as a new update.
 */
export const E_ROBLEDO_NOT_NEWER = createError<[string]>(
	"[robledo] %s",
	"E_ROBLEDO_NOT_NEWER",
);
