import { Exception } from "@c9up/flare";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkForUpdate,
	errors,
	MAX_LATEST_BYTES,
	markReady,
	NATIVE_GLOBAL,
	type NativeRobledo,
	PARALLEL_DOWNLOADS,
	type UpdateRequest,
	updateStatus,
	useNative,
} from "../../src/mobile/index.js";

/**
 * Stands in for the native side: `verify` refuses what `refuse` says (the
 * signature check, the order…), records when it was asked, and takes the
 * files one by one as the Rust client does.
 */
class FakeNative implements NativeRobledo {
	current: string | null = null;
	pending: string | null = null;
	/** What happened, in order: "verify", "receive <path> <bytes>", "finish". */
	log: string[] = [];
	readies = 0;
	refuse: string | null = null;
	refuseFile: string | null = null;
	#receiving: string | null = null;

	status(): string {
		return JSON.stringify({
			url: "https://api.example.com/__robledo",
			runtimeVersion: "rt1",
			platform: "android",
			current: this.current,
			pending: this.pending,
		});
	}
	verify(manifest: string, _signature: string): string {
		this.log.push("verify");
		if (this.refuse) throw new Error(this.refuse);
		const id: unknown = JSON.parse(manifest).id;
		const known = id === this.current || id === this.pending;
		this.#receiving = known || typeof id !== "string" ? null : id;
		return JSON.stringify({ id, staging: !known });
	}
	receive(path: string, file: ArrayBuffer): void {
		if (this.refuseFile) throw new Error(this.refuseFile);
		this.log.push(`receive ${path} ${file.byteLength}`);
	}
	finish(): string {
		this.log.push("finish");
		this.pending = this.#receiving;
		return this.pending ?? "";
	}
	ready(): void {
		this.readies++;
	}
}

const manifest = JSON.stringify({
	id: "u2",
	createdAt: 1_780_272_000,
	files: [
		{ path: "index.android.bundle", size: 10 },
		{ path: "assets/logo 1.png", size: 3 },
	],
});

type Answer = {
	status: number;
	/** What `latest` answers, sent as JSON text. */
	body?: unknown;
	/** A file's size, sent in one chunk unless `chunks` says otherwise. */
	bytes?: number;
	/** The Content-Length header. */
	length?: string;
	/** The Content-Encoding header. */
	encoding?: string;
	/** How the body arrives, chunk by chunk. */
	chunks?: number[];
	/** Sends 64 KiB chunks until aborted, with no Content-Length. */
	endless?: boolean;
	/** The connection drops after the headers. */
	drop?: boolean;
	/** The body comes back as neither text nor bytes. */
	odd?: boolean;
};

/** What happened to one request. */
type Sent = {
	url: string;
	headers: { [name: string]: string };
	/** Bytes the "native side" received before the request ended. */
	received: number;
	/** The body was handed to JavaScript. */
	handed: boolean;
	aborted: boolean;
};

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * A server behind a stand-in for the host's XMLHttpRequest: the headers come
 * first (readyState 2), then progress events whose `loaded` counts every byte
 * received so far, and the body only once whole, as `load` fires: the body is
 * held natively until it is complete.
 */
function server(answers: { [url: string]: Answer }) {
	const sent: Sent[] = [];
	let open = 0;
	let peak = 0;
	class FakeRequest implements UpdateRequest {
		responseType: "" | "arraybuffer" | "text" = "";
		readyState = 0;
		status = 0;
		response: unknown = null;
		onreadystatechange: (() => void) | null = null;
		onprogress: ((event: { loaded: number }) => void) | null = null;
		onload: (() => void) | null = null;
		onerror: (() => void) | null = null;
		ontimeout: (() => void) | null = null;
		#url = "";
		#headers: { [name: string]: string } = {};
		#answer: Answer = { status: 404 };
		#sent: Sent | null = null;
		open(_method: string, url: string): void {
			this.#url = url;
			this.readyState = 1;
		}
		setRequestHeader(name: string, value: string): void {
			this.#headers[name.toLowerCase()] = value;
		}
		getResponseHeader(name: string): string | null {
			const key = name.toLowerCase();
			if (key === "content-length") return this.#answer.length ?? null;
			if (key === "content-encoding") return this.#answer.encoding ?? null;
			return null;
		}
		send(): void {
			const record: Sent = {
				url: this.#url,
				headers: this.#headers,
				received: 0,
				handed: false,
				aborted: false,
			};
			this.#sent = record;
			sent.push(record);
			open += 1;
			peak = Math.max(peak, open);
			void this.#serve(record);
		}
		abort(): void {
			const record = this.#sent;
			if (!record || record.aborted) return;
			record.aborted = true;
			open -= 1;
			this.readyState = 4;
			this.onreadystatechange?.();
		}
		async #serve(record: Sent): Promise<void> {
			await tick();
			const answer = answers[record.url] ?? { status: 404 };
			this.#answer = answer;
			this.status = answer.status;
			this.readyState = 2;
			this.onreadystatechange?.();
			if (record.aborted) return;
			if (answer.drop) {
				open -= 1;
				this.readyState = 4;
				this.onreadystatechange?.();
				this.onerror?.();
				return;
			}
			const text = answer.body === undefined ? "" : JSON.stringify(answer.body);
			const size = answer.bytes ?? text.length;
			const chunks = answer.chunks ?? (size > 0 ? [size] : []);
			for (let i = 0; answer.endless ? i < 10_000 : i < chunks.length; i++) {
				await tick();
				if (record.aborted) return;
				record.received += answer.endless ? 65_536 : (chunks[i] ?? 0);
				this.readyState = 3;
				this.onprogress?.({ loaded: record.received });
			}
			await tick();
			if (record.aborted) return;
			open -= 1;
			record.handed = true;
			this.response = answer.odd
				? 42
				: this.responseType === "text"
					? text
					: new ArrayBuffer(record.received);
			this.readyState = 4;
			this.onreadystatechange?.();
			this.onload?.();
		}
	}
	return {
		request: () => new FakeRequest(),
		sent,
		asked: () => sent.map((record) => record.url),
		peak: () => peak,
		open: () => open,
	};
}

const base = "https://api.example.com/__robledo/android/rt1";

afterEach(() => useNative(null));

async function code(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run();
	} catch (error) {
		return error instanceof Exception ? error.code : String(error);
	}
	return undefined;
}

describe("checkForUpdate", () => {
	it("has the manifest verified, then hands each file over as it arrives", async () => {
		const native = new FakeNative();
		useNative(native);
		const { request, sent } = server({
			[`${base}/latest`]: { status: 200, body: { manifest, signature: "sig" } },
			[`${base}/u2/files/index.android.bundle`]: { status: 200, bytes: 10 },
			[`${base}/u2/files/assets/logo%201.png`]: { status: 200, bytes: 3 },
		});
		expect(await checkForUpdate({ request })).toEqual({
			kind: "staged",
			id: "u2",
		});
		expect(native.log).toEqual([
			"verify",
			"receive index.android.bundle 10",
			"receive assets/logo 1.png 3",
			"finish",
		]);
		expect(sent).toHaveLength(3);
		// Asked again: already staged, nothing downloaded.
		expect(await checkForUpdate({ request })).toEqual({
			kind: "staged",
			id: "u2",
		});
		expect(sent).toHaveLength(4);
	});

	it("fetches nothing a manifest names before its signature holds", async () => {
		const native = new FakeNative();
		native.refuse = "the manifest's signature does not match the app's key";
		useNative(native);
		// What a hostile server answers: thousands of files, a garbage signature.
		const many = JSON.stringify({
			id: "evil",
			files: Array.from({ length: 2000 }, (_, i) => ({
				path: `f/${i}.bin`,
				size: 65536,
			})),
		});
		const hostile = server({
			[`${base}/latest`]: {
				status: 200,
				body: { manifest: many, signature: "AAAA" },
			},
		});
		expect(await code(() => checkForUpdate({ request: hostile.request }))).toBe(
			"E_ROBLEDO_REFUSED",
		);
		expect(hostile.asked()).toEqual([`${base}/latest`]);
		expect(native.log).toEqual(["verify"]);
	});

	it("fetches a few files at a time", async () => {
		const native = new FakeNative();
		useNative(native);
		const files = Array.from({ length: 20 }, (_, i) => ({
			path: `f/${i}`,
			size: 1,
		}));
		const answers: { [url: string]: Answer } = {
			[`${base}/latest`]: {
				status: 200,
				body: { manifest: JSON.stringify({ id: "u3", files }), signature: "s" },
			},
		};
		for (const file of files)
			answers[`${base}/u3/files/${file.path}`] = { status: 200, bytes: 1 };
		const many = server(answers);
		expect(await checkForUpdate({ request: many.request })).toEqual({
			kind: "staged",
			id: "u3",
		});
		expect(many.sent).toHaveLength(21);
		expect(many.peak()).toBeLessThanOrEqual(PARALLEL_DOWNLOADS);
		expect(many.peak()).toBeGreaterThan(1);
	});

	it("refuses a file larger than its signed size, and fetches nothing more", async () => {
		const bundle = `${base}/u2/files/index.android.bundle`;
		const answers = (file: Answer) => ({
			[`${base}/latest`]: { status: 200, body: { manifest, signature: "s" } },
			[bundle]: file,
			[`${base}/u2/files/assets/logo%201.png`]: { status: 200, bytes: 3 },
		});
		// It says so up front: aborted on the headers, not a byte received.
		let native = new FakeNative();
		useNative(native);
		const announced = server(
			answers({ status: 200, length: "1000000000", bytes: 10 }),
		);
		expect(
			await code(() => checkForUpdate({ request: announced.request })),
		).toBe("E_ROBLEDO_BAD_RESPONSE");
		const big = announced.sent.find((record) => record.url === bundle);
		expect(big).toMatchObject({ aborted: true, handed: false, received: 0 });
		expect(native.log).not.toContain("finish");
		// No length: aborted at the first progress event past the signed size.
		native = new FakeNative();
		useNative(native);
		const streamed = server(answers({ status: 200, chunks: [6, 6, 6, 6] }));
		expect(
			await code(() => checkForUpdate({ request: streamed.request })),
		).toBe("E_ROBLEDO_BAD_RESPONSE");
		expect(streamed.sent.find((record) => record.url === bundle)).toMatchObject(
			{ aborted: true, handed: false, received: 12 },
		);
		expect(
			native.log.filter((line) => line.startsWith("receive index")),
		).toEqual([]);
		expect(streamed.open()).toBe(0);
	});

	it("aborts endless bodies without a length on every worker, each near its signed size", async () => {
		const native = new FakeNative();
		useNative(native);
		const files = Array.from({ length: 8 }, (_, i) => ({
			path: `f/${i}`,
			size: 100_000,
		}));
		const answers: { [url: string]: Answer } = {
			[`${base}/latest`]: {
				status: 200,
				body: { manifest: JSON.stringify({ id: "u4", files }), signature: "s" },
			},
		};
		for (const file of files)
			answers[`${base}/u4/files/${file.path}`] = { status: 200, endless: true };
		const hostile = server(answers);
		expect(await code(() => checkForUpdate({ request: hostile.request }))).toBe(
			"E_ROBLEDO_BAD_RESPONSE",
		);
		// Let the workers still running see the failure.
		for (let i = 0; i < 10; i++) await tick();
		const downloads = hostile.sent.filter((record) =>
			record.url.includes("/files/"),
		);
		expect(downloads.length).toBeGreaterThan(0);
		expect(downloads.length).toBeLessThanOrEqual(PARALLEL_DOWNLOADS);
		for (const record of downloads) {
			expect(record).toMatchObject({ aborted: true, handed: false });
			// The signed size plus the one chunk that crossed it, never more.
			expect(record.received).toBeLessThanOrEqual(100_000 + 65_536);
		}
		expect(hostile.open()).toBe(0);
		expect(native.log).toEqual(["verify"]);
	});

	it("asks for the body as it is stored, and refuses a compressed one on its headers", async () => {
		const native = new FakeNative();
		useNative(native);
		const latest = `${base}/latest`;
		const gzipped = server({
			[latest]: {
				status: 200,
				encoding: "gzip",
				body: { manifest, signature: "s" },
			},
		});
		expect(await code(() => checkForUpdate({ request: gzipped.request }))).toBe(
			"E_ROBLEDO_BAD_RESPONSE",
		);
		expect(gzipped.sent).toEqual([
			{
				url: latest,
				headers: { "accept-encoding": "identity" },
				received: 0,
				handed: false,
				aborted: true,
			},
		]);
		// Identity said out loud is what was asked.
		const plain = server({
			[latest]: { status: 204, encoding: "identity" },
		});
		expect(await checkForUpdate({ request: plain.request })).toEqual({
			kind: "none",
		});
	});

	it("names a connection that drops, and one that hands back no body", async () => {
		useNative(new FakeNative());
		const dropped = server({ [`${base}/latest`]: { status: 200, drop: true } });
		expect(await code(() => checkForUpdate({ request: dropped.request }))).toBe(
			"E_ROBLEDO_BAD_RESPONSE",
		);
		// A request that hands back its body in a shape it was not asked for.
		const odd = server({
			[`${base}/latest`]: { status: 200, body: {}, odd: true },
		});
		expect(await code(() => checkForUpdate({ request: odd.request }))).toBe(
			"E_ROBLEDO_BAD_RESPONSE",
		);
	});

	it("reads a file arriving in pieces of the right size whole", async () => {
		const native = new FakeNative();
		useNative(native);
		const { request } = server({
			[`${base}/latest`]: { status: 200, body: { manifest, signature: "s" } },
			[`${base}/u2/files/index.android.bundle`]: {
				status: 200,
				chunks: [4, 6],
			},
			[`${base}/u2/files/assets/logo%201.png`]: {
				status: 200,
				length: "3",
				bytes: 3,
			},
		});
		expect(await checkForUpdate({ request })).toEqual({
			kind: "staged",
			id: "u2",
		});
		expect(native.log).toContain("receive index.android.bundle 10");
	});

	it("refuses a latest answer larger than it reads, before holding it", async () => {
		useNative(new FakeNative());
		const latest = `${base}/latest`;
		const big = server({
			[latest]: {
				status: 200,
				length: String(MAX_LATEST_BYTES + 1),
				body: {},
			},
		});
		expect(await code(() => checkForUpdate({ request: big.request }))).toBe(
			"E_ROBLEDO_BAD_RESPONSE",
		);
		expect(big.sent[0]).toMatchObject({ aborted: true, received: 0 });
		// No length, streamed: aborted once past the limit, never handed over.
		const endless = server({ [latest]: { status: 200, endless: true } });
		expect(await code(() => checkForUpdate({ request: endless.request }))).toBe(
			"E_ROBLEDO_BAD_RESPONSE",
		);
		const record = endless.sent[0];
		expect(record).toMatchObject({ aborted: true, handed: false });
		expect(record?.received).toBeGreaterThan(MAX_LATEST_BYTES);
		expect(record?.received).toBeLessThanOrEqual(MAX_LATEST_BYTES + 65_536);
		// A body that only says how large it was once whole is still refused.
		const long = server({
			[latest]: {
				status: 200,
				body: { manifest: " ".repeat(MAX_LATEST_BYTES + 1), signature: "s" },
				chunks: [],
			},
		});
		expect(await code(() => checkForUpdate({ request: long.request }))).toBe(
			"E_ROBLEDO_BAD_RESPONSE",
		);
	});

	it("uses the host's XMLHttpRequest, and names its absence", async () => {
		useNative(new FakeNative());
		expect(await code(() => checkForUpdate())).toBe("E_ROBLEDO_NO_HTTP_CLIENT");
		const { request, sent } = server({ [`${base}/latest`]: { status: 204 } });
		const Platform = function PlatformRequest() {
			return request();
		};
		Reflect.set(globalThis, "XMLHttpRequest", Platform);
		try {
			expect(await checkForUpdate()).toEqual({ kind: "none" });
		} finally {
			Reflect.deleteProperty(globalThis, "XMLHttpRequest");
		}
		expect(sent).toHaveLength(1);
	});

	it("does nothing when there is no update or it is the one running", async () => {
		const native = new FakeNative();
		useNative(native);
		expect(
			await checkForUpdate({
				request: server({ [`${base}/latest`]: { status: 204 } }).request,
			}),
		).toEqual({ kind: "none" });
		native.current = "u2";
		expect(
			await checkForUpdate({
				request: server({
					[`${base}/latest`]: {
						status: 200,
						body: { manifest, signature: "s" },
					},
				}).request,
			}),
		).toEqual({ kind: "current", id: "u2" });
		expect(native.log).toEqual(["verify"]);
	});

	it("names a bad answer, a replayed update, and what the phone refused", async () => {
		const native = new FakeNative();
		useNative(native);
		expect(
			await code(() =>
				checkForUpdate({
					request: server({ [`${base}/latest`]: { status: 500 } }).request,
				}),
			),
		).toBe("E_ROBLEDO_BAD_RESPONSE");
		expect(
			await code(() =>
				checkForUpdate({
					request: server({
						[`${base}/latest`]: { status: 200, body: { nope: 1 } },
					}).request,
				}),
			),
		).toBe("E_ROBLEDO_BAD_RESPONSE");
		// The files are missing on the server.
		expect(
			await code(() =>
				checkForUpdate({
					request: server({
						[`${base}/latest`]: {
							status: 200,
							body: { manifest, signature: "s" },
						},
					}).request,
				}),
			),
		).toBe("E_ROBLEDO_BAD_RESPONSE");
		const all = server({
			[`${base}/latest`]: { status: 200, body: { manifest, signature: "s" } },
			[`${base}/u2/files/index.android.bundle`]: { status: 200, bytes: 10 },
			[`${base}/u2/files/assets/logo%201.png`]: { status: 200, bytes: 3 },
		});
		native.refuse =
			"E_ROBLEDO_NOT_NEWER: update u1 was built at 1, not after 2, the newest this phone accepted";
		let thrown: unknown;
		try {
			await checkForUpdate({ request: all.request });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(errors.E_ROBLEDO_NOT_NEWER);
		expect(Reflect.get(Object(thrown), "message")).toBe(
			"[robledo] update u1 was built at 1, not after 2, the newest this phone accepted",
		);
		native.refuse = "the manifest's signature does not match the app's key";
		expect(await code(() => checkForUpdate({ request: all.request }))).toBe(
			"E_ROBLEDO_REFUSED",
		);
		native.refuse = null;
		native.refuseFile =
			"index.android.bundle does not match its digest in the manifest";
		expect(await code(() => checkForUpdate({ request: all.request }))).toBe(
			"E_ROBLEDO_REFUSED",
		);
		// A manifest that is not even JSON is named by what it claims: nothing.
		native.refuse = "manifest: expected value";
		const garbage = server({
			[`${base}/latest`]: {
				status: 200,
				body: { manifest: "{", signature: "s" },
			},
		});
		let named: unknown;
		try {
			await checkForUpdate({ request: garbage.request });
		} catch (error) {
			named = error;
		}
		expect(Reflect.get(Object(named), "message")).toBe(
			"[robledo] update ? refused: manifest: expected value",
		);
	});
});

describe("the native module", () => {
	it("is the functions the app installed, and their absence is named", () => {
		try {
			Reflect.deleteProperty(globalThis, NATIVE_GLOBAL);
			expect(() => updateStatus()).toThrow(errors.E_ROBLEDO_NO_NATIVE_MODULE);
			Reflect.set(globalThis, NATIVE_GLOBAL, { status: "not a function" });
			expect(() => updateStatus()).toThrow(errors.E_ROBLEDO_NO_NATIVE_MODULE);
			const native = new FakeNative();
			Reflect.set(globalThis, NATIVE_GLOBAL, native);
			expect(updateStatus().runtimeVersion).toBe("rt1");
			markReady();
			expect(native.readies).toBe(1);
		} finally {
			Reflect.deleteProperty(globalThis, NATIVE_GLOBAL);
		}
	});
});
