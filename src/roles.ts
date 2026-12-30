import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { cleanName } from "./protocol.ts";

export interface Role {
	name: string;
	description: string;
	/** When set, the only non-team tools this role may use. */
	tools?: string[];
	prompt: string;
}

/** Later directories override earlier ones, so a project can redefine a built-in role. */
export function loadRoles(dirs: string[]): Map<string, Role> {
	const roles = new Map<string, Role>();
	for (const dir of [fileURLToPath(new URL("../roles", import.meta.url)), ...dirs]) {
		let files: string[] = [];
		try {
			files = readdirSync(dir).filter((f) => f.endsWith(".md"));
		} catch {
			continue; // these directories are optional
		}
		for (const file of files) {
			const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(readFileSync(join(dir, file), "utf8"));
			const name = cleanName(frontmatter.name ?? file.slice(0, -3));
			const tools = Array.isArray(frontmatter.tools) ? frontmatter.tools.map(String) : typeof frontmatter.tools === "string" ? frontmatter.tools.split(",") : undefined;
			if (name) roles.set(name, { name, description: String(frontmatter.description ?? ""), tools: tools?.map((t) => t.trim()).filter(Boolean), prompt: body.trim() });
		}
	}
	return roles;
}
