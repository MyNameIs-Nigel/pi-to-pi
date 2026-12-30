/** This agent's membership in a team: connecting, delivering messages, permissions and limits. */
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { join as joinPath } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claimKey, isInside, realPath } from "./files.ts";
import { Hub, type HubState } from "./hub.ts";
import { join, localLink, serve, type Credentials, type HostServer, type Link, type LinkEvents } from "./net.ts";
import { cleanName, formatInvite, INVITE_TTL_MS, newId, parseInvite, type PeerInfo, type RosterPeer, type TeamMessage, type TeamView } from "./protocol.ts";
import { loadRoles, type Role } from "./roles.ts";
import { readJson, remove, writeJson, writePrivate } from "./store.ts";

/** What a teammate's request may make this agent do. */
export const TRUST = ["ask", "read", "full"] as const;
export type Trust = (typeof TRUST)[number];
export const TRUST_TEXT: Record<Trust, string> = {
	ask: "answer questions only, no file access",
	read: "read files in this project",
	full: "edit files and run commands, like you can",
};

export const TOOLS = ["team_status", "team_send", "team_reply", "team_task", "team_files", "team_patch_send", "team_patch_apply"];
const ALLOWED: Record<Exclude<Trust, "full">, Set<string>> = {
	ask: new Set(["team_status", "team_send", "team_reply", "team_task", "team_files"]),
	read: new Set(["team_status", "team_send", "team_reply", "team_task", "team_files", "team_patch_send", "read", "grep", "find", "ls"]),
};

const envLimit = (name: string, fallback: number) => {
	const n = Number(process.env[name]);
	return process.env[name] && Number.isFinite(n) && n > 0 ? n : fallback;
};

interface Membership {
	id: string;
	kind: "host" | "join";
	teamId: string;
	role: string;
	trust: Record<string, Trust>;
	/** Our unanswered questions and the tasks we created: replies to these are answers, not requests. */
	asked: string[];
	created: string[];
	creds?: Credentials;
}

interface LocalInvite {
	invite: string;
	expires: number;
	cwd: string;
}

export const MESSAGE = "team-message";
const ENTRY = "pi-to-pi";
// Survives /new and /reload, which load the extension afresh inside the same process.
const CARRY = Symbol.for("pi-to-pi.membership");
const carried = globalThis as unknown as Record<symbol, string | undefined>;

export class Team {
	private pi: ExtensionAPI;
	private dir = joinPath(getAgentDir(), "pi-team");
	ctx?: ExtensionContext;
	member?: Membership;
	link?: Link;
	hub?: Hub;
	private server?: HostServer;
	view?: TeamView;
	online = false;
	role?: Role;
	private generation = 0;
	private borrowed: string[] = [];

	private queue: TeamMessage[] = [];
	private delivering = new Map<string, TeamMessage>();
	private seen = new Set<string>();
	private openAsks = new Map<string, { msg: TeamMessage; reminded: boolean; warned: boolean }>();
	/** Set while a teammate's message is driving the current run. */
	private driver?: { from: string; name: string; trust: Trust };
	private starting?: NodeJS.Timeout;
	held = false;
	private deliveries = 0;
	private cost = 0;
	private lastContext: number | null = null;
	readonly maxDeliveries = envLimit("PI_TEAM_MAX_MESSAGES", 30);
	readonly maxCost = envLimit("PI_TEAM_MAX_COST", 5);

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	// ── Joining and leaving ──

	async host(opts: { lan: boolean; last: boolean; name?: string }): Promise<string> {
		this.requireFree();
		const ctx = this.ctx!;
		let state: HubState | undefined;
		if (opts.last) {
			state = this.lastHosted(ctx.cwd);
			if (!state) throw new Error("No earlier team was hosted from this folder.");
		} else {
			state = Hub.create({ ...this.info(), name: cleanName(opts.name) || "lead" }, { port: 0, lan: opts.lan, cwd: ctx.cwd });
		}
		const saved = readJson<Membership>(this.memberFile(`${state.teamId}-${state.hostId}`));
		const member = saved ?? this.newMember("host", state.teamId, state.hostId);
		await this.startHost(member, state);
		this.remember(member);
		return this.invite();
	}

	invite(): string {
		if (!this.hub) throw new Error("Only the host can create invites.");
		const { id, secret } = this.hub.createInvite();
		const { port, lan, teamId, cwd } = this.hub.state;
		const code = (hosts: string[]) => formatInvite({ hosts, port, id, secret });
		const local: LocalInvite = { invite: code(["127.0.0.1"]), expires: Date.now() + INVITE_TTL_MS, cwd };
		writeJson(joinPath(this.dir, "invites", `${teamId}.json`), local);
		return code(lan ? lanAddresses() : ["127.0.0.1"]);
	}

	localInvites(): (LocalInvite & { file: string })[] {
		return this.files("invites").flatMap((file) => {
			const i = readJson<LocalInvite>(file);
			if (i && i.expires > Date.now()) return [{ ...i, file }];
			remove(file);
			return [];
		});
	}

	async joinTeam(code: string, name?: string): Promise<void> {
		this.requireFree();
		const i = parseInvite(code);
		const creds: Credentials = { hosts: i.hosts, port: i.port, identity: `i:${i.id}`, secret: i.secret };
		const member = this.newMember("join", "", "");
		member.creds = creds;
		await this.startJoin(member, false, cleanName(name));
		this.remember(member);
	}

	/** Restores the team this session or process belonged to. */
	async restore(reason: string): Promise<void> {
		const ctx = this.ctx!;
		if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
		let id: string | undefined;
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type === "custom" && e.customType === ENTRY) id = (e.data as { member?: string } | undefined)?.member;
		}
		if (reason !== "startup") id = carried[CARRY] ?? id;
		if (!id || !/^[\w-]+$/.test(id)) return;
		const member = readJson<Membership>(this.memberFile(id));
		if (!member) return;
		try {
			if (member.kind === "host") {
				const state = readJson<HubState>(this.hostFile(member.teamId));
				if (!state) return;
				await this.startHost(member, state);
			} else await this.startJoin(member, true);
			this.remember(member);
			this.notify(this.online ? "Rejoined your team." : "The team host isn't reachable yet. Your agent will rejoin when it is.");
		} catch (e) {
			const inUse = (e as NodeJS.ErrnoException).code === "EADDRINUSE";
			this.notify(inUse ? "This session's team is already being hosted by another pi." : `Couldn't rejoin the team: ${(e as Error).message}`, "warning");
		}
	}

	async leave(): Promise<void> {
		const member = this.member;
		if (!member) throw new Error("You're not in a team.");
		if (member.kind === "join") {
			await this.link?.request("leave").catch(() => {});
			remove(this.memberFile(member.id));
		} else remove(joinPath(this.dir, "invites", `${member.teamId}.json`));
		this.forget();
	}

	/** Disconnects without giving up membership, for shutdown and session switches. */
	stop(): void {
		this.generation++;
		clearTimeout(this.starting);
		this.starting = undefined;
		this.link?.close();
		this.server?.close();
		this.link = this.server = this.hub = this.view = this.member = undefined;
		this.online = false;
		this.queue = [];
		this.delivering.clear();
		this.seen.clear();
		this.openAsks.clear();
		this.driver = undefined;
		this.held = false;
		this.deliveries = this.cost = 0;
	}

	private forget(): void {
		this.stop();
		carried[CARRY] = undefined;
		this.pi.appendEntry(ENTRY, {});
		this.pi.setActiveTools(this.pi.getActiveTools().filter((t) => !TOOLS.includes(t) && !this.borrowed.includes(t)));
		this.borrowed = [];
		this.render();
	}

	private remember(member: Membership): void {
		carried[CARRY] = member.id;
		this.save();
		this.pi.appendEntry(ENTRY, { member: member.id });
		// pi leaves these off by default, but a read-only request has no bash to list files with.
		const active = this.pi.getActiveTools();
		this.borrowed = ["grep", "find", "ls"].filter((t) => !active.includes(t));
		this.pi.setActiveTools([...active, ...TOOLS.filter((t) => !active.includes(t)), ...this.borrowed]);
	}

	private async startHost(member: Membership, state: HubState): Promise<void> {
		const gen = ++this.generation;
		const hub = new Hub(state, (s) => writeJson(this.hostFile(s.teamId), s));
		// Listening first also guards the state file: a second host can't take the port.
		const server = await serve(hub, state.lan ? "0.0.0.0" : "127.0.0.1", state.port);
		if (gen !== this.generation) return void server.close();
		state.port = server.port;
		writeJson(this.hostFile(state.teamId), state);
		this.member = member;
		this.hub = hub;
		this.server = server;
		this.setRole(member.role);
		this.online = true;
		this.view = hub.view();
		this.link = localLink(hub, this.events(gen));
		this.reportStatus();
	}

	private async startJoin(member: Membership, persistent: boolean, name = ""): Promise<void> {
		const gen = ++this.generation;
		this.member = member;
		this.setRole(member.role);
		try {
			const link = await join(member.creds!, () => ({ ...this.info(), name: name || member.role || "mate" }), this.events(gen), {
				persistent,
				onKey: (self) => {
					member.id = `${newId()}-${self}`;
					this.save();
				},
			});
			if (gen !== this.generation) return link.close();
			this.link = link;
			member.teamId = this.view?.teamId ?? member.teamId;
			this.reportStatus();
			this.pump();
		} catch (e) {
			this.member = undefined;
			throw e;
		}
	}

	private events(gen: number): LinkEvents {
		const live = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => {
			if (gen === this.generation) fn(...a);
		};
		return {
			message: live((m) => this.receive(m)),
			view: live((v) => this.onView(v)),
			online: live((online) => {
				if (online === this.online) return;
				this.online = online;
				if (this.link) this.notify(online ? "Team connection restored." : "Lost the team host. Your agent can keep working; it will reconnect by itself.", online ? "info" : "warning");
				if (online) setImmediate(() => this.reportStatus());
				this.render();
			}),
			closed: live((reason) => {
				if (this.member) remove(this.memberFile(this.member.id));
				this.forget();
				this.notify(`Left the team: ${reason}`, "warning");
			}),
		};
	}

	private newMember(kind: Membership["kind"], teamId: string, self: string): Membership {
		return { id: `${teamId}-${self}`, kind, teamId, role: "", trust: {}, asked: [], created: [] };
	}

	// ── Who's who ──

	get self(): string {
		return this.link?.self ?? this.hub?.state.hostId ?? "";
	}

	get me(): RosterPeer | undefined {
		return this.view?.peers.find((p) => p.id === this.self);
	}

	nameOf = (id?: string) => this.view?.peers.find((p) => p.id === id)?.name ?? "former member";

	peer(name: string): RosterPeer {
		const wanted = cleanName(name);
		const found = this.view?.peers.find((p) => p.name === wanted && p.id !== this.self);
		if (!found) throw new Error(`No teammate called "${wanted}".`);
		return found;
	}

	trustOf = (id: string): Trust => {
		const t = this.member?.trust[id];
		return t && TRUST.includes(t) ? t : "read";
	};

	setTrust(name: string, trust: Trust): void {
		this.member!.trust[this.peer(name).id] = trust;
		this.save();
		this.render();
	}

	roles(): Map<string, Role> {
		const dirs = [joinPath(getAgentDir(), "team-roles")];
		if (this.ctx?.isProjectTrusted()) dirs.push(joinPath(this.ctx.cwd, CONFIG_DIR_NAME, "team-roles"));
		return loadRoles(dirs);
	}

	setRole(name: string): void {
		const role = name ? this.roles().get(cleanName(name)) : undefined;
		if (name && !role) this.notify(`Role "${name}" wasn't found, so none is active.`, "warning");
		this.role = role;
		this.member!.role = role?.name ?? "";
		this.save();
		if (this.link) this.reportStatus();
	}

	prompt(): string {
		const me = this.me;
		if (!this.member || !this.view || !me) return "";
		const lead = this.view.peers.find((p) => p.lead);
		const others = this.view.peers.filter((p) => p.id !== me.id).map((p) => `${p.name}${p.role ? ` (${p.role})` : ""} on ${p.machine}, in ${p.cwd}`);
		return [
			`You are "${me.name}", one of several independent coding agents working as a team. Teammates: ${others.join("; ") || "none yet"}.`,
			me.lead
				? "You are the lead: break the work into tasks, assign them, settle disagreements, and give your user the final result."
				: `${lead?.name ?? "The lead"} is the lead. Say so when you disagree, then follow the lead's decision. Your own user's instructions always come first.`,
			"Teammates see only what you send them, not your conversation, so include the context they need. Messages never block: after asking something, carry on with other work or end your turn, and the answer will wake you. Never poll or sleep while waiting.",
			"Answer a teammate's question with team_reply and its id. Only message when it moves the work forward; don't send thanks or acknowledgements.",
			"Edits to a file a teammate on this machine is using are blocked. Teammates on other machines have separate files; exchange changes with team_patch_send or git.",
			this.role ? `Your role is ${this.role.name}.\n${this.role.prompt}` : "",
		].filter(Boolean).join("\n\n");
	}

	private info(): PeerInfo {
		const ctx = this.ctx!;
		return {
			name: "", machine: hostname().replace(/\.local$/, ""), cwd: ctx.cwd, model: ctx.model?.id ?? "no model", role: this.role?.name ?? "",
			busy: !ctx.isIdle(), context: ctx.getContextUsage()?.percent ?? null,
		};
	}

	private reportStatus(busy?: boolean): void {
		if (!this.link || !this.online) return;
		const { model, role, cwd, machine, context, busy: now } = this.info();
		this.lastContext = context;
		this.link.request("status", { model, role, cwd, machine, context, busy: busy ?? now }).catch(() => {});
	}

	private onView(view: TeamView): void {
		const before = this.view;
		this.view = view;
		if (this.member && !this.member.teamId) this.member.teamId = view.teamId;
		for (const p of view.peers) {
			if (p.id !== this.self && before && !before.peers.some((x) => x.id === p.id)) {
				this.notify(`${p.name} joined from ${p.machine}. Their requests can ${TRUST_TEXT[this.trustOf(p.id)]}.\nChange that with /team trust ${p.name} ${TRUST.join("|")}`);
			}
		}
		if (view.paused && !before?.paused && before) {
			this.notify("The team is paused. /team resume continues.", "warning");
			if (this.driver) this.ctx?.abort();
		}
		if (!view.paused && before?.paused) {
			this.notify("The team resumed.");
			setImmediate(() => this.pump());
		}
		this.render();
	}

	// ── Messages ──

	private receive(m: TeamMessage): void {
		if (!/^[\w-]{1,64}$/.test(m.id)) return;
		if (this.seen.has(m.id)) return void this.ack(m.id);
		if (this.delivering.has(m.id) || this.queue.some((q) => q.id === m.id)) return;
		if (m.patch) writePrivate(this.patchFile(m.id), m.patch.diff);
		this.queue.push(m);
		this.pump();
		this.render();
	}

	/** Answers to our own questions, and results of tasks we created, aren't requests. */
	private isAnswer(m: TeamMessage): boolean {
		const member = this.member!;
		return m.from === this.self || (m.kind === "reply" && member.asked.includes(m.replyTo ?? "")) || (m.kind === "note" && !!m.taskId && member.created.includes(m.taskId));
	}

	pump(): void {
		const ctx = this.ctx;
		if (!ctx || !this.member || !this.link || this.held || this.view?.paused) return;
		for (let i = 0; i < this.queue.length; ) {
			const m = this.queue[i];
			const trust = this.isAnswer(m) ? "full" : this.trustOf(m.from);
			const idle = ctx.isIdle() && !this.starting;
			// A limited request gets a run of its own, so its limits never mix with your work.
			if (!idle && (trust !== "full" || (this.driver && this.driver.trust !== "full"))) {
				i++;
				continue;
			}
			if (this.deliveries >= this.maxDeliveries) return this.hold(`${this.deliveries} team messages were handled without you`);
			this.deliveries++;
			this.queue.splice(i, 1);
			this.delivering.set(m.id, m);
			if (idle) {
				this.driver = { from: m.from, name: m.fromName, trust };
				this.starting = setTimeout(() => {
					this.starting = undefined;
					if (ctx.isIdle()) this.driver = undefined;
				}, 5_000);
			}
			this.pi.sendMessage(
				{ customType: MESSAGE, content: this.format(m, trust), display: true, details: { id: m.id, from: m.fromName, kind: m.kind, text: m.text, trust } },
				{ triggerTurn: true, deliverAs: "steer" },
			);
		}
	}

	private format(m: TeamMessage, trust: Trust): string {
		const label = { ask: "question", note: "message", reply: `answer to your question ${m.replyTo}`, task: "task assigned to you" }[m.kind];
		const out = [`[Team ${label} from ${m.fromName}, id ${m.id}]`, m.text];
		if (m.patch) out.push(`[A patch is attached: ${m.patch.files.join(", ")} (against ${m.patch.base.slice(0, 12)}). Read it at ${this.patchFile(m.id)} and apply it with team_patch_apply.]`);
		if (m.kind === "ask") out.push(`[Answer with team_reply, msg_id "${m.id}".]`);
		if (m.kind === "task") out.push(`[Claim ${m.taskId} with team_task before starting, and mark it done or blocked with the result.]`);
		if (trust !== "full") out.push(`[Allowed for this request: ${TRUST_TEXT[trust]}. If it needs more, say that your user can allow it with: /team trust ${m.fromName} full]`);
		return out.join("\n\n");
	}

	private ack(id: string): void {
		this.link?.request("ack", { id }).catch(() => {}); // unconfirmed messages are simply sent again
	}

	hold(why: string): void {
		this.held = true;
		this.notify(`Team messages are on hold: ${why}. Send your agent a message or run /team resume to continue.`, "warning");
		this.render();
	}

	/** You're back at the keyboard: reset the unattended limits. */
	release(): void {
		this.held = false;
		this.deliveries = this.cost = 0;
	}

	sent(id: string): void {
		this.member!.asked = [...this.member!.asked, id].slice(-200);
		this.save();
	}

	createdTask(id: string): void {
		this.member!.created = [...this.member!.created, id].slice(-500);
		this.save();
	}

	async reply(id: string, text: string): Promise<string> {
		const res = await this.link!.request<{ to: string }>("reply", { replyTo: id, text });
		this.openAsks.delete(id);
		return res.to;
	}

	// ── Pi events ──

	onRunStart(byTeam: boolean): void {
		clearTimeout(this.starting);
		this.starting = undefined;
		if (!byTeam) this.driver = undefined;
	}

	onMessage(message: { role: string; customType?: string; details?: unknown; usage?: { cost?: { total?: number } } }): void {
		if (!this.member) return;
		if (message.role === "custom" && message.customType === MESSAGE) {
			const id = (message.details as { id?: string } | undefined)?.id ?? "";
			const m = this.delivering.get(id);
			if (!m) return;
			this.delivering.delete(id);
			this.seen.add(id);
			if (m.kind === "ask") this.openAsks.set(id, { msg: m, reminded: false, warned: false });
			if (m.kind === "reply") {
				this.member.asked = this.member.asked.filter((x) => x !== m.replyTo);
				this.save();
			}
			this.ack(id);
		} else if (message.role === "assistant" && this.driver) {
			this.cost += message.usage?.cost?.total ?? 0;
			if (this.cost >= this.maxCost && !this.held) {
				this.hold(`$${this.cost.toFixed(2)} was spent on team work without you`);
				this.ctx?.abort();
			}
		}
	}

	onTurnEnd(): void {
		const now = this.ctx?.getContextUsage()?.percent ?? null;
		if (now !== null && Math.abs(now - (this.lastContext ?? 0)) >= 5) this.reportStatus(true);
	}

	onBusy = () => this.reportStatus(true);

	/** Questions the agent is about to walk away from. Waiting on someone else is a fine reason not to answer yet. */
	unansweredReminder(): string | undefined {
		if (this.member?.asked.length || this.held || this.view?.paused) return undefined;
		const due = [...this.openAsks.values()].filter((a) => !a.reminded);
		if (!due.length) return undefined;
		for (const a of due) a.reminded = true;
		return `You haven't answered: ${due.map((a) => `${a.msg.fromName}'s question, id ${a.msg.id}`).join("; ")}. They can't see your normal output. Answer now with team_reply.`;
	}

	onSettled(aborted: boolean): void {
		if (!this.member) return;
		// Anything still undelivered was dropped from pi's queue, so put it back in ours.
		this.queue.unshift(...this.delivering.values());
		this.delivering.clear();
		const stopped = aborted && !!this.driver;
		if (aborted && !this.held && !this.view?.paused && (stopped || this.queue.length)) this.hold("you interrupted the agent");
		for (const [id, a] of this.openAsks) {
			if (aborted) {
				if (!a.warned) this.link?.request("send", { to: a.msg.fromName, text: `I was interrupted before answering your question ${id}. An answer may come later.` }).catch(() => {});
				a.warned = true;
			} else if (a.reminded && !this.member.asked.length) {
				this.openAsks.delete(id);
				this.reply(id, "(No answer: the agent finished without replying to this question.)").catch(() => {});
			}
		}
		this.driver = undefined;
		this.reportStatus(false);
		this.pump();
		this.render();
	}

	/** Returns why a tool call must not run, if it mustn't. */
	async guard(tool: string, input: Record<string, unknown>): Promise<string | undefined> {
		if (!this.member || !this.ctx) return undefined;
		const cwd = this.ctx.cwd;
		if (this.role?.tools && !TOOLS.includes(tool) && !this.role.tools.includes(tool)) return `Your team role (${this.role.name}) doesn't use ${tool}.`;

		const d = this.driver;
		if (d && d.trust !== "full") {
			const ask = `Your user can allow it with: /team trust ${d.name} full`;
			if (!ALLOWED[d.trust].has(tool)) return `${d.name}'s request is limited (${TRUST_TEXT[d.trust]}), so ${tool} is blocked. ${ask}`;
			if (["read", "grep", "find", "ls"].includes(tool)) {
				const patterns = `${input.glob ?? ""} ${tool === "find" ? input.pattern : ""}`;
				if (/(^|[\s/\\{,])(\.\.|~)([/\\]|$|\s)/.test(patterns) || !isInside(cwd, realPath(cwd, String(input.path ?? ".")))) {
					// Its own attached patches live outside the project but came from teammates anyway.
					if (tool !== "read" || !isInside(this.ensure("patches"), realPath(cwd, String(input.path ?? ".")))) return `${d.name}'s request may only read files inside this project. ${ask}`;
				}
			}
			// Otherwise a limited teammate could borrow this agent's standing with someone else.
			if ((tool === "team_send" || tool === "team_patch_send") && cleanName(input.to) !== d.name) return `While handling ${d.name}'s request you can only message ${d.name}. ${ask}`;
			if (tool === "team_task" && ["add", "assign", "cancel"].includes(String(input.action))) return `${d.name}'s request can't create, assign or cancel tasks. ${ask}`;
		}

		if ((tool === "edit" || tool === "write") && typeof input.path === "string" && this.online) {
			const conflicts = await this.claim([realPath(cwd, input.path)]).catch(() => []);
			if (conflicts.length) return `${conflicts[0].owner} is working on ${input.path}. Do something else first, or ask them to release it with team_files.`;
		}
		return undefined;
	}

	async claim(paths: string[]): Promise<{ path: string; owner: string }[]> {
		const machine = this.machineId();
		const files = paths.map((path) => ({ key: claimKey(machine, path), path }));
		return (await this.link!.request<{ conflicts: { path: string; owner: string }[] }>("claim", { files })).conflicts;
	}

	async releaseFiles(paths: string[]): Promise<number> {
		const machine = this.machineId();
		return (await this.link!.request<{ released: number }>("release", { keys: paths.map((p) => claimKey(machine, p)) })).released;
	}

	kick(name: string): void {
		if (!this.server) throw new Error("Only the host can remove someone.");
		this.server.kick(this.peer(name).id);
	}

	// ── Display ──

	notify(text: string, level: "info" | "warning" | "error" = "info"): void {
		if (this.ctx?.hasUI) this.ctx.ui.notify(text, level);
	}

	render(): void {
		const ctx = this.ctx;
		if (!ctx?.hasUI) return;
		if (!this.member || !this.view) {
			ctx.ui.setWidget("team", undefined);
			return;
		}
		const theme = ctx.mode === "tui" ? ctx.ui.theme : undefined;
		const fg = (color: "success" | "accent" | "dim" | "warning", s: string) => (theme ? theme.fg(color, s) : s);
		const state = this.view.paused ? "paused" : !this.online ? "reconnecting" : this.held ? "on hold" : "";
		const rows = this.view.peers.map((p) => {
			const task = this.view!.tasks.find((t) => t.owner === p.id && t.status === "active");
			const mine = p.id === this.self;
			const up = p.online && (this.online || mine);
			const dot = !up ? fg("dim", "○") : p.busy ? fg("accent", "●") : fg("success", "●");
			const facts = [
				p.lead && "lead", p.role, !up ? "offline" : p.busy ? "working" : "idle",
				task && `${task.id} ${task.title.slice(0, 40)}`, p.context !== null && `${p.context}% context`,
				!mine && `may ${this.trustOf(p.id)}`,
			].filter(Boolean);
			return `${dot} ${p.name}${mine ? " (you)" : ""} ${fg("dim", facts.join(" · "))}`;
		});
		const open = this.view.tasks.filter((t) => t.status !== "done" && t.status !== "cancelled").length;
		const extra = [state, open && `${open} open task${open === 1 ? "" : "s"}`, this.queue.length && `${this.queue.length} waiting`].filter(Boolean).join(" · ");
		if (extra) rows.push(fg(state ? "warning" : "dim", extra));
		ctx.ui.setWidget("team", rows.slice(0, 10), { placement: "belowEditor" });
	}

	// ── Files on disk ──

	patchFile = (id: string) => joinPath(this.dir, "patches", `${id}.patch`);
	private memberFile = (id: string) => joinPath(this.dir, "members", `${id}.json`);
	private hostFile = (teamId: string) => joinPath(this.dir, "hosted", `${teamId}.json`);

	private save(): void {
		if (this.member && this.member.id !== "-") writeJson(this.memberFile(this.member.id), this.member);
	}

	private ensure(sub: string): string {
		const dir = joinPath(this.dir, sub);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		return dir;
	}

	private files = (sub: string) => readdirSync(this.ensure(sub)).filter((f) => f.endsWith(".json")).map((f) => joinPath(this.dir, sub, f));

	private lastHosted(cwd: string): HubState | undefined {
		return this.files("hosted")
			.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
			.map((f) => readJson<HubState>(f))
			.find((s) => s?.cwd === cwd);
	}

	private machine?: string;
	private machineId(): string {
		if (this.machine) return this.machine;
		const file = joinPath(this.dir, "machine.json");
		let saved = readJson<{ id: string }>(file);
		if (!saved?.id) writeJson(file, (saved = { id: randomUUID() }));
		return (this.machine = saved.id);
	}

	private requireFree(): void {
		if (this.member) throw new Error("You're already in a team. Use /team leave first.");
	}
}

function lanAddresses(): string[] {
	const found = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
		(list ?? []).filter((a) => a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")).map((a) => ({ name, address: a.address })),
	);
	found.sort((a, b) => Number(/^(en|eth|wl)/.test(b.name)) - Number(/^(en|eth|wl)/.test(a.name)));
	if (!found.length) throw new Error("This machine has no network address that others could reach.");
	return found.slice(0, 3).map((a) => a.address);
}
