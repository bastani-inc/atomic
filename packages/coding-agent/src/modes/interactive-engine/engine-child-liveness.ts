import { setCallbackActivityReporter } from "../../core/callback-activity.ts";
import { findDecisionError, serializeDecisionError } from "../../core/decision/errors.js";
import { writeRawStdoutControl } from "../../core/output-guard.ts";
import type { SessionTrustDecisions } from "../../core/project-trust-state.ts";
import { setDeprecationWarningSink } from "../../utils/deprecation.js";
import { interactiveEngineStartupEnv } from "../../utils/interactive-engine-env.ts";
import { startParentProcessGuardian } from "../../utils/shell.ts";
import { INTERACTIVE_ENGINE_PROTOCOL_VERSION, serializeInteractiveEngineMessage } from "./protocol.ts";

export interface InteractiveEngineLiveness {
	ready(): void;
	bound(): void;
	trustDecision(scope: keyof SessionTrustDecisions, path: string, trusted: boolean): void;
	withholdProjectResources(path: string): void;
	projectTrustResolved(): void;
	resourcesReady(): void;
	resourcesFailed(error: Error): void;
	stop(): void;
}

let activeLiveness: InteractiveEngineLiveness | undefined;

export function startInteractiveEngineLiveness(write: (line: string) => void): InteractiveEngineLiveness {
	if (activeLiveness) return activeLiveness;
	const engineEnv = interactiveEngineStartupEnv();
	if (engineEnv.child !== "1") {
		return {
			ready: () => {},
			bound: () => {},
			trustDecision: () => {},
			withholdProjectResources: () => {},
			projectTrustResolved: () => {},
			resourcesReady: () => {},
			resourcesFailed: () => {},
			stop: () => {},
		};
	}
	const hostPid = Number.parseInt(engineEnv.hostPid ?? "", 10);
	const stopGuardian =
		Number.isSafeInteger(hostPid) && hostPid > 0
			? startParentProcessGuardian(hostPid, engineEnv.guardFile)
			: async () => {};
	const send = (message: Parameters<typeof serializeInteractiveEngineMessage>[0]) => {
		write(serializeInteractiveEngineMessage(message));
	};
	// The host shows the engine's deprecation warnings, and its other warnings for the user, as it shows its own: once,
	// and in its UI.
	const restoreDeprecationSink = setDeprecationWarningSink((message, { once, level }) =>
		send({
			type: "engine_deprecation_warning",
			message,
			...(once === undefined ? {} : { once }),
			...(level === undefined ? {} : { level }),
		}),
	);
	setCallbackActivityReporter({
		started: (activity) =>
			writeRawStdoutControl(serializeInteractiveEngineMessage({ type: "engine_activity_started", activity })),
		finished: (activityId) => send({ type: "engine_activity_finished", activityId }),
	});
	const heartbeat = setInterval(() => send({ type: "engine_heartbeat", at: performance.now() }), 50);
	heartbeat.unref?.();
	let readySent = false;
	let boundSent = false;
	let projectTrustResolvedSent = false;
	let resourceState: "pending" | "ready" | "failed" = "pending";
	const liveness: InteractiveEngineLiveness = {
		ready: () => {
			if (readySent) return;
			readySent = true;
			send({ type: "engine_ready", protocolVersion: INTERACTIVE_ENGINE_PROTOCOL_VERSION, pid: process.pid });
		},
		bound: () => {
			if (boundSent) return;
			boundSent = true;
			send({ type: "engine_bound" });
		},
		trustDecision: (scope, path, trusted) => send({ type: "engine_trust_decision", scope, path, trusted }),
		withholdProjectResources: (path) => send({ type: "engine_project_resources_withheld", path }),
		projectTrustResolved: () => {
			if (projectTrustResolvedSent) return;
			projectTrustResolvedSent = true;
			send({ type: "engine_project_trust_resolved" });
		},
		resourcesReady: () => {
			if (resourceState === "ready") return;
			resourceState = "ready";
			send({ type: "engine_resources_ready" });
		},
		resourcesFailed: (error) => {
			if (resourceState === "failed") return;
			resourceState = "failed";
			const decisionError = findDecisionError(error);
			send({
				type: "engine_resources_failed",
				message: error.message,
				...(decisionError ? { decisionError: serializeDecisionError(decisionError) } : {}),
			});
		},
		stop: () => {
			clearInterval(heartbeat);
			setCallbackActivityReporter(undefined);
			restoreDeprecationSink();
			void stopGuardian();
			if (activeLiveness === liveness) activeLiveness = undefined;
		},
	};
	activeLiveness = liveness;
	return liveness;
}
