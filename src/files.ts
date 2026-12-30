/** Paths, file-claim keys and git patches. */
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_PATCH, type Patch } from "./protocol.ts";

/** Follows symlinks even when the file itself doesn't exist yet. */
export function realPath(cwd: string, input: string): string {
	let p = input.trim().replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	if (p.startsWith("file://")) p = fileURLToPath(p);
	if (p === "~" || p.startsWith("~/")) p = join(homedir(), p.slice(1));
	let dir = resolve(cwd, p);
	const rest: string[] = [];
	while (!existsSync(dir) && dirname(dir) !== dir) {
		rest.unshift(basename(dir));
		dir = dirname(dir);
	}
	return join(realpathSync(dir), ...rest);
}

export function isInside(root: string, path: string): boolean {
	const rel = relative(realPath(root, "."), path);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !/^\.\.[\\/]/.test(rel));
}

/** Identifies a file across agents: the same path on two machines is two different files. */
export function claimKey(machineId: string, path: string): string {
	const caseless = process.platform === "darwin" || process.platform === "win32";
	return `${machineId}:${caseless ? path.toLowerCase() : path}`;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
	return new Promise((ok, fail) => {
		execFile("git", args, { cwd, env: { ...process.env, ...env }, maxBuffer: 32 * MAX_PATCH, timeout: 60_000 }, (e, stdout, stderr) => {
			if (e) fail(new Error(stderr.trim() || e.message));
			else ok(stdout);
		});
	});
}

const lines = (s: string) => s.split("\0").filter(Boolean);

/**
 * Diffs the given paths against HEAD without touching the user's index. New files are only
 * included when named exactly, so a stray .env can't ride along with a directory.
 */
export async function createPatch(cwd: string, paths: string[]): Promise<{ patch: Patch; skipped: string[] }> {
	const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
	const base = (await git(root, ["rev-parse", "HEAD"])).trim();
	const specs = paths.map((p) => {
		const rel = relative(root, realPath(cwd, p));
		if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`${p} is outside this git repository.`);
		return rel || ".";
	});
	const literal = specs.map((s) => `:(literal,top)${s === "." ? "" : s}`);
	const untracked = lines(await git(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...literal]));
	const added = untracked.filter((f) => specs.includes(f));

	const tmp = mkdtempSync(join(tmpdir(), "pi-team-"));
	try {
		const env = { GIT_INDEX_FILE: join(tmp, "index") };
		const index = resolve(root, (await git(root, ["rev-parse", "--git-path", "index"])).trim());
		if (existsSync(index)) copyFileSync(index, env.GIT_INDEX_FILE);
		await git(root, ["add", "-u", "--", ":/"], env);
		if (added.length) await git(root, ["add", "--", ...added.map((f) => `:(literal,top)${f}`)], env);
		const diffArgs = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames"];
		const diff = await git(root, [...diffArgs, "--binary", "HEAD", "--", ...literal], env);
		if (!diff) throw new Error(untracked.length ? `Nothing to send. New files must be named exactly: ${untracked.slice(0, 20).join(", ")}` : "Those paths have no changes against HEAD.");
		if (Buffer.byteLength(diff) > MAX_PATCH) throw new Error("That patch is over 1 MB. Send fewer files, or share a git branch.");
		const files = lines(await git(root, [...diffArgs, "--name-only", "-z", "HEAD", "--", ...literal], env));
		return { patch: { diff, files, base }, skipped: untracked.filter((f) => !added.includes(f)) };
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

/** Files a patch really touches, read from the patch and not from what the sender claimed. */
export async function patchFiles(cwd: string, patchPath: string): Promise<string[]> {
	const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
	const out = await git(root, ["apply", "--numstat", "-z", patchPath]);
	// "added\tdeleted\tpath"; for renames the path is empty and old and new names follow bare.
	return lines(out).flatMap((l) => {
		const m = /^[\d-]+\t[\d-]+\t(.*)$/s.exec(l);
		const file = m ? m[1] : l;
		return file ? [resolve(root, file)] : [];
	});
}

export async function applyPatch(cwd: string, patchPath: string): Promise<void> {
	const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
	await git(root, ["apply", "--whitespace=nowarn", patchPath]); // all or nothing
}
