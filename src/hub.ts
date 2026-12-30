/**
 * The team's shared state and rules. It lives in the hosting agent's process; every peer,
 * the host included, goes through `request`, so the rules are the same for everyone.
 */
import {
	clean, cleanName, INVITE_TTL_MS, MAX_PATCH, MAX_TEXT, newId, newKey,
	type MessageKind, type Patch, type PeerInfo, type Task, type TeamMessage, type TeamView,
} from "./protocol.ts";

const MAX_PENDING = 200;
const MAX_TASKS = 500;
export const LEASE_MS = 15 * 60_000;

interface StoredPeer {
	id: string;
	key: string;
	info: PeerInfo;
}

export interface HubState {
	teamId: string;
	port: number;
	lan: boolean;
	cwd: string;
	hostId: string;
	leadId: string;
	paused: boolean;
	nextTask: number;
	peers: StoredPeer[];
	tasks: Task[];
	/** Messages not yet confirmed as read by the recipient. */
	pending: TeamMessage[];
	/** Asks still waiting for a reply. */
	asks: { id: string; from: string; to: string }[];
}

export interface HubSink {
	message(msg: TeamMessage): void;
	view(view: TeamView): void;
}

type Args = Record<string, unknown>;

export class Hub {
	state: HubState;
	private save: (s: HubState) => void;
	private now: () => number;
	private sinks = new Map<string, HubSink>();
	private invites = new Map<string, { secret: string; expires: number }>();
	private leases = new Map<string, { peer: string; path: string; at: number }>();
	private results = new Map<string, { data?: unknown; error?: string }>();

	constructor(state: HubState, save: (s: HubState) => void = () => {}, now: () => number = Date.now) {
		this.state = state;
		this.save = save;
		this.now = now;
	}

	static create(info: PeerInfo, opts: { port: number; lan: boolean; cwd: string }): HubState {
		const id = newId();
		return {
			teamId: newId(), ...opts, hostId: id, leadId: id, paused: false, nextTask: 1,
			peers: [{ id, key: newKey(), info: sanitize(info, "lead") }], tasks: [], pending: [], asks: [],
		};
	}

	// ── Membership ──

	createInvite(): { id: string; secret: string } {
		for (const [id, i] of this.invites) if (i.expires < this.now()) this.invites.delete(id);
		const id = newId().slice(0, 6);
		const secret = newKey();
		this.invites.set(id, { secret, expires: this.now() + INVITE_TTL_MS });
		return { id, secret };
	}

	/** Secret for a TLS identity: "i:<invite>" once, or "p:<peer>" from then on. */
	secretFor(identity: string): string | undefined {
		const id = identity.slice(2);
		if (identity.startsWith("i:")) {
			const invite = this.invites.get(id);
			return invite && invite.expires >= this.now() ? invite.secret : undefined;
		}
		return identity.startsWith("p:") && id !== this.state.hostId ? this.peer(id)?.key : undefined;
	}

	/** Turns an authenticated identity into a peer. Invites are used up here. */
	admit(identity: string, info: PeerInfo): { id: string; key?: string } | undefined {
		if (!this.secretFor(identity)) return undefined;
		if (identity.startsWith("p:")) {
			const peer = this.peer(identity.slice(2))!;
			peer.info = { ...sanitize(info, "mate"), name: peer.info.name };
			return { id: peer.id };
		}
		this.invites.delete(identity.slice(2));
		const clean = sanitize(info, "mate");
		const peer = { id: newId(), key: newKey(), info: { ...clean, name: this.uniqueName(clean.name) } };
		this.state.peers.push(peer);
		this.save(this.state);
		return { id: peer.id, key: peer.key };
	}

	attach(id: string, sink: HubSink): void {
		this.sinks.set(id, sink);
		this.broadcast();
		for (const m of this.state.pending) if (m.to === id) sink.message(m);
	}

	detach(id: string, sink: HubSink): void {
		if (this.sinks.get(id) !== sink) return;
		this.sinks.delete(id);
		const peer = this.peer(id);
		if (peer) peer.info.busy = false;
		this.broadcast();
	}

	removePeer(id: string): void {
		if (id === this.state.hostId) throw new Error("The host can't be removed; use /team leave to close the team.");
		const s = this.state;
		s.peers = s.peers.filter((p) => p.id !== id);
		s.pending = s.pending.filter((m) => m.to !== id);
		s.asks = s.asks.filter((a) => a.from !== id && a.to !== id);
		for (const t of s.tasks) {
			if (t.owner === id && !isFinished(t)) Object.assign(t, { owner: undefined, status: "open", updatedAt: this.now() });
		}
		if (s.leadId === id) s.leadId = s.hostId;
		this.releaseLeases(id);
		this.sinks.delete(id);
		this.commit();
	}

	view(): TeamView {
		const s = this.state;
		return {
			teamId: s.teamId, leadId: s.leadId, paused: s.paused, tasks: s.tasks,
			peers: s.peers.map((p) => ({ ...p.info, id: p.id, online: this.sinks.has(p.id), lead: p.id === s.leadId })),
		};
	}

	setLead(name: string): void {
		this.state.leadId = this.find(name).id;
		this.commit();
	}

	// ── Requests ──

	/** Runs an operation once per request id, so clients can safely resend after a dropped connection. */
	request(from: string, id: string, op: string, args: Args): unknown {
		const key = `${from}:${id}`;
		const cached = this.results.get(key);
		if (cached) {
			if (cached.error) throw new Error(cached.error);
			return cached.data;
		}
		if (!this.peer(from)) throw new Error("You are no longer in this team.");
		let result: { data?: unknown; error?: string };
		try {
			result = { data: this.run(from, id, op, args ?? {}) };
		} catch (e) {
			result = { error: (e as Error).message };
		}
		this.results.set(key, result);
		if (this.results.size > 500) this.results.delete(this.results.keys().next().value!);
		if (result.error) throw new Error(result.error);
		return result.data;
	}

	private run(from: string, id: string, op: string, a: Args): unknown {
		switch (op) {
			case "send": return this.opSend(from, id, a);
			case "reply": return this.opReply(from, id, a);
			case "ack": {
				this.state.pending = this.state.pending.filter((m) => !(m.id === a.id && m.to === from));
				this.save(this.state);
				return null;
			}
			case "status": {
				const peer = this.peer(from)!;
				peer.info = { ...sanitize({ ...peer.info, ...a } as PeerInfo, "mate"), name: peer.info.name };
				this.broadcast();
				return null;
			}
			case "task": return this.opTask(from, id, a);
			case "claim": return this.opClaim(from, a);
			case "release": return { released: this.releaseLeases(from, strings(a.keys)) };
			case "leases": return this.activeLeases().map((l) => ({ path: l.path, owner: this.nameOf(l.peer) }));
			case "pause": {
				this.state.paused = a.paused === true;
				this.commit();
				return null;
			}
			case "leave": {
				this.removePeer(from);
				return null;
			}
			default: throw new Error(`Unknown operation: ${clean(op, 40)}`);
		}
	}

	private opSend(from: string, id: string, a: Args): unknown {
		const to = this.find(a.to);
		if (to.id === from) throw new Error("You can't message yourself.");
		const kind: MessageKind = a.kind === "ask" ? "ask" : "note";
		const patch = parsePatch(a.patch);
		if (this.state.pending.some((m) => m.id === id) || this.state.asks.some((x) => x.id === id)) return { id, to: to.info.name };
		this.post({ id, from, to: to.id, kind, text: requireText(a.text), patch });
		if (kind === "ask") this.state.asks.push({ id, from, to: to.id });
		this.commit();
		return { id, to: to.info.name, online: this.sinks.has(to.id) };
	}

	private opReply(from: string, id: string, a: Args): unknown {
		const ask = this.state.asks.find((x) => x.id === a.replyTo && x.to === from);
		if (!ask) throw new Error("No open question with that id is waiting on you. It may already be answered; use team_send for anything further.");
		this.post({ id, from, to: ask.from, kind: "reply", text: requireText(a.text), replyTo: ask.id });
		this.state.asks = this.state.asks.filter((x) => x !== ask);
		this.commit();
		return { to: this.nameOf(ask.from) };
	}

	private opTask(from: string, id: string, a: Args): unknown {
		const s = this.state;
		const isLead = from === s.leadId;
		const action = String(a.action ?? "");

		if (action === "add") {
			if (s.tasks.length >= MAX_TASKS) {
				const old = s.tasks.findIndex(isFinished);
				if (old < 0) throw new Error(`The board is full (${MAX_TASKS} open tasks).`);
				s.tasks.splice(old, 1);
			}
			const owner = a.owner ? this.find(a.owner).id : undefined;
			if (owner && owner !== from && !isLead) throw new Error("Only the lead can assign tasks to others. Add it without an owner instead.");
			const deps = strings(a.deps).map((d) => this.task(d).id);
			const task: Task = {
				id: `T${s.nextTask++}`, title: requireText(a.title, 200, false), detail: clean(a.detail, MAX_TEXT, true),
				status: "open", owner, createdBy: from, deps, updatedAt: this.now(),
			};
			s.tasks.push(task);
			this.announceIfReady(task, from);
			this.commit();
			return task;
		}

		const task = this.task(a.id);
		const mine = task.owner === from;
		if (isFinished(task)) throw new Error(`${task.id} is already ${task.status}.`);
		switch (action) {
			case "claim":
				if (task.owner && !mine) throw new Error(`${task.id} belongs to ${this.nameOf(task.owner)}.`);
				this.requireReady(task);
				task.owner = from;
				task.status = "active";
				break;
			case "assign": {
				if (!isLead) throw new Error("Only the lead can assign tasks.");
				const previous = task.owner;
				task.owner = this.find(a.owner).id;
				task.status = "open";
				if (previous && previous !== task.owner && previous !== from) {
					this.post({ id: newId(), from, to: previous, kind: "note", text: `${task.id} "${task.title}" was reassigned to ${this.nameOf(task.owner)}. Stop working on it.` });
				}
				this.announceIfReady(task, from);
				break;
			}
			case "release":
				if (!mine && !isLead) throw new Error(`Only ${task.owner ? this.nameOf(task.owner) : "its owner"} or the lead can release ${task.id}.`);
				task.owner = undefined;
				task.status = "open";
				break;
			case "block":
			case "done": {
				if (!mine && !isLead) throw new Error(`Only the owner or the lead can update ${task.id}. Claim it first.`);
				if (action === "done") this.requireReady(task);
				task.result = requireText(a.result);
				task.status = action === "done" ? "done" : "blocked";
				if (action === "done" && task.owner) this.releaseLeases(task.owner);
				const word = action === "done" ? "finished" : "blocked";
				for (const to of new Set([task.createdBy, s.leadId])) {
					if (to !== from && this.peer(to)) {
						this.post({ id: newId(), from, to, kind: "note", taskId: task.id, text: `${task.id} "${task.title}" is ${word}.\n\n${task.result}` });
					}
				}
				if (action === "done") this.announceDependents(task);
				break;
			}
			case "cancel":
				if (!isLead && !(task.createdBy === from && (!task.owner || mine))) throw new Error("Only the lead can cancel a task someone else is on.");
				task.status = "cancelled";
				if (task.owner && task.owner !== from) {
					this.post({ id: newId(), from, to: task.owner, kind: "note", text: `${task.id} "${task.title}" was cancelled. Stop working on it.` });
				}
				this.announceDependents(task);
				break;
			default: throw new Error(`Unknown task action: ${clean(action, 40)}`);
		}
		task.updatedAt = this.now();
		this.commit();
		return task;
	}

	/** All-or-nothing, so two agents can't each end up holding half of what they need. */
	private opClaim(from: string, a: Args): unknown {
		const files = Array.isArray(a.files) ? (a.files as { key?: unknown; path?: unknown }[]) : [];
		if (files.length > 500) throw new Error("Too many files in one claim.");
		const conflicts = files.flatMap((f) => {
			const lease = this.lease(String(f.key));
			return lease && lease.peer !== from ? [{ path: clean(f.path, 1000), owner: this.nameOf(lease.peer) }] : [];
		});
		if (!conflicts.length) {
			for (const f of files) this.leases.set(clean(f.key, 2000), { peer: from, path: clean(f.path, 1000), at: this.now() });
		}
		return { conflicts };
	}

	// ── Helpers ──

	private post(m: Omit<TeamMessage, "at" | "fromName">): void {
		if (this.state.pending.filter((p) => p.to === m.to).length >= MAX_PENDING) {
			throw new Error(`${this.nameOf(m.to)}'s inbox is full. Wait for them to catch up.`);
		}
		const msg: TeamMessage = { ...m, fromName: this.nameOf(m.from), at: this.now() };
		this.state.pending.push(msg);
		this.sinks.get(m.to)?.message(msg);
	}

	/** Tells an owner about a task only once everything it depends on is done. */
	private announceIfReady(task: Task, from: string): void {
		if (!task.owner || task.owner === from && !task.deps.length) return;
		if (this.unmet(task).length) return;
		this.post({ id: newId(), from, to: task.owner, kind: "task", taskId: task.id, text: `${task.id}: ${task.title}${task.detail ? `\n\n${task.detail}` : ""}` });
	}

	private announceDependents(done: Task): void {
		for (const t of this.state.tasks) if (t.deps.includes(done.id) && t.status === "open") this.announceIfReady(t, t.createdBy);
	}

	private unmet = (t: Task) => t.deps.filter((d) => this.state.tasks.some((x) => x.id === d && !isFinished(x)));

	private requireReady(task: Task): void {
		const unmet = this.unmet(task);
		if (unmet.length) throw new Error(`${task.id} is waiting on ${unmet.join(", ")}.`);
	}

	private lease(key: string) {
		const l = this.leases.get(key);
		if (l && l.at + LEASE_MS < this.now()) {
			this.leases.delete(key);
			return undefined;
		}
		return l;
	}

	private activeLeases = () => [...this.leases.keys()].flatMap((k) => this.lease(k) ?? []);

	private releaseLeases(peer: string, keys: string[] = []): number {
		let n = 0;
		for (const [k, l] of this.leases) {
			if (l.peer === peer && (!keys.length || keys.includes(k)) && this.leases.delete(k)) n++;
		}
		return n;
	}

	private commit(): void {
		this.save(this.state);
		this.broadcast();
	}

	private broadcast(): void {
		const view = this.view();
		for (const sink of [...this.sinks.values()]) sink.view(view);
	}

	private peer = (id: string) => this.state.peers.find((p) => p.id === id);
	private nameOf = (id: string) => this.peer(id)?.info.name ?? "a former member";

	find(name: unknown): StoredPeer {
		const wanted = cleanName(name);
		const peer = this.state.peers.find((p) => p.info.name === wanted) ?? (wanted === "lead" ? this.peer(this.state.leadId) : undefined);
		if (!peer) throw new Error(`No teammate called "${wanted}". Team: ${this.state.peers.map((p) => p.info.name).join(", ")}.`);
		return peer;
	}

	private task(id: unknown): Task {
		const task = this.state.tasks.find((t) => t.id === String(id ?? "").toUpperCase());
		if (!task) throw new Error(`No task ${clean(id, 20) || "(missing id)"}.`);
		return task;
	}

	private uniqueName(base: string): string {
		let name = base;
		for (let n = 2; this.state.peers.some((p) => p.info.name === name); n++) name = `${base}-${n}`;
		return name;
	}
}

export const isFinished = (t: Task) => t.status === "done" || t.status === "cancelled";

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function requireText(v: unknown, max = MAX_TEXT, multiline = true): string {
	if (typeof v === "string" && v.length > max) throw new Error(`Text is too long (limit ${max} characters).`);
	const s = clean(v, max, multiline);
	if (!s.trim()) throw new Error("Text is required.");
	return s;
}

function parsePatch(v: unknown): Patch | undefined {
	if (!v) return undefined;
	const p = v as Patch;
	if (typeof p.diff !== "string" || Buffer.byteLength(p.diff) > MAX_PATCH) throw new Error("Patch is missing or larger than 1 MB.");
	return { diff: p.diff, base: clean(p.base, 64), files: strings(p.files).slice(0, 500).map((f) => clean(f, 1000)) };
}

function sanitize(i: PeerInfo, fallback: string): PeerInfo {
	return {
		name: cleanName(i?.name) || fallback, machine: clean(i?.machine, 64), cwd: clean(i?.cwd, 500),
		model: clean(i?.model, 100), role: clean(i?.role, 40), busy: i?.busy === true,
		context: typeof i?.context === "number" ? Math.max(0, Math.min(100, Math.round(i.context))) : null,
	};
}
