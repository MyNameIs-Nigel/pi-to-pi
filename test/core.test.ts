import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, connect as tcp } from "node:net";
import { test } from "node:test";
import { Hub, LEASE_MS } from "../src/hub.ts";
import { join, localLink, serve, type LinkEvents } from "../src/net.ts";
import { clean, formatInvite, parseInvite, type PeerInfo, type TeamMessage, type TeamView } from "../src/protocol.ts";

const info = (name: string): PeerInfo => ({ name, machine: "m", cwd: "/x", model: "x", role: "", busy: false, context: null });
const hubWith = (...names: string[]) => {
	let now = 1000;
	const hub = new Hub(Hub.create(info("lead"), { port: 0, lan: false, cwd: "/x" }), () => {}, () => now);
	const ids: Record<string, string> = { lead: hub.state.hostId };
	for (const n of names) ids[n] = hub.admit(`i:${hub.createInvite().id}`, info(n))!.id;
	let r = 0;
	const req = (who: string, op: string, args = {}, id = `r${r++}`) => hub.request(ids[who], id, op, args) as any;
	const inbox = (who: string) => hub.state.pending.filter((m) => m.to === ids[who]);
	return { hub, ids, req, inbox, tick: (ms: number) => (now += ms) };
};
const recorder = () => {
	const seen = { msgs: [] as TeamMessage[], view: undefined as TeamView | undefined, online: [] as boolean[], closed: "" };
	const events: LinkEvents = { message: (m) => seen.msgs.push(m), view: (v) => (seen.view = v), online: (o) => seen.online.push(o), closed: (r) => (seen.closed = r) };
	return { seen, events };
};
const until = async (ok: () => unknown, what: string) => {
	for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 20)); }
	assert.fail(`timed out: ${what}`);
};

test("invites round-trip and reject junk", () => {
	const i = { hosts: ["10.0.0.2", "192.168.1.4"], port: 4000, id: "abC-_1", secret: "a".repeat(22) };
	assert.deepEqual(parseInvite(formatInvite(i)), i);
	for (const bad of ["", "x", "h:0/abC-_1." + "a".repeat(22), "h:1/abC-_1.short"]) assert.throws(() => parseInvite(bad));
});

test("peer text can't carry terminal escapes", () => {
	assert.equal(clean("a\x1b[31mb\x07\x1b]0;t\u202e", 99), "ab ]0;t");
	assert.equal(clean("a\n\tb\x00", 99, true), "a\n\tb");
});

test("invites work once and expire", () => {
	const { hub, tick } = hubWith();
	const a = hub.createInvite();
	assert.ok(hub.admit(`i:${a.id}`, info("b")));
	assert.equal(hub.admit(`i:${a.id}`, info("c")), undefined);
	const b = hub.createInvite();
	tick(11 * 60_000);
	assert.equal(hub.secretFor(`i:${b.id}`), undefined);
	assert.equal(hub.secretFor(`p:${hub.state.hostId}`), undefined, "nobody can log in as the host");
});

test("replies go to the exact question, once, by the person asked", () => {
	const { req, inbox, ids } = hubWith("b", "c");
	const q1 = req("lead", "send", { to: "b", kind: "ask", text: "one" }).id;
	const q2 = req("c", "send", { to: "b", kind: "ask", text: "two" }).id;
	assert.throws(() => req("c", "reply", { replyTo: q1, text: "hijack" }));
	req("b", "reply", { replyTo: q1, text: "answer one" });
	assert.equal(inbox("lead")[0].replyTo, q1);
	assert.equal(inbox("c").length, 0);
	req("b", "reply", { replyTo: q2, text: "answer two" });
	assert.equal(inbox("c")[0].from, ids.b);
	assert.throws(() => req("b", "reply", { replyTo: q1, text: "again" }));
});

test("a resent request runs once", () => {
	const { req, inbox, hub } = hubWith("b");
	req("lead", "send", { to: "b", text: "hi" }, "same");
	req("lead", "send", { to: "b", text: "hi" }, "same");
	req("lead", "task", { action: "add", title: "t" }, "same-task");
	req("lead", "task", { action: "add", title: "t" }, "same-task");
	assert.equal(inbox("b").length, 1);
	assert.equal(hub.state.tasks.length, 1);
});

test("task rules: atomic claims, lead powers, dependencies", () => {
	const { req, inbox } = hubWith("b", "c");
	req("lead", "task", { action: "add", title: "first" });
	req("b", "task", { action: "claim", id: "T1" });
	assert.throws(() => req("c", "task", { action: "claim", id: "T1" }), /belongs to b/);
	assert.throws(() => req("b", "task", { action: "add", title: "x", owner: "c" }), /Only the lead/);
	assert.throws(() => req("c", "task", { action: "done", id: "T1", result: "x" }));
	req("lead", "task", { action: "add", title: "second", owner: "c", deps: ["T1"] });
	assert.equal(inbox("c").length, 0, "not announced before its dependency is done");
	assert.throws(() => req("c", "task", { action: "claim", id: "T2" }), /waiting on T1/);
	req("b", "task", { action: "done", id: "t1", result: "built" });
	assert.equal(inbox("c")[0].taskId, "T2");
	assert.match(inbox("lead")[0].text, /built/);
	assert.throws(() => req("b", "task", { action: "claim", id: "T1" }), /already done/);
});

test("file claims conflict, are all-or-nothing, and expire", () => {
	const { req, tick } = hubWith("b");
	const f = (k: string) => ({ key: k, path: k });
	assert.deepEqual(req("lead", "claim", { files: [f("a")] }).conflicts, []);
	assert.deepEqual(req("b", "claim", { files: [f("z"), f("a")] }).conflicts, [{ path: "a", owner: "lead" }]);
	assert.deepEqual(req("lead", "claim", { files: [f("z")] }).conflicts, [], "b kept nothing from the failed claim");
	tick(LEASE_MS + 1);
	assert.deepEqual(req("b", "claim", { files: [f("a")] }).conflicts, []);
});

test("removing a peer frees their work", () => {
	const { hub, req, ids } = hubWith("b");
	req("lead", "task", { action: "add", title: "t", owner: "b" });
	req("b", "task", { action: "claim", id: "T1" });
	hub.removePeer(ids.b);
	assert.equal(hub.state.tasks[0].status, "open");
	assert.equal(hub.state.tasks[0].owner, undefined);
	assert.throws(() => req("b", "send", { to: "lead", text: "still here" }), /no longer/);
});

test("over the network: pair, talk, survive a host restart, get kicked", async (t) => {
	let saved = "";
	const hub = new Hub(Hub.create(info("lead"), { port: 0, lan: false, cwd: "/x" }), (s) => (saved = JSON.stringify(s)));
	let server = await serve(hub, "127.0.0.1", 0);
	const port = server.port;
	const lead = recorder();
	const leadLink = localLink(hub, lead.events);
	const inv = hub.createInvite();
	const creds = () => ({ hosts: ["127.0.0.1"], port, identity: `i:${inv.id}`, secret: inv.secret });

	await assert.rejects(join({ ...creds(), secret: "A".repeat(22) }, () => info("evil"), recorder().events), /didn't accept/);

	const b = recorder();
	const link = await join(creds(), () => info("b"), b.events, { requestTimeoutMs: 8000 });
	t.after(() => { link.close(); server.close(); });
	await assert.rejects(join(creds(), () => info("late"), recorder().events), /didn't accept/);

	await leadLink.request("send", { to: "b", kind: "ask", text: "ping?" });
	await until(() => b.seen.msgs.length === 1, "ask arrives");
	await link.request("reply", { replyTo: b.seen.msgs[0].id, text: "pong" });
	await until(() => lead.seen.msgs.length === 1, "reply arrives");
	assert.equal(lead.seen.msgs[0].text, "pong");

	// Host dies with a message still unread, then returns from disk.
	server.close();
	leadLink.close();
	await until(() => b.seen.online.at(-1) === false, "client notices");
	const pending = link.request("send", { to: "lead", text: "sent while down" });
	const hub2 = new Hub(JSON.parse(saved));
	server = await serve(hub2, "127.0.0.1", port);
	await pending;
	assert.equal(b.seen.online.at(-1), true);
	assert.ok(hub2.state.pending.some((m) => m.text === "sent while down"));
	await until(() => b.seen.msgs.filter((m) => m.text === "ping?").length === 2, "unconfirmed message is redelivered");

	server.kick(link.self);
	await until(() => b.seen.closed, "kicked");
	assert.match(b.seen.closed, /removed/);
});

test("traffic is encrypted on the wire", async (t) => {
	const hub = new Hub(Hub.create(info("lead"), { port: 0, lan: false, cwd: "/x" }));
	const server = await serve(hub, "127.0.0.1", 0);
	const captured: Buffer[] = [];
	const proxy = createServer((c) => {
		const up = tcp(server.port, "127.0.0.1");
		for (const [a, b] of [[c, up], [up, c]]) { a.on("data", (d) => { captured.push(d); b.write(d); }); a.on("close", () => b.destroy()); a.on("error", () => {}); }
	}).listen(0, "127.0.0.1");
	await once(proxy, "listening");
	const inv = hub.createInvite();
	const link = await join({ hosts: ["127.0.0.1"], port: (proxy.address() as any).port, identity: `i:${inv.id}`, secret: inv.secret }, () => info("b"), recorder().events);
	t.after(() => { link.close(); server.close(); proxy.close(); });
	await link.request("send", { to: "lead", text: "TOPSECRETWORDS" });
	const wire = Buffer.concat(captured).toString("latin1");
	assert.ok(wire.length > 500);
	assert.ok(!wire.includes("TOPSECRETWORDS") && !wire.includes(inv.secret));
});
