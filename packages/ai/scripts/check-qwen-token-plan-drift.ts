import type { ModelsDevCatalog } from "../src/utils/models-dev-catalog.ts";
import { getEffortThinkingLevelMap } from "../src/utils/models-dev-reasoning-options.ts";
import { qwenTokenPlanReasoningOptions } from "../test/fixtures/qwen-token-plan-reasoning.ts";

const url = "https://models.dev/api.json";
const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
if (!response.ok) throw new Error(`Could not fetch ${url}: HTTP ${response.status}`);
const catalog: ModelsDevCatalog = await response.json();

function selectableEfforts(map: ReturnType<typeof getEffortThinkingLevelMap>): string {
	return Object.values(map ?? {}).filter((level) => level !== null).join(", ") || "no explicit levels";
}

// Only report changes that can affect Atomic, rather than irrelevant ordering or budget-token metadata.
for (const provider of ["alibaba-token-plan", "alibaba-token-plan-cn"]) {
	for (const [id, options] of Object.entries(qwenTokenPlanReasoningOptions)) {
		const model = catalog[provider]?.models?.[id];
		const expected = selectableEfforts(getEffortThinkingLevelMap(options));
		if (!model || model.status === "deprecated" || model.tool_call !== true || model.reasoning !== true) {
			console.log(`- \`${provider}/${id}\`: no longer listed as a tool-capable reasoning model.`);
			continue;
		}
		const actual = selectableEfforts(getEffortThinkingLevelMap(model.reasoning_options ?? []));
		if (actual !== expected) {
			console.log(`- \`${provider}/${id}\`: expected effort values **${expected}**; models.dev now lists **${actual}**.`);
		}
	}
}
