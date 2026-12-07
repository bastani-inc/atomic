import * as fs from "node:fs";
import { getAgentConfigPaths, isSessionStartConfigError, parseSessionStartTimeoutMs } from "@bastani/atomic";
import { type ExtensionConfig, RESUME_IN_FLIGHT_MODES, type ResumeInFlight } from "../shared/types.js";
import { noticeForUser } from "../shared/user-notice.js";

function withoutInvalidResumeInFlight(config: ExtensionConfig, configPath: string): ExtensionConfig {
	const value: ResumeInFlight | undefined = config.resumeInFlight;
	if (value === undefined || RESUME_IN_FLIGHT_MODES.some((mode) => mode === value)) return config;
	noticeForUser(
		`Invalid subagent config '${configPath}': "resumeInFlight" must be "ask", "auto", or "never", got ${JSON.stringify(value)}`,
		"warning",
	);
	const { resumeInFlight: _ignored, ...rest } = config;
	return rest;
}

/** An invalid `sessionStartTimeoutMs` is reported once, by its typed error, and children get the default budget. */
function withoutInvalidSessionStartTimeout(config: ExtensionConfig, configPath: string): ExtensionConfig {
	try {
		parseSessionStartTimeoutMs(config.sessionStartTimeoutMs, "settings", "sessionStartTimeoutMs");
		return config;
	} catch (error) {
		if (!isSessionStartConfigError(error)) throw error;
		noticeForUser(`Invalid subagent config '${configPath}': ${error.message}`, "warning");
		const { sessionStartTimeoutMs: _ignored, ...rest } = config;
		return rest;
	}
}

export function loadConfig(): ExtensionConfig {
	for (const configPath of getAgentConfigPaths("extensions", "subagent", "config.json")) {
		try {
			if (fs.existsSync(configPath)) {
				return withoutInvalidSessionStartTimeout(
					withoutInvalidResumeInFlight(
						JSON.parse(fs.readFileSync(configPath).toString("utf8")) as ExtensionConfig,
						configPath,
					),
					configPath,
				);
			}
		} catch (error) {
			noticeForUser(
				`Failed to load subagent config from '${configPath}': ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
		}
	}
	return {};
}
