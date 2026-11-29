import type { ModelsDevReasoningOption } from "../../src/utils/models-dev-reasoning-options.js";

// This subset of models.dev's alibaba-token-plan[-cn] rows is shared by the pinned tests and the advisory drift check.
// QwenCloud documents low for the dated DeepSeek models, but not for deepseek-v4-pro:
// https://docs.qwencloud.com/developer-guides/third-party-models/deepseek#reasoning-effort
export const qwenTokenPlanReasoningOptions = {
	"deepseek-v4-flash-0731": [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
	"deepseek-v4-pro": [{ type: "toggle" }, { type: "effort", values: ["high", "max"] }],
	"deepseek-v4-pro-0813": [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
	"glm-5": [{ type: "toggle" }],
	"glm-5.1": [{ type: "toggle" }],
	"glm-5.2": [{ type: "effort", values: ["high", "max"] }],
	"glm-5.3": [{ type: "effort", values: ["low", "high", "max"] }],
	"kimi-k2.5": [{ type: "toggle" }],
	"qwen3.8-flash": [{ type: "toggle" }, { type: "effort", values: ["low", "medium", "xhigh"] }],
	"qwen3.8-max": [{ type: "toggle" }, { type: "effort", values: ["low", "medium", "xhigh"] }],
} satisfies Record<string, ModelsDevReasoningOption[]>;
