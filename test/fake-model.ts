/**
 * A scripted model for end-to-end tests. The newest prompt or team message holds
 * `DO:<base64url JSON of [{"tool":...,"args":{...}}]>;` and the model makes those calls one per turn, then says "ok".
 * $ID in the arguments becomes the id of the team message being handled.
 */
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider({ provider: "fake", models: [{ id: "scripted" }] });
	const textOf = (m: any) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? "").join("\n"));
	const answer = async (context: any) => {
		faux.appendResponses([answer]);
		await new Promise((r) => setTimeout(r, 60));
		const msgs = context.messages as any[];
		let at = msgs.length - 1;
		while (at >= 0 && !(msgs[at].role === "user" && textOf(msgs[at]).includes("DO:"))) at--;
		if (at < 0) return fauxAssistantMessage("ok");
		const text = textOf(msgs[at]);
		const code = /DO:([\w-]+);/.exec(text)![1];
		const steps = JSON.parse(Buffer.from(code, "base64url").toString().replaceAll("$ID", /, id ([\w-]+)\]/.exec(text)?.[1] ?? ""));
		const done = msgs.slice(at).filter((m) => m.role === "toolResult").length;
		return done < steps.length ? fauxAssistantMessage(fauxToolCall(steps[done].tool, steps[done].args), { stopReason: "toolUse" }) : fauxAssistantMessage("ok");
	};
	faux.setResponses([answer]);
	pi.registerProvider(faux.provider);
}
