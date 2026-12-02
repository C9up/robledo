/**
 * `@c9up/robledo/mobile` — the app's side of over-the-air updates.
 *
 *     import { checkForUpdate, markReady } from "@c9up/robledo/mobile";
 *
 *     // once the first screen is up (the root component's onMount):
 *     markReady();
 *     void checkForUpdate();
 *
 * `checkForUpdate` asks the app's ream server for the newest update built for
 * this app's native runtime and has the native side check its signed
 * manifest — signature, runtime, and that it is newer than anything this
 * phone accepted — before it fetches any file. The files then come a few at a
 * time, each no larger than the manifest says, and go to the native side as
 * they arrive, which checks every digest before keeping the update. It takes
 * effect at the next start. `markReady` tells robledo the current update
 * reached its first screen: an update that never does is abandoned at the
 * start after, and the previous one runs again.
 */
import { TurboModuleRegistry } from "react-native";
// Not `export * as errors from`: React Native's Babel preset (what Metro runs
// over node_modules) does not transform an export namespace, and the bundle fails.
import * as errors from "../errors.js";
import {
	E_ROBLEDO_BAD_RESPONSE,
	E_ROBLEDO_NO_HTTP_CLIENT,
	E_ROBLEDO_NO_NATIVE_MODULE,
	E_ROBLEDO_NOT_NEWER,
	E_ROBLEDO_REFUSED,
} from "../errors.js";

export { errors };

export const NATIVE_MODULE_NAME = "NativeRobledo";

/** The native module, structurally (see specs/NativeRobledo.ts). */
export interface NativeRobledo {
	status(): string;
	/** Check a manifest before any file is fetched: `{"id", "staging"}` as JSON, or throws why not. */
	verify(manifest: string, signature: string): string;
	/** One file of the update `verify` accepted, checked against its signed size and digest. */
	receive(path: string, file: ArrayBuffer): void;
	/** Every file arrived: keep the update for the next start; returns its id. */
	finish(): string;
	ready(): void;
}

export interface UpdateStatus {
	url: string;
	runtimeVersion: string;
	platform: string;
	/** The update running now, or null for the bundle inside the app. */
	current: string | null;
	/** An update staged for the next start. */
	pending: string | null;
}

export type CheckResult =
	| { kind: "none" }
	| { kind: "current"; id: string }
	| { kind: "staged"; id: string };

/**
 * The part of an `XMLHttpRequest` `checkForUpdate` uses: React Native's global
 * one by default. Not `fetch`: React Native's `fetch` has no stream, so its
 * body only exists once it is whole, while an `XMLHttpRequest` reports the
 * bytes received as they arrive and `abort()` cancels the native download
 * before the body ever reaches JavaScript.
 */
export interface UpdateRequest {
	responseType: "" | "arraybuffer" | "text";
	readonly readyState: number;
	readonly status: number;
	readonly response: unknown;
	onreadystatechange: (() => void) | null;
	onprogress: ((event: { loaded: number }) => void) | null;
	onload: (() => void) | null;
	onerror: (() => void) | null;
	ontimeout: (() => void) | null;
	open(method: string, url: string): void;
	setRequestHeader(name: string, value: string): void;
	getResponseHeader(name: string): string | null;
	send(): void;
	abort(): void;
}

export interface CheckOptions {
	/** Makes each request; defaults to `new XMLHttpRequest()`. */
	request?: () => UpdateRequest;
}

/** The largest `latest` answer read, and how many files are fetched at once. */
export const MAX_LATEST_BYTES = 1024 * 1024;
export const PARALLEL_DOWNLOADS = 4;

let override: NativeRobledo | null = null;

/** @internal Tests give their own native module. */
export function useNative(native: NativeRobledo | null): void {
	override = native;
}

function isNative(value: unknown): value is NativeRobledo {
	return (
		typeof value === "object" &&
		value !== null &&
		["status", "verify", "receive", "finish", "ready"].every(
			(name) => typeof Reflect.get(value, name) === "function",
		)
	);
}

function native(): NativeRobledo {
	if (override) return override;
	const module = TurboModuleRegistry.getEnforcing(NATIVE_MODULE_NAME);
	if (!isNative(module)) {
		throw new E_ROBLEDO_NO_NATIVE_MODULE();
	}
	return module;
}

const text = (value: unknown, key: string): string => {
	const v: unknown =
		typeof value === "object" && value !== null
			? Reflect.get(value, key)
			: undefined;
	return typeof v === "string" ? v : "";
};

export function updateStatus(): UpdateStatus {
	const parsed: unknown = JSON.parse(native().status());
	const id = (key: string) => text(parsed, key) || null;
	return {
		url: text(parsed, "url"),
		runtimeVersion: text(parsed, "runtimeVersion"),
		platform: text(parsed, "platform"),
		current: id("current"),
		pending: id("pending"),
	};
}

/** The files of a manifest the native side verified: path and signed size. */
function listedFiles(manifest: string): Array<{ path: string; size: number }> {
	const parsed: unknown = JSON.parse(manifest);
	const files: unknown =
		typeof parsed === "object" && parsed !== null
			? Reflect.get(parsed, "files")
			: undefined;
	if (!Array.isArray(files)) return [];
	return files.map((file: unknown) => {
		const size: unknown =
			typeof file === "object" && file !== null
				? Reflect.get(file, "size")
				: undefined;
		return {
			path: text(file, "path"),
			size: typeof size === "number" ? size : 0,
		};
	});
}

/** `XMLHttpRequest.HEADERS_RECEIVED`. */
const HEADERS_RECEIVED = 2;

function isRequestClass(value: unknown): value is new () => UpdateRequest {
	return typeof value === "function";
}

function platformRequest(): UpdateRequest {
	const Request: unknown = Reflect.get(globalThis, "XMLHttpRequest");
	if (!isRequestClass(Request)) throw new E_ROBLEDO_NO_HTTP_CLIENT();
	return new Request();
}

/** A length a response announces, or null. */
function announced(request: UpdateRequest): number | null {
	const value = request.getResponseHeader("content-length");
	if (value === null || value.trim() === "") return null;
	const length = Number(value);
	return Number.isFinite(length) ? length : null;
}

/** An answer: its status, and its body when the status is a 2xx other than 204. */
type Answer = { status: number; body: unknown };

const succeeded = (status: number) =>
	status >= 200 && status < 300 && status !== 204;

/**
 * GET `url`, its body refused as soon as it runs past `limit` bytes. The
 * download is aborted when the headers announce more, when they announce a
 * compressed body (the bytes counted would not be the bytes held), and at the
 * first progress event past the limit: the body stays on the native side
 * until it is whole, so an aborted one never reaches JavaScript, and the
 * native side holds at most the limit plus what arrived since the previous
 * progress event. `text` reads the body as a string, otherwise as bytes.
 */
function download(
	make: () => UpdateRequest,
	url: string,
	limit: number,
	type: "arraybuffer" | "text",
	inFlight?: Set<() => void>,
): Promise<Answer> {
	return new Promise((resolve, reject) => {
		const request = make();
		let settled = false;
		const settle = (outcome: () => void, abort: boolean) => {
			if (settled) return;
			settled = true;
			inFlight?.delete(cancel);
			request.onreadystatechange = null;
			request.onprogress = null;
			request.onload = null;
			request.onerror = null;
			request.ontimeout = null;
			if (abort) request.abort();
			outcome();
		};
		const refuse = (why: string) =>
			settle(() => reject(new E_ROBLEDO_BAD_RESPONSE([why])), true);
		const cancel = () => refuse(`${url} was cancelled`);
		const tooLarge = () =>
			refuse(`${url} is larger than the ${limit} bytes expected`);
		const fail = () =>
			settle(
				() =>
					reject(
						new E_ROBLEDO_BAD_RESPONSE([`${url} could not be downloaded`]),
					),
				false,
			);
		request.onreadystatechange = () => {
			if (request.readyState !== HEADERS_RECEIVED) return;
			const status = request.status;
			// Nothing to read: answered without waiting for the body.
			if (!succeeded(status)) {
				settle(() => resolve({ status, body: null }), true);
				return;
			}
			const length = announced(request);
			if (length !== null && length > limit) return tooLarge();
			const encoding = request.getResponseHeader("content-encoding");
			if (encoding !== null && !/^\s*(identity)?\s*$/i.test(encoding)) {
				refuse(
					`${url} came compressed (${encoding}) though identity was asked`,
				);
			}
		};
		request.onprogress = (event) => {
			if (event.loaded > limit) tooLarge();
		};
		request.onload = () => {
			const status = request.status;
			if (!succeeded(status)) {
				settle(() => resolve({ status, body: null }), false);
				return;
			}
			const body = request.response;
			const size =
				body instanceof ArrayBuffer
					? body.byteLength
					: typeof body === "string"
						? body.length
						: null;
			if (size === null) {
				return refuse(`${url} answered no ${type} body`);
			}
			if (size > limit) return tooLarge();
			settle(() => resolve({ status, body }), false);
		};
		request.onerror = fail;
		request.ontimeout = fail;
		request.responseType = type;
		request.open("GET", url);
		// What is counted is what is held: no transparent decompression.
		request.setRequestHeader("Accept-Encoding", "identity");
		inFlight?.add(cancel);
		request.send();
	});
}

/** The id a manifest claims, for a refusal's message only (it was not verified). */
function claimedId(manifest: string): string {
	try {
		return text(JSON.parse(manifest), "id").slice(0, 64);
	} catch {
		return "?";
	}
}

/** Why the native side refused an update, as robledo's error for it. */
function refused(id: string, error: unknown): Error {
	const message = error instanceof Error ? error.message : String(error);
	const prefix = "E_ROBLEDO_NOT_NEWER: ";
	if (message.startsWith(prefix)) {
		return new E_ROBLEDO_NOT_NEWER([message.slice(prefix.length)], {
			cause: error,
		});
	}
	return new E_ROBLEDO_REFUSED([id, message], { cause: error });
}

/**
 * Ask the server for a newer update and stage it for the next start. Nothing
 * the server names is fetched before the native side verified the manifest's
 * signature; files then come `PARALLEL_DOWNLOADS` at a time, none larger than
 * its signed size, each handed to the native side as it arrives.
 */
export async function checkForUpdate(
	options: CheckOptions = {},
): Promise<CheckResult> {
	const make = options.request ?? platformRequest;
	const status = updateStatus();
	const base = `${status.url}/${status.platform}/${encodeURIComponent(status.runtimeVersion)}`;
	const latest = `${base}/latest`;
	const answer = await download(make, latest, MAX_LATEST_BYTES, "text");
	if (answer.status === 204) return { kind: "none" };
	if (!succeeded(answer.status)) {
		throw new E_ROBLEDO_BAD_RESPONSE([`${latest} answered ${answer.status}`]);
	}
	let body: unknown;
	try {
		body = JSON.parse(String(answer.body));
	} catch {
		body = null;
	}
	const manifest = text(body, "manifest");
	const signature = text(body, "signature");
	if (manifest === "" || signature === "") {
		throw new E_ROBLEDO_BAD_RESPONSE([
			`${latest} did not answer a manifest and a signature`,
		]);
	}
	let verified: unknown;
	try {
		verified = JSON.parse(native().verify(manifest, signature));
	} catch (error) {
		throw refused(claimedId(manifest), error);
	}
	const id = text(verified, "id");
	if (Reflect.get(Object(verified), "staging") !== true) {
		return { kind: id === status.current ? "current" : "staged", id };
	}
	// The manifest is the publisher's from here on: its paths and sizes hold.
	const queue = listedFiles(manifest);
	// One failure stops the others: the downloads under way are aborted, and
	// nothing more is fetched or handed over for a refused update.
	let failed = false;
	const inFlight = new Set<() => void>();
	const fetchOne = async (path: string, size: number) => {
		const url = `${base}/${encodeURIComponent(id)}/files/${path.split("/").map(encodeURIComponent).join("/")}`;
		const file = await download(make, url, size, "arraybuffer", inFlight);
		if (failed) return;
		const data = file.body;
		if (!(data instanceof ArrayBuffer)) {
			throw new E_ROBLEDO_BAD_RESPONSE([`${url} answered ${file.status}`]);
		}
		try {
			native().receive(path, data);
		} catch (error) {
			throw refused(id, error);
		}
	};
	const worker = async () => {
		for (let next = queue.shift(); next && !failed; next = queue.shift()) {
			try {
				await fetchOne(next.path, next.size);
			} catch (error) {
				if (!failed) {
					failed = true;
					for (const cancel of [...inFlight]) cancel();
				}
				throw error;
			}
		}
	};
	await Promise.all(Array.from({ length: PARALLEL_DOWNLOADS }, worker));
	try {
		return { kind: "staged", id: native().finish() };
	} catch (error) {
		throw refused(id, error);
	}
}

/** The current update reached its first screen: keep it. */
export function markReady(): void {
	native().ready();
}
