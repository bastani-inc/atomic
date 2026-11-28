import { getAgentDir } from "./config.js";
import type { ModelRuntime } from "./core/model-runtime.js";
import {
	loadSubscriptionUsage,
	type SubscriptionUsageOptions,
	type SubscriptionUsageReport,
} from "./core/subscription-usage.js";
import { raceWithAbortSignal } from "./utils/abort.js";

export interface GetSubscriptionUsageOptions extends SubscriptionUsageOptions {
	/** Use an existing SDK session's model runtime, including its registered provider aliases. */
	modelRuntime?: ModelRuntime;
}

/** Read subscription quotas without returning credentials or spending credits. */
export async function getSubscriptionUsage(
	options: GetSubscriptionUsageOptions = {},
): Promise<SubscriptionUsageReport> {
	const { signal, modelRuntime } = options;
	signal?.throwIfAborted();
	try {
		if (modelRuntime) return await loadSubscriptionUsage(modelRuntime, undefined, options);
		const services = usageServices();
		const runtime = signal ? await raceWithAbortSignal(services, signal) : await services;
		return await loadSubscriptionUsage(runtime.modelRuntime, runtime.settingsManager.getDefaultProvider(), options);
	} catch {
		signal?.throwIfAborted();
		// Provider and credential-store errors can quote secret values.
		throw new Error("Could not read subscription accounts.");
	}
}

async function usageServices() {
	const [{ createAgentSessionServices }, { SettingsManager }] = await Promise.all([
		import("./core/agent-session-services.js"),
		import("./core/settings-manager.js"),
	]);
	const cwd = process.cwd();
	const agentDir = getAgentDir();
	// Don't load project code from a library call. A caller can supply its already-configured session runtime.
	const settingsManager = await SettingsManager.createAsync(cwd, agentDir, { projectTrusted: false });
	return createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager,
		resourceLoaderOptions: { noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true },
	});
}
