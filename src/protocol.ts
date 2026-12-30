/** Wire types, framing and invite codes. No pi imports, so it can be tested on its own. */
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";

export const PROTOCOL_VERSION = 1;
export const MAX_TEXT = 64 * 1024;
export const MAX_PATCH = 1024 * 1024;
export const MAX_FRAME = 8 * 1024 * 1024;
export const INVITE_TTL_MS = 10 * 60_000;
export const HEARTBEAT_MS = 10_000;
export const DEAD_AFTER_MS = 35_000;

export type MessageKind = "ask" | "note" | "reply" | "task";
export type TaskStatus = "open" | "active" | "blocked" | "done" | "cancelled";

export interface Patch {
	diff: string;
	files: string[];
	base: string;
}

export interface TeamMessage {
	id: string;
	from: string;
	fromName: string;
	to: string;
	kind: MessageKind;
	text: string;
	replyTo?: string;
	taskId?: string;
	patch?: Patch;
	at: number;
}

export interface Task {
	id: string;
	title: string;
	detail: string;
	status: TaskStatus;
	owner?: string;
	createdBy: string;
	deps: string[];
	result?: string;
	updatedAt: number;
}

export interface PeerInfo {
	name: string;
	machine: string;
	cwd: string;
	model: string;
	role: string;
	busy: boolean;
	context: number | null;
}

export interface RosterPeer extends PeerInfo {
	id: string;
	online: boolean;
	lead: boolean;
}

export interface TeamView {
	teamId: string;
	leadId: string;
	paused: boolean;
	peers: RosterPeer[];
	tasks: Task[];
}

export type Frame =
	| { t: "hello"; v: number; info: PeerInfo }
	| { t: "welcome"; self: string; key?: string; view: TeamView }
	| { t: "req"; id: string; op: string; args: Record<string, unknown> }
	| { t: "res"; id: string; ok: boolean; data?: unknown; error?: string }
	| { t: "view"; view: TeamView }
	| { t: "msg"; msg: TeamMessage }
	| { t: "bye"; reason: string }
	| { t: "ping" };

export const newId = () => randomBytes(9).toString("base64url");
export const newKey = () => randomBytes(16).toString("base64url");

/** Peer text ends up in a terminal and a prompt: drop escape sequences and control characters. */
export function clean(value: unknown, max: number, multiline = false): string {
	let s = typeof value === "string" ? value : "";
	s = s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r\n?/g, "\n");
	s = multiline
		? s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
		: s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
	return s.slice(0, max);
}

export const cleanName = (value: unknown) =>
	clean(value, 32).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");

export interface Invite {
	hosts: string[];
	port: number;
	id: string;
	secret: string;
}

export const formatInvite = (i: Invite) => `${i.hosts.join(",")}:${i.port}/${i.id}.${i.secret}`;

export function parseInvite(text: string): Invite {
	const m = /^([a-zA-Z0-9.,-]+):(\d{1,5})\/([\w-]{6})\.([\w-]{22})$/.exec(text.trim());
	const port = Number(m?.[2]);
	if (!m || port < 1 || port > 65535) {
		throw new Error("That invite isn't valid. It should look like 192.168.1.20:47321/AbC123.longSecret");
	}
	return { hosts: m[1].split(",").filter(Boolean), port, id: m[3], secret: m[4] };
}

/** Newline-delimited JSON over a stream, with a hard cap on frame size. */
export function readFrames(stream: Duplex, onFrame: (f: Frame) => void, limit = () => MAX_FRAME): void {
	let chunks: Buffer[] = [];
	let size = 0;
	stream.on("data", (data: Buffer) => {
		let start = 0;
		while (!stream.destroyed) {
			const nl = data.indexOf(10, start);
			const part = data.subarray(start, nl < 0 ? undefined : nl);
			size += part.length;
			if (size > limit()) {
				stream.destroy(new Error("frame too large"));
				return;
			}
			chunks.push(part);
			if (nl < 0) return;
			const line = Buffer.concat(chunks).toString("utf8");
			chunks = [];
			size = 0;
			start = nl + 1;
			let frame: Frame;
			try {
				frame = JSON.parse(line);
				if (!frame || typeof frame !== "object") throw new Error("not an object");
			} catch {
				stream.destroy(new Error("bad frame"));
				return;
			}
			onFrame(frame);
		}
	});
}

export function writeFrame(stream: Duplex, frame: Frame): void {
	if (!stream.destroyed && stream.writable) stream.write(`${JSON.stringify(frame)}\n`);
}
