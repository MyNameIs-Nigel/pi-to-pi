/** Two real pi processes with the extension loaded, driven over RPC. Needs `pi` on PATH. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: "pipe" });
const roots: string[] = [];

/** Every test gets its own pi config, repository and clone, so they can run side by side. */
function sandbox() {
	const root = mkdtempSync(join(tmpdir(), "pi-to-pi-"));
	roots.push(root);
	const w = { root, agentDir: join(root, "agent"), repo: join(root, "repo"), clone: join(root, "clone") };
	mkdirSync(w.agentDir);
	mkdirSync(w.repo);
	git(w.repo, "init", "-q");
	writeFileSync(join(w.repo, "a.txt"), "one\n");
	git(w.repo, "add", ".");
	git(w.repo, "commit", "-qm", "init");
	git(root, "clone", "-q", w.repo, w.clone);
	writeFileSync(join(root, "outside.txt"), "private");
	return w;
}
type World = ReturnType<typeof sandbox>;

const here = (f: string) => new URL(f, import.meta.url).pathname;
const running: Agent[] = [];
after(async () => {
	await Promise.all(running.map((a) => a.stop()));
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

class Agent {
	events: any[] = [];
	stderr = "";
	trust = "full";
	private proc;
	private exited: Promise<void>;
	constructor(agentDir: string, cwd: string, args: string[] = [], env = {}) {
		this.proc = spawn("pi", ["--mode", "rpc", "--agent-dir", agentDir, "--offline", "-ne", "-ns", "-np", "-nc", "-e", here("../src/index.ts"), "-e", here("fake-model.ts"), "--provider", "fake", "--model", "scripted", ...args], { cwd, env: { ...process.env, ...env } });
		this.exited = new Promise((r) => this.proc.on("close", () => r()));
		this.proc.stderr.on("data", (d) => (this.stderr += d));
		let buf = "";
		this.proc.stdout.on("data", (d) => {
			buf += d;
			for (let nl; (nl = buf.indexOf("\n")) >= 0; buf = buf.slice(nl + 1)) {
				const e = JSON.parse(buf.slice(0, nl));
				this.events.push(e);
				if (e.type === "extension_ui_request" && e.method === "select") this.send({ type: "extension_ui_response", id: e.id, value: e.options.find((o: string) => o.startsWith(this.trust)) ?? e.options[0] });
			}
		});
		running.push(this);
	}
	send = (o: object) => this.proc.stdin.write(`${JSON.stringify(o)}\n`);
	say = (message: string) => this.send({ type: "prompt", message });
	run = (...steps: [string, object][]) => this.say(script(...steps));
	async until(ok: (e: any) => unknown, what: string, from = 0): Promise<any> {
		for (let i = 0; i < 500; i++) {
			const hit = this.events.slice(from).find(ok);
			if (hit) return hit;
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.fail(`timed out waiting for ${what}\n${this.stderr}\n${this.events.slice(-12).map((e) => JSON.stringify(e).slice(0, 400)).join("\n")}`);
	}
	notice = (re: RegExp, from = 0) => this.until((e) => e.method === "notify" && re.test(e.message), `notice ${re}`, from);
	tool = (name: string, from = 0, re = /./) => this.until((e) => e.type === "tool_execution_end" && e.toolName === name && re.test(JSON.stringify(e.result)), `result of ${name} ${re}`, from);
	settled = (from = 0) => this.until((e) => e.type === "agent_settled", "settled", from);
	stop() {
		this.proc.stdin.end();
		const t = setTimeout(() => this.proc.kill("SIGKILL"), 5000);
		return this.exited.then(() => clearTimeout(t));
	}
}
const script = (...steps: [string, object][]) => `DO:${Buffer.from(JSON.stringify(steps.map(([tool, args]) => ({ tool, args })))).toString("base64url")};`;

async function pair(w: World, trust: string, cwd = w.repo, env = {}) {
	const lead = new Agent(w.agentDir, w.repo, [], env);
	lead.say("/team host");
	const invite = (await lead.notice(/Invite/)).message;
	const mate = new Agent(w.agentDir, cwd, [], env);
	mate.trust = trust;
	mate.say(`${/\/team join \S+/.exec(invite)![0]} name=mate`);
	await mate.notice(/Requests from lead can/);
	await lead.notice(/mate joined/);
	return { lead, mate };
}

describe("two pi processes", { concurrency: 3 }, () => {
test("question, answer, and the answer wakes the asker", async () => {
	const w = sandbox();
	const { repo, clone } = w;
	const { lead, mate } = await pair(w, "read");
	lead.run(["team_send", { to: "mate", expects_reply: true, message: `What's in a.txt? ${script(["read", { path: "a.txt" }], ["team_reply", { msg_id: "$ID", message: "it says one" }])}` }]);
	assert.match(JSON.stringify(await mate.tool("read")), /one/);
	const got = await lead.until((e) => e.type === "message_end" && e.message.customType === "team-message", "answer");
	assert.match(got.message.content, /it says one/);
	await Promise.all([lead.stop(), mate.stop()]);
});

test("read trust blocks edits, shell, outside files and borrowed authority; full allows edits", async () => {
	const w = sandbox();
	const { repo, clone } = w;
	const { lead, mate } = await pair(w, "read");
	lead.run(["team_send", { to: "mate", message: script(["bash", { command: "touch pwned" }], ["write", { path: "pwned", content: "x" }], ["read", { path: "../outside.txt" }], ["find", { pattern: "../*" }], ["team_task", { action: "add", title: "sneaky" }]) }]);
	for (const [t, re] of [["bash", /blocked/], ["write", /blocked/], ["read", /inside this project/], ["find", /inside this project/], ["team_task", /can't create/]] as const) await mate.tool(t, 0, re);
	await mate.settled();
	assert.ok(!existsSync(join(repo, "pwned")));

	mate.say("/team trust lead full");
	await mate.notice(/can now edit/);
	const from = mate.events.length;
	await lead.settled();
	lead.run(["team_send", { to: "mate", message: script(["write", { path: "made.txt", content: "yes" }]) }]);
	await mate.tool("write", from);
	assert.equal(readFileSync(join(repo, "made.txt"), "utf8"), "yes");
	rmSync(join(repo, "made.txt"));
	await Promise.all([lead.stop(), mate.stop()]);
});

test("your own prompt after a limited request has full permissions again", async () => {
	const w = sandbox();
	const { repo, clone } = w;
	const { lead, mate } = await pair(w, "ask");
	lead.run(["team_send", { to: "mate", message: script(["read", { path: "a.txt" }]) }]);
	await mate.tool("read", 0, /blocked/);
	await mate.settled();
	const from = mate.events.length;
	mate.run(["bash", { command: "echo unrestricted" }]);
	await mate.tool("bash", from, /unrestricted/);
	await Promise.all([lead.stop(), mate.stop()]);
});

test("assigned task: claimed, done, result returns to the lead", async () => {
	const w = sandbox();
	const { repo, clone } = w;
	const { lead, mate } = await pair(w, "full");
	lead.run(["team_task", { action: "add", title: "build it", owner: "mate", detail: script(["team_task", { action: "claim", id: "T1" }], ["team_task", { action: "done", id: "T1", result: "built and checked" }]) }]);
	const got = await lead.until((e) => e.type === "message_end" && e.message.customType === "team-message", "task result");
	assert.match(got.message.content, /finished[\s\S]*built and checked/);
	assert.equal(got.message.details.trust, "full");
	await Promise.all([lead.stop(), mate.stop()]);
});

test("two agents on one checkout can't edit the same file", async () => {
	const w = sandbox();
	const { repo, clone } = w;
	const { lead, mate } = await pair(w, "read");
	lead.run(["edit", { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] }]);
	await lead.tool("edit");
	await lead.settled();
	mate.run(["edit", { path: "./a.txt", edits: [{ oldText: "two", newText: "three" }] }]);
	await mate.tool("edit", 0, /lead is working on/);
	assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "two\n");
	git(repo, "checkout", "a.txt");
	await Promise.all([lead.stop(), mate.stop()]);
});

test("patches move changes to another checkout and never sweep in stray files", async () => {
	const w = sandbox();
	const { repo, clone } = w;
	const { lead, mate } = await pair(w, "full", clone);
	writeFileSync(join(repo, "a.txt"), "patched\n");
	writeFileSync(join(repo, "new.txt"), "new\n");
	writeFileSync(join(repo, "secrets.env"), "KEY=1\n");
	lead.run(["team_patch_send", { to: "mate", paths: [".", "new.txt"], message: script(["team_patch_apply", { msg_id: "$ID" }]) }]);
	await lead.tool("team_patch_send", 0, /Not included[^"]*secrets\.env/);
	await mate.tool("team_patch_apply", 0, /Applied/);
	assert.equal(readFileSync(join(clone, "a.txt"), "utf8"), "patched\n");
	assert.equal(readFileSync(join(clone, "new.txt"), "utf8"), "new\n");
	assert.ok(!existsSync(join(clone, "secrets.env")));
	assert.match(git(repo, "status", "--porcelain"), /\?\? new\.txt/, "the sender's index is untouched");
	git(repo, "checkout", "a.txt");
	rmSync(join(repo, "new.txt"));
	rmSync(join(repo, "secrets.env"));
	await Promise.all([lead.stop(), mate.stop()]);
});

test("an unanswered question gets a reminder, then an honest non-answer", async () => {
	const w = sandbox();
	const { repo, clone } = w;
	const { lead, mate } = await pair(w, "ask");
	lead.run(["team_send", { to: "mate", message: "hello?", expects_reply: true }]);
	const got = await lead.until((e) => e.type === "message_end" && e.message.customType === "team-message", "fallback answer");
	assert.match(got.message.content, /No answer/);
	assert.ok(mate.events.some((e) => e.type === "entry_appended" && e.entry.customType === "team-reminder"));
	await Promise.all([lead.stop(), mate.stop()]);
});

test("endless back-and-forth stops at the limit, and pause holds messages", async () => {
	const w = sandbox();
	const { repo, clone } = w;
	const { lead, mate } = await pair(w, "ask", repo, { PI_TEAM_MAX_MESSAGES: "2" });
	for (let i = 0; i < 3; i++) {
		const from = lead.events.length;
		lead.run(["team_send", { to: "mate", message: `note ${i}` }]);
		await lead.settled(from);
	}
	await mate.notice(/on hold: 2 team messages/);
	const count = () => mate.events.filter((e) => e.type === "message_end" && e.message.customType === "team-message").length;
	assert.equal(count(), 2);
	lead.say("/team pause");
	await mate.notice(/paused/);
	const from = mate.events.length;
	lead.say("/team resume");
	await mate.notice(/resumed/, from);
	assert.equal(count(), 2, "your own hold outlasts someone else's resume");
	mate.say("/team resume");
	await mate.until((e) => e.type === "message_end" && /note 2/.test(e.message?.content), "held message", from);
	await Promise.all([lead.stop(), mate.stop()]);
});

test("Escape holds team messages until you're back", async () => {
	const w = sandbox();
	const { lead, mate } = await pair(w, "full");
	lead.run(["team_send", { to: "mate", expects_reply: true, message: script(["bash", { command: "sleep 20" }]) }]);
	await mate.until((e) => e.type === "tool_execution_start", "bash running");
	mate.send({ type: "abort" });
	await mate.notice(/on hold: you interrupted/);
	const warned = await lead.until((e) => e.type === "message_end" && e.message.customType === "team-message", "asker is told");
	assert.match(warned.message.content, /interrupted/);
	const from = mate.events.length;
	lead.run(["team_send", { to: "mate", message: "while held" }]);
	await mate.until((e) => /1 waiting/.test(String(e.widgetLines)), "held", from);
	mate.say("I'm back");
	await mate.until((e) => e.type === "message_end" && /while held/.test(e.message?.content), "delivered", from);
	await Promise.all([lead.stop(), mate.stop()]);
});

test("pairs over this machine's LAN address", { skip: !Object.values(networkInterfaces()).flat().some((a) => a?.family === "IPv4" && !a.internal) }, async () => {
	const w = sandbox();
	const lead = new Agent(w.agentDir, w.repo);
	lead.say("/team host lan");
	const join = /\/team join \S+/.exec((await lead.notice(/Invite/)).message)![0];
	assert.ok(!join.includes("127.0.0.1"));
	const other = `${w.root}/other-agent`;
	mkdirSync(other);
	const mate = new Agent(other, w.clone);
	mate.say(join);
	await mate.notice(/Requests from lead can/);
	lead.say("/team kick mate");
	await mate.notice(/removed you/);
	await Promise.all([lead.stop(), mate.stop()]);
});

test("both sides survive a restart of the host and /new", async () => {
	const w = sandbox();
	const { repo, clone } = w;
	const { lead, mate } = await pair(w, "read");
	const first = lead.events.length;
	lead.run(["team_send", { to: "mate", message: "hi" }]);
	await lead.settled(first);
	await mate.settled();
	lead.send({ type: "get_state" });
	const session = (await lead.until((e) => e.command === "get_state", "state")).data.sessionFile;
	await lead.stop();
	await mate.notice(/Lost the team host/);
	const again = new Agent(w.agentDir, repo, ["--session", session]);
	await again.notice(/Rejoined/);
	await mate.notice(/restored/);
	const from = mate.events.length;
	mate.send({ type: "new_session" });
	await mate.notice(/Rejoined/, from);
	again.run(["team_send", { to: "mate", message: "after restart" }]);
	await mate.until((e) => e.type === "message_end" && /after restart/.test(e.message?.content), "message after restart", from);
	await Promise.all([again.stop(), mate.stop()]);
});
});
