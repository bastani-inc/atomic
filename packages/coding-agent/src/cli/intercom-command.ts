/**
 * `atomic intercom restart` replaces the agent directory's Intercom broker, so it reads the current storage
 * selection without closing every session; `atomic intercom status` shows what the running broker uses;
 * `atomic intercom upgrade` replaces a broker an older version started, when that is safe.
 */

import { APP_NAME } from "../config.js";
import type {
	BrokerProtocolRange,
	BrokerQuery,
	IntercomBrokerControl,
	UpgradeOutcome,
} from "../core/intercom-broker-control.js";
import { processStorageEnvironment } from "../core/storage/process-selection.js";

const HELP = `Usage:
  ${APP_NAME} intercom status [--json]
  ${APP_NAME} intercom restart
  ${APP_NAME} intercom upgrade

Commands:
  status    Show whether this machine's Intercom broker is running, how many sessions it serves,
            whether it uses the current storage selection, and its multi-node routing state with
            the number of other brokers live in the shared database.
  restart   Stop the broker so it picks up a changed storage selection. Connected sessions
            reconnect and start a new broker within a few seconds; without sessions, the next
            session that uses Intercom starts one.
  upgrade   Replace a broker that an older ${APP_NAME} started, when that is safe: with no session
            connected it is stopped, and the next session starts this version's broker; with
            sessions connected the next session of this version hands it over without
            disconnecting them. Installers and \`${APP_NAME} update\` run this for you.

Options:
  --json    (status) Print the broker's status as one JSON object, the same object as the
            "broker" field of \`${APP_NAME} storage status --json\`.

Examples:
  ${APP_NAME} intercom status
  ${APP_NAME} intercom status --json
  ${APP_NAME} intercom restart

Exit codes:
  0  The command succeeded.
  1  The broker couldn't be asked, stopped, or replaced.
  2  The command or one of its arguments was invalid.`;

/** Exit code of a usage mistake: an unknown command or an argument the command doesn't take. */
const USAGE_EXIT_CODE = 2;

export interface IntercomCommandOptions {
	readonly agentDir: string;
	readonly log?: (line: string) => void;
	readonly error?: (line: string) => void;
	/** Defaults to the bundled Intercom package's broker control. */
	readonly loadControl?: () => Promise<IntercomBrokerControl>;
}

function describeBroker(
	query: Exclude<BrokerQuery, { state: "stopped" }>,
	control: IntercomBrokerControl,
	agentDir: string,
): string[] {
	if (query.state === "legacy") {
		return [
			`Intercom broker: running${query.pid === undefined ? "" : ` (pid ${query.pid})`}, started by an older ${APP_NAME} that does not report its status.`,
		];
	}
	const { report } = query;
	const expected = control.expectedBrokerStorage(agentDir, processStorageEnvironment());
	return [
		`Intercom broker: running (pid ${report.pid}, ${report.sessions} session${report.sessions === 1 ? "" : "s"} connected)`,
		report.storage?.digest === expected?.digest
			? "Storage: matches the current selection"
			: `Storage: differs from the current selection${report.storage?.source === "env" ? " (a session started it with ATOMIC_STORAGE or --storage)" : ""}; run \`${APP_NAME} intercom restart\``,
		`Multi-node routing: ${control.describeMultiNodeStatus(report.multiNode)}`,
		`Protocol: ${describeProtocol(report.protocol ?? LEGACY_PROTOCOL)}${(report.protocol ?? LEGACY_PROTOCOL).max < control.BROKER_PROTOCOL.max ? `, older than this version's ${describeProtocol(control.BROKER_PROTOCOL)}; the next session of this version replaces it` : ""}`,
	];
}

/** What a broker that reports no protocol range speaks. */
const LEGACY_PROTOCOL: BrokerProtocolRange = { min: 1, max: 1 };

function describeProtocol(protocol: BrokerProtocolRange): string {
	return protocol.min === protocol.max ? `${protocol.max}` : `${protocol.min}-${protocol.max}`;
}

function describeUpgrade(outcome: UpgradeOutcome): string {
	switch (outcome.status) {
		case "not-running":
			return "No Intercom broker is running. The next session that uses Intercom starts this version's broker.";
		case "unreported":
			return `The Intercom broker${outcome.pid === undefined ? "" : ` (pid ${outcome.pid})`} was started by an older ${APP_NAME} that does not report its sessions, so it was left running. Run \`${APP_NAME} intercom restart\` to replace it.`;
		case "current":
			return outcome.decision === "compatible"
				? `The running Intercom broker (pid ${outcome.pid}, protocol ${describeProtocol(outcome.protocol)}) needs no upgrade.`
				: `The running Intercom broker (pid ${outcome.pid}, protocol ${describeProtocol(outcome.protocol)}) shares no protocol version with this ${APP_NAME}, so it was left running for its sessions.`;
		case "deferred":
			return `The running Intercom broker (pid ${outcome.pid}, protocol ${describeProtocol(outcome.protocol)}) is older, and ${outcome.sessions} session${outcome.sessions === 1 ? " is" : "s are"} connected, so it was left running. The next session of this version hands it over to a new broker without disconnecting them.`;
		case "stopped":
			return `Stopped the older Intercom broker (pid ${outcome.previous.pid}). No session was connected; the next session that uses Intercom starts this version's broker.`;
	}
}

/** Run `atomic intercom <args>` and return the exit code. */
export async function runIntercomCommand(args: readonly string[], options: IntercomCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [command, ...rest] = args;
	if (command === undefined || command === "help" || args.includes("--help") || args.includes("-h")) {
		log(HELP);
		return 0;
	}
	if (command !== "restart" && command !== "status" && command !== "upgrade") {
		error(
			`Unknown intercom command "${command}". Use status, restart, or upgrade; see "${APP_NAME} intercom --help".`,
		);
		return USAGE_EXIT_CODE;
	}
	const json = command === "status" && rest.length === 1 && rest[0] === "--json";
	if (rest.length > 0 && !json) {
		const extra = rest.find((arg) => !(command === "status" && arg === "--json")) ?? rest[0]!;
		error(
			`${extra.startsWith("-") ? `Unknown option ${extra}` : `Unexpected argument "${extra}"`} for "${APP_NAME} intercom ${command}". Usage: ${APP_NAME} intercom ${command}${command === "status" ? " [--json]" : ""}`,
		);
		return USAGE_EXIT_CODE;
	}
	try {
		let control: IntercomBrokerControl;
		if (options.loadControl) control = await options.loadControl();
		else {
			const { loadIntercomBrokerControl } = await import("../core/intercom-broker-control.js");
			control = await loadIntercomBrokerControl();
		}
		const { agentDir } = options;
		if (json) {
			const { brokerSection } = await import("../core/storage/storage-status.js");
			const section = await brokerSection(control, agentDir);
			log(JSON.stringify(section, null, 2));
			return section.state === "unknown" ? 1 : 0;
		}
		if (command === "status") {
			const query = await control.queryIntercomBroker(agentDir);
			if (query.state === "stopped") {
				log("Intercom broker: not running. The next session that uses Intercom starts one.");
				return 0;
			}
			for (const line of describeBroker(query, control, agentDir)) log(line);
			return 0;
		}
		if (command === "upgrade") {
			log(describeUpgrade(await control.upgradeIntercomBroker(agentDir, { onProgress: log })));
			return 0;
		}
		const outcome = await control.restartIntercomBroker(agentDir, { onProgress: log });
		if (outcome.status === "not-running") {
			log(
				"No Intercom broker is running. The next session that uses Intercom starts one with the current storage selection.",
			);
			return 0;
		}
		if (outcome.status === "stopped") {
			log(
				`Stopped the Intercom broker (pid ${outcome.previous.pid}). ${outcome.previous.sessions === 0 ? "No session was connected" : "No session reconnected in time"}, so none started a new one; the next session that uses Intercom starts one with the current storage selection.`,
			);
			return 0;
		}
		const current = outcome.current;
		log(
			`Restarted the Intercom broker: pid ${outcome.previous.pid} → ${current.state === "running" ? current.report.pid : (current.pid ?? "unknown")}.`,
		);
		for (const line of describeBroker(current, control, agentDir)) log(line);
		return 0;
	} catch (caught) {
		const message = caught instanceof Error ? caught.message : String(caught);
		if (json) {
			log(JSON.stringify({ state: "unknown", error: message }, null, 2));
			return 1;
		}
		error(`Error: ${message}`);
		return 1;
	}
}
