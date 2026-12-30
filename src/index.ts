/** pi-to-pi: pair pi agents on one machine or across a LAN and have them work as a team. */
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync } from "node:fs";
import { applyPatch, createPatch, patchFiles, realPath } from "./files.ts";
import type { Task } from "./protocol.ts";
import { MESSAGE, Team, TRUST, TRUST_TEXT, type Trust } from "./team.ts";

const HELP = `/team host            start a team on this machine
/team host lan        start a team other machines can join
/team host last       reopen the team you last hosted from this folder
/team join [invite]   join a team (no invite needed on the same machine)
/team                 show the team and its tasks
/team invite          create another one-time invite
/team trust <name> ask|read|full   what their requests may do here
/team role [name]     show or set your agent's role
/team lead <name>     change the lead (host only)
/team pause | resume  stop or continue everyone
/team kick <name>     remove someone (host only)
/team leave
Add name=<name> to host or join to pick your agent's name.`;

export default function (pi: ExtensionAPI) {
	const team = new Team(pi);
	const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: undefined });
	const link = () => {
		if (!team.link) throw new Error("Not in a team. Your user can start one with /team host or join with /team join.");
		return team.link;
	};

	// ── Tools (inactive until you're in a team) ──

	pi.registerTool({
		name: "team_status",
		label: "Team Status",
		description: "Show your teammates, the task board, and which files are in use.",
		promptSnippet: "Show teammates, tasks and files in use",
		defaultActive: false,
		parameters: Type.Object({}),
		async execute() {
			const leases = await link().request<{ path: string; owner: string }[]>("leases").catch(() => []);
			return text([describe(team), leases.length ? `Files in use:\n${leases.map((l) => `- ${l.path} (${l.owner})`).join("\n")}` : ""].filter(Boolean).join("\n\n"));
		},
	});

	pi.registerTool({
		name: "team_send",
		label: "Team Send",
		description: 'Send a teammate a message. Returns immediately. Set expects_reply when you need an answer; it will arrive later as a new message. Use "lead" to address the lead.',
		promptSnippet: "Message a teammate without waiting",
		defaultActive: false,
		parameters: Type.Object({
			to: Type.String({ description: "Teammate's name" }),
			message: Type.String({ description: "Everything they need to know; they can't see your conversation" }),
			expects_reply: Type.Optional(Type.Boolean()),
		}),
		async execute(_id, p) {
			const res = await link().request<{ id: string; to: string; online: boolean }>("send", { to: p.to, text: p.message, kind: p.expects_reply ? "ask" : "note" });
			if (p.expects_reply) team.sent(res.id);
			const when = res.online === false ? ` ${res.to} is offline and will get it when they reconnect.` : "";
			return text(`Sent to ${res.to}.${when}${p.expects_reply ? ` The answer to ${res.id} will arrive as a message; don't wait for it.` : ""}`);
		},
	});

	pi.registerTool({
		name: "team_reply",
		label: "Team Reply",
		description: "Answer a teammate's question. Each question can be answered once.",
		promptSnippet: "Answer a teammate's question",
		defaultActive: false,
		parameters: Type.Object({ msg_id: Type.String({ description: "The question's id" }), message: Type.String() }),
		async execute(_id, p) {
			link();
			return text(`Answered ${await team.reply(p.msg_id, p.message)}.`);
		},
	});

	pi.registerTool({
		name: "team_task",
		label: "Team Task",
		description:
			"Work with the shared task board. add: title, detail, and optionally owner (lead only for others) and deps. claim: take a task and start it. assign: give it to owner (lead only). done or block: finish or get stuck, with result. release: give it back. cancel. list.",
		promptSnippet: "Add, claim, assign and finish shared tasks",
		defaultActive: false,
		parameters: Type.Object({
			action: StringEnum(["list", "add", "claim", "assign", "done", "block", "release", "cancel"] as const),
			id: Type.Optional(Type.String({ description: "Task id, such as T3. Needed for everything except list and add" })),
			title: Type.Optional(Type.String()),
			detail: Type.Optional(Type.String({ description: "Context and acceptance criteria" })),
			owner: Type.Optional(Type.String({ description: "Teammate's name" })),
			deps: Type.Optional(Type.Array(Type.String(), { description: "Task ids that must finish first" })),
			result: Type.Optional(Type.String({ description: "For done: what changed and how it was checked. For block: what's needed" })),
		}),
		async execute(_id, p) {
			link();
			if (p.action === "list") return text(tasks(team, true));
			const task = await link().request<Task>("task", { ...p });
			if (p.action === "add") team.createdTask(task.id);
			return text(line(team, task) + (p.action === "claim" && task.detail ? `\n\n${task.detail}` : ""));
		},
	});

	pi.registerTool({
		name: "team_files",
		label: "Team Files",
		description:
			"Reserve files so teammates on this machine can't edit them, or release them. edit and write reserve files for you automatically, and finishing a task releases yours. Reservations expire after 15 minutes without an edit. Shell commands aren't covered, so claim files before changing them with bash.",
		promptSnippet: "Reserve or release files",
		defaultActive: false,
		parameters: Type.Object({
			action: StringEnum(["claim", "release"] as const),
			paths: Type.Optional(Type.Array(Type.String(), { description: "Files. Leave out with release to release all of yours" })),
		}),
		async execute(_id, p, _signal, _update, ctx) {
			link();
			const paths = (p.paths ?? []).map((x) => realPath(ctx.cwd, x));
			if (p.action === "release") return text(`Released ${await team.releaseFiles(paths)} file(s).`);
			if (!paths.length) throw new Error("Name the files to claim.");
			refuse(await team.claim(paths));
			return text(`Reserved ${paths.length} file(s).`);
		},
	});

	pi.registerTool({
		name: "team_patch_send",
		label: "Team Patch Send",
		description: "Send a teammate your uncommitted git changes (compared with HEAD) for the given paths. New files are only included when named exactly.",
		promptSnippet: "Send uncommitted changes to a teammate",
		defaultActive: false,
		parameters: Type.Object({
			to: Type.String({ description: "Teammate's name" }),
			paths: Type.Array(Type.String(), { minItems: 1 }),
			message: Type.String({ description: "What the change does" }),
		}),
		async execute(_id, p, _signal, _update, ctx) {
			const { patch, skipped } = await createPatch(ctx.cwd, p.paths);
			const res = await link().request<{ to: string }>("send", { to: p.to, text: p.message, kind: "note", patch });
			return text(`Sent ${patch.files.length} file(s) to ${res.to}: ${patch.files.join(", ")}.${skipped.length ? `\nNot included (new files must be named exactly): ${skipped.slice(0, 20).join(", ")}` : ""}`);
		},
	});

	pi.registerTool({
		name: "team_patch_apply",
		label: "Team Patch Apply",
		description: "Apply a patch a teammate sent you to this git repository. Either all of it applies or nothing changes.",
		promptSnippet: "Apply a teammate's patch",
		defaultActive: false,
		parameters: Type.Object({ msg_id: Type.String({ description: "Id of the message the patch came with" }) }),
		async execute(_id, p, _signal, _update, ctx) {
			link();
			if (team.role?.tools && !team.role.tools.includes("edit")) throw new Error(`Your team role (${team.role.name}) doesn't change files.`);
			const file = team.patchFile(p.msg_id);
			if (!/^[\w-]+$/.test(p.msg_id) || !existsSync(file)) throw new Error("No patch came with that message.");
			const files = await patchFiles(ctx.cwd, file);
			refuse(await team.claim(files.map((f) => realPath(ctx.cwd, f))));
			try {
				await applyPatch(ctx.cwd, file);
			} catch (e) {
				throw new Error(`The patch doesn't apply here, and nothing was changed. You can read it at ${file}.\n${(e as Error).message}`);
			}
			return text(`Applied to:\n${files.map((f) => `- ${f}`).join("\n")}`);
		},
	});

	// ── Pi events ──

	pi.on("session_start", async (event, ctx) => {
		team.ctx = ctx;
		await team.restore(event.reason);
		team.render();
	});
	pi.on("session_shutdown", () => {
		team.stop();
		team.ctx = undefined;
	});
	pi.on("input", (event) => {
		if (event.source !== "extension" && team.member) team.release();
	});
	pi.on("before_agent_start", (event) => {
		team.onRunStart(event.messageType === "custom" && event.message.customType === MESSAGE);
		const prompt = team.prompt();
		if (prompt) (event.systemPromptOptions.sections ??= {}).team = prompt;
	});
	pi.on("agent_start", () => team.onBusy());
	pi.on("message_end", (event) => {
		team.onMessage(event.message as Parameters<Team["onMessage"]>[0]);
	});
	pi.on("turn_end", () => team.onTurnEnd());
	pi.on("agent_before_settle", (event) => {
		const content = team.unansweredReminder();
		if (!content) return;
		return { entries: [...event.entries, { type: "custom_message" as const, customType: "team-reminder", content, display: false }], continue: true };
	});
	pi.on("agent_settled", (event) => team.onSettled(event.aborted));
	pi.on("tool_call", async (event) => {
		const reason = await team.guard(event.toolName, event.input as Record<string, unknown>);
		if (reason) return { block: true, reason };
	});

	// ── /team ──

	pi.registerCommand("team", {
		description: "Work with other pi agents (/team help)",
		getArgumentCompletions: (prefix) => {
			const items = ["host", "host lan", "host last", "join", "invite", "trust", "role", "lead", "pause", "resume", "kick", "leave", "help"].filter((c) => c.startsWith(prefix));
			// A finished command must run on the first Enter, not pick itself from the menu.
			return items.length && !items.includes(prefix) ? items.map((c) => ({ value: c, label: c })) : null;
		},
		handler: async (args, ctx) => {
			team.ctx = ctx;
			const words = args.trim().split(/\s+/).filter(Boolean);
			const name = words.find((w) => w.startsWith("name="))?.slice(5);
			const [cmd = "", a = "", b = ""] = words.filter((w) => !w.startsWith("name="));
			try {
				await command(cmd, a, b, name, ctx);
			} catch (e) {
				ctx.ui.notify((e as Error).message, "error");
			}
			team.render();
		},
	});

	async function command(cmd: string, a: string, b: string, name: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
		const say = (s: string) => ctx.ui.notify(s, "info");
		const inviteText = (code: string) => `Invite (works once, for 10 minutes):\n\n/team join ${code}\n\nOn this machine, /team join is enough.`;
		if (cmd === "help" || (!cmd && !team.member)) return say(HELP);
		if (cmd === "host") return say(inviteText(await team.host({ lan: a === "lan", last: a === "last", name })));
		if (cmd === "join") {
			let code = a;
			if (!code) {
				const found = team.localInvites();
				if (!found.length) throw new Error("No team on this machine is waiting for someone. Run /team invite on the host, or paste an invite.");
				const pick = found.length === 1 ? found[0].cwd : await ctx.ui.select("Which team?", found.map((f) => f.cwd));
				code = found.find((f) => f.cwd === pick)?.invite ?? "";
				if (!code) return;
			}
			await team.joinTeam(code, name);
			const lead = team.view!.peers.find((p) => p.lead)!;
			const choices = TRUST.map((t) => `${t}: ${TRUST_TEXT[t]}`);
			const picked = await ctx.ui.select(`Joined as ${team.me?.name}. What may requests from ${lead.name} (the lead) do here?`, [choices[1], choices[2], choices[0]]);
			if (picked && team.member) team.setTrust(lead.name, picked.split(":")[0] as Trust);
			return say(`Requests from ${lead.name} can ${TRUST_TEXT[team.trustOf(lead.id)]}. Change it any time with /team trust.`);
		}

		if (!team.member) throw new Error("You're not in a team. Start one with /team host or join with /team join.");
		if (!team.view && cmd !== "leave" && cmd !== "role") throw new Error("The team host isn't reachable yet. Your agent keeps trying; /team leave gives up.");
		switch (cmd) {
			case "": return say(describe(team));
			case "invite": return say(inviteText(team.invite()));
			case "trust": {
				if (!TRUST.includes(b as Trust)) throw new Error("Usage: /team trust <name> ask|read|full");
				team.setTrust(a, b as Trust);
				return say(`Requests from ${a} can now ${TRUST_TEXT[b as Trust]}.`);
			}
			case "role": {
				const roles = team.roles();
				if (!a) return say([...roles.values()].map((r) => `${r.name === team.role?.name ? "* " : "  "}${r.name}: ${r.description}`).join("\n") + "\n\n/team role <name> to choose, /team role none to clear");
				if (a !== "none" && !roles.has(a)) throw new Error(`No role called "${a}". Available: ${[...roles.keys()].join(", ")}`);
				team.setRole(a === "none" ? "" : a);
				return say(a === "none" ? "Role cleared." : `Your agent is now the ${a}.`);
			}
			case "lead":
				if (!team.hub) throw new Error("Only the host can change the lead.");
				team.hub.setLead(a);
				return say(`${a} is now the lead.`);
			case "pause": return void (await link().request("pause", { paused: true }));
			case "resume": {
				team.release();
				if (team.view?.paused) await link().request("pause", { paused: false });
				team.pump();
				return;
			}
			case "kick":
				team.kick(a);
				return say(`Removed ${a}.`);
			case "leave": {
				const hosting = !!team.hub;
				await team.leave();
				return say(hosting ? "Closed the team. /team host last reopens it." : "Left the team.");
			}
			default: throw new Error(`Unknown command. ${HELP}`);
		}
	}
}

function refuse(conflicts: { path: string; owner: string }[]): void {
	if (conflicts.length) throw new Error(`In use by teammates:\n${conflicts.map((c) => `- ${c.path} (${c.owner})`).join("\n")}`);
}

function line(team: Team, t: Task): string {
	const waiting = t.deps.filter((d) => team.view?.tasks.some((x) => x.id === d && x.status !== "done" && x.status !== "cancelled"));
	return `${t.id} [${t.status}] ${t.title}${t.owner ? ` (${team.nameOf(t.owner)})` : ""}${waiting.length && t.status === "open" ? `, waiting on ${waiting.join(", ")}` : ""}`;
}

function tasks(team: Team, full: boolean): string {
	const all = team.view?.tasks ?? [];
	const shown = full ? all.slice(-60) : all.filter((t) => t.status !== "done" && t.status !== "cancelled");
	return shown.length ? shown.map((t) => line(team, t) + (full && t.result ? `\n  Result: ${t.result.slice(0, 500)}` : "")).join("\n") : "No open tasks.";
}

function describe(team: Team): string {
	if (!team.view) return "The team host isn't reachable yet. Reconnecting automatically.";
	const peers = team.view.peers.map((p) => {
		const facts = [p.lead && "lead", p.role, p.online ? (p.busy ? "working" : "idle") : "offline", p.model, `${p.machine}:${p.cwd}`, p.id !== team.self && `their requests can ${TRUST_TEXT[team.trustOf(p.id)]}`];
		return `- ${p.name}${p.id === team.self ? " (you)" : ""}: ${facts.filter(Boolean).join(", ")}`;
	});
	return `Team${team.view.paused ? " (paused)" : ""}\n${peers.join("\n")}\n\nTasks\n${tasks(team, false)}`;
}
