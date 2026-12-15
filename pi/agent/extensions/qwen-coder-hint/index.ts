import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Qwen Coder models (Qwen2.5-Coder, Qwen3-Coder, ...) are trained on agent
// frameworks that end a task by calling a "submit" tool. pi has no such tool,
// so the call fails with "Tool submit not found". Telling the model so makes it
// finish with a plain final answer instead. It fires with or without active
// tools, because the model reaches for "submit" in tool-free sessions too.
const QWEN_CODER_MODEL_PATTERN = /Qwen.*Coder/i;

export const QWEN_TOOL_DISCIPLINE = `
Additional tool-use discipline for this model:
- There is no "submit" tool. When your task is complete, respond with your final answer directly. If you are working on a tracked task, mark it done via bash: ask done <id>.
`.trim();

export function isQwenCoderModel(id: string | undefined): boolean {
	return Boolean(id && QWEN_CODER_MODEL_PATTERN.test(id));
}

// Appends the hint once; returns undefined when nothing needs to change.
export function withQwenHint(systemPrompt: string, modelId: string | undefined): string | undefined {
	if (!isQwenCoderModel(modelId) || systemPrompt.includes(QWEN_TOOL_DISCIPLINE)) return undefined;
	return `${systemPrompt}\n\n${QWEN_TOOL_DISCIPLINE}`;
}

export default function qwenCoderHintExtension(pi: ExtensionAPI): void {
	// before_agent_start is the agent-level hook for the system prompt, so the
	// hint reaches every provider. Since pi 1.2 the event is a union on
	// messageType; both kinds carry systemPrompt, so no branch is needed.
	pi.on("before_agent_start", async (event, ctx) => {
		const systemPrompt = withQwenHint(event.systemPrompt, ctx.model?.id);
		if (systemPrompt) return { systemPrompt };
	});
}
