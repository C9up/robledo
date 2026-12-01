/**
 * `@c9up/robledo` — over-the-air updates for a ream app's mobile build.
 *
 * - The server serves what `ream android:publish` signed (`./provider`,
 *   `./services/main`).
 * - The app checks, downloads and stages updates (`./mobile`); the native
 *   part verifies each against the key built into the app, switches at the
 *   next start, and rolls back one that never reported ready.
 */
// Not `export * as errors from`: React Native's Babel preset (what Metro runs
// over node_modules) does not transform an export namespace, and the bundle fails.
import * as errors from "./errors.js";

export {
	type LatestUpdate,
	Robledo,
	type RobledoConfig,
} from "./server/Robledo.js";
export {
	type RobledoHttpContext,
	type RobledoRouter,
	registerRobledoRoutes,
} from "./server/routes.js";
export { errors };
