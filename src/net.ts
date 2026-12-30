/**
 * Encrypted links between agents. TLS 1.2 with ECDHE-PSK: both ends prove they hold the same
 * secret, nothing is sent in the clear, and there are no certificates to manage.
 */
import { randomUUID } from "node:crypto";
import { createServer, connect, type Server, type TLSSocket } from "node:tls";
import { constants } from "node:crypto";
import type { Hub, HubSink } from "./hub.ts";
import {
	DEAD_AFTER_MS, HEARTBEAT_MS, MAX_FRAME, PROTOCOL_VERSION, readFrames, writeFrame,
	type Frame, type PeerInfo, type TeamMessage, type TeamView,
} from "./protocol.ts";

const TLS = {
	ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
	minVersion: "TLSv1.2",
	maxVersion: "TLSv1.2",
	// No resumption: a removed peer must not get back in on an old session.
	secureOptions: constants.SSL_OP_NO_TICKET,
} as const;

const keyBytes = (secret: string) => Buffer.from(secret, "base64url");

export interface LinkEvents {
	message(msg: TeamMessage): void;
	view(view: TeamView): void;
	/** The connection came up or went down; a client keeps retrying by itself. */
	online(online: boolean): void;
	/** The link is over for good. */
	closed(reason: string): void;
}

export interface Link {
	self: string;
	request<T = unknown>(op: string, args?: Record<string, unknown>): Promise<T>;
	close(): void;
}

// ── Host ──

export interface HostServer {
	port: number;
	kick(id: string): void;
	close(): void;
}

export async function serve(hub: Hub, host: string, port: number): Promise<HostServer> {
	const identities = new WeakMap<object, string>();
	const live = new Map<string, TLSSocket>();
	const sockets = new Set<TLSSocket>();

	const server: Server = createServer({
		...TLS,
		handshakeTimeout: 5_000,
		pskCallback(socket, identity) {
			const secret = hub.secretFor(identity);
			if (!secret) return null;
			identities.set(socket, identity);
			return keyBytes(secret);
		},
	});
	server.maxConnections = 64;
	server.on("tlsClientError", () => {});
	server.on("secureConnection", (socket) => {
		const identity = identities.get(socket);
		if (!identity) return void socket.destroy();
		sockets.add(socket);
		socket.setNoDelay(true);
		let id: string | undefined;
		let sink: HubSink | undefined;
		const hello = setTimeout(() => socket.destroy(), 5_000);
		socket.setTimeout(DEAD_AFTER_MS, () => socket.destroy());
		socket.on("error", () => {});
		socket.on("close", () => {
			clearTimeout(hello);
			sockets.delete(socket);
			if (id && live.get(id) === socket) live.delete(id);
			if (id && sink) hub.detach(id, sink);
		});
		readFrames(socket, (f) => {
			if (!id) {
				clearTimeout(hello);
				if (f.t !== "hello" || f.v !== PROTOCOL_VERSION) return void bye(socket, "This team runs a different version of pi-to-pi. Update both machines.");
				const peer = hub.admit(identity, f.info);
				if (!peer) return void bye(socket, "That invite was already used or has expired. Ask the host for a new one.");
				id = peer.id;
				const previous = live.get(id);
				live.set(id, socket);
				if (previous) bye(previous, "This agent connected from another session.");
				sink = {
					message: (msg) => writeFrame(socket, { t: "msg", msg }),
					view: (view) => writeFrame(socket, { t: "view", view }),
				};
				writeFrame(socket, { t: "welcome", self: id, key: peer.key, view: hub.view() });
				hub.attach(id, sink);
				return;
			}
			if (f.t === "ping") return writeFrame(socket, { t: "ping" });
			if (f.t !== "req" || typeof f.id !== "string" || live.get(id) !== socket) return;
			try {
				writeFrame(socket, { t: "res", id: f.id, ok: true, data: hub.request(id, f.id, String(f.op), f.args) });
			} catch (e) {
				writeFrame(socket, { t: "res", id: f.id, ok: false, error: (e as Error).message });
			}
		}, () => (id ? MAX_FRAME : 16 * 1024));
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			server.on("error", () => {});
			resolve();
		});
	});

	return {
		port: (server.address() as { port: number }).port,
		kick(id) {
			hub.removePeer(id);
			const socket = live.get(id);
			if (socket) bye(socket, "The host removed you from the team.");
		},
		close() {
			server.close();
			// Not a goodbye: peers keep their pairing and reconnect if the host comes back.
			for (const s of sockets) s.destroy();
		},
	};
}

function bye(socket: TLSSocket, reason: string): void {
	writeFrame(socket, { t: "bye", reason });
	socket.end();
	setTimeout(() => socket.destroy(), 1_000).unref();
}

/** The host agent's own link: same interface, no socket. */
export function localLink(hub: Hub, events: LinkEvents): Link {
	const id = hub.state.hostId;
	let open = true;
	// Deferred so callers never see their own request's events before its result.
	const later = (fn: () => void) => setImmediate(() => open && fn());
	const sink: HubSink = { message: (m) => later(() => events.message(m)), view: (v) => later(() => events.view(v)) };
	hub.attach(id, sink);
	return {
		self: id,
		request: async <T>(op: string, args = {}) => hub.request(id, randomUUID(), op, args) as T,
		close() {
			open = false;
			hub.detach(id, sink);
		},
	};
}

// ── Client ──

export interface Credentials {
	hosts: string[];
	port: number;
	identity: string;
	secret: string;
}

interface Waiting {
	frame: Extract<Frame, { t: "req" }>;
	resolve(data: unknown): void;
	reject(e: Error): void;
	timer: NodeJS.Timeout;
}

/** Connects once (rejecting on failure), then keeps itself connected until closed. */
export async function join(
	creds: Credentials,
	info: () => PeerInfo,
	events: LinkEvents,
	opts: { onKey?: (self: string, key: string) => void; persistent?: boolean; requestTimeoutMs?: number } = {},
): Promise<Link> {
	const waiting = new Map<string, Waiting>();
	let socket: TLSSocket | undefined;
	let self = "";
	let done = false;
	let retry: NodeJS.Timeout | undefined;
	let attempt = 0;

	const finish = (reason: string) => {
		if (done) return;
		done = true;
		clearTimeout(retry);
		for (const w of waiting.values()) {
			clearTimeout(w.timer);
			w.reject(new Error(reason));
		}
		waiting.clear();
		socket?.destroy();
	};

	const open = (host: string) =>
		new Promise<void>((resolve, reject) => {
			let welcomed = false;
			let ended = false;
			let failure = new Error(`Could not reach ${host}:${creds.port}.`);
			const s = connect({
				...TLS, host, port: creds.port, checkServerIdentity: () => undefined,
				pskCallback: () => ({ psk: keyBytes(creds.secret), identity: creds.identity }),
			});
			const deadline = setTimeout(() => s.destroy(), 6_000);
			const beat = setInterval(() => writeFrame(s, { t: "ping" }), HEARTBEAT_MS);
			s.setNoDelay(true);
			s.on("secureConnect", () => writeFrame(s, { t: "hello", v: PROTOCOL_VERSION, info: info() }));
			s.on("error", (e: NodeJS.ErrnoException) => {
				if (/PSK_IDENTITY|MAC|DECRYPT/i.test(`${e.code}`)) {
					failure = Object.assign(new Error("The host didn't accept this pairing. The invite may have expired or been used, or you were removed. Ask for a new one."), { fatal: true });
				} else if (e.code) failure = new Error(`Could not reach ${host}:${creds.port} (${e.code}).`);
			});
			s.on("close", () => {
				clearTimeout(deadline);
				clearInterval(beat);
				if (!welcomed) return reject(failure);
				if (socket !== s) return;
				socket = undefined;
				if (done || ended) return;
				events.online(false);
				reconnect();
			});
			readFrames(s, (f) => {
				if (done) return;
				switch (f.t) {
					case "welcome":
						welcomed = true;
						clearTimeout(deadline);
						s.setTimeout(DEAD_AFTER_MS, () => s.destroy());
						socket = s;
						attempt = 0;
						self = f.self;
						if (f.key) {
							// The invite is spent; every later connection uses our own key.
							creds.identity = `p:${f.self}`;
							creds.secret = f.key;
							opts.onKey?.(f.self, f.key);
						}
						resolve();
						events.online(true);
						events.view(f.view);
						for (const w of waiting.values()) writeFrame(s, w.frame);
						break;
					case "view": events.view(f.view); break;
					case "msg": events.message(f.msg); break;
					case "res": {
						const w = waiting.get(f.id);
						if (!w) break;
						waiting.delete(f.id);
						clearTimeout(w.timer);
						if (f.ok) w.resolve(f.data);
						else w.reject(new Error(f.error ?? "Request failed."));
						break;
					}
					case "bye":
						ended = true;
						failure = Object.assign(new Error(f.reason), { fatal: true });
						if (welcomed) {
							finish(f.reason);
							events.closed(f.reason);
						}
						break;
				}
			});
		});

	const tryHosts = async () => {
		let last: Error = new Error("No address to connect to.");
		for (const host of creds.hosts) {
			if (done) return;
			try {
				await open(host);
				if (done) (socket as TLSSocket | undefined)?.destroy();
				return;
			} catch (e) {
				last = e as Error;
				if ((e as { fatal?: boolean }).fatal) break;
			}
		}
		throw last;
	};

	const reconnect = () => {
		if (done) return;
		const delay = Math.min(30_000, 500 * 2 ** Math.min(attempt++, 6)) * (0.75 + Math.random() / 2);
		retry = setTimeout(() => {
			tryHosts().catch((e) => {
				if (done) return;
				if ((e as { fatal?: boolean }).fatal) {
					finish(e.message);
					events.closed(e.message);
				} else reconnect();
			});
		}, delay);
	};

	try {
		await tryHosts();
	} catch (e) {
		if (!opts.persistent || (e as { fatal?: boolean }).fatal) {
			finish((e as Error).message);
			throw e;
		}
		events.online(false);
		reconnect();
	}

	return {
		get self() {
			return self || creds.identity.slice(2);
		},
		request<T>(op: string, args: Record<string, unknown> = {}) {
			if (done) return Promise.reject(new Error("Not connected to a team."));
			return new Promise<T>((resolve, reject) => {
				const frame = { t: "req" as const, id: randomUUID(), op, args };
				const timer = setTimeout(() => {
					waiting.delete(frame.id);
					reject(new Error("The team host isn't reachable right now, so this may not have gone through. It will reconnect automatically; check team_status before retrying."));
				}, opts.requestTimeoutMs ?? 15_000);
				waiting.set(frame.id, { frame, resolve: resolve as (d: unknown) => void, reject, timer });
				if (socket) writeFrame(socket, frame);
			});
		},
		close: () => finish("Left the team."),
	};
}
