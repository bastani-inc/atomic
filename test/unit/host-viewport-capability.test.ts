import assert from "node:assert/strict";
import { type Component, resetCapabilitiesCache, setCapabilities, type TUI } from "@bastani/atomic-tui";
import { afterEach, beforeAll, describe, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-custom-ui.ts";
import { hostOwnsViewport } from "../../packages/coding-agent/src/modes/interactive-engine/host-viewport.ts";
import {
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../../packages/coding-agent/src/modes/interactive-engine/protocol.ts";
import {
	RemoteComponentController,
	type RemoteComponentRuntime,
	type RemoteComponentUI,
} from "../../packages/coding-agent/src/modes/interactive-engine/remote-component.ts";
import { sleep } from "../helpers/runtime.js";

// A component that can let the host own its viewport draws its whole document only when its host does; anywhere else
// it draws the rows that fit, as it always has (#7111).

beforeAll(() => {
	initTheme("dark");
});

afterEach(() => {
	resetCapabilitiesCache();
});

/** Records, at each render, whether the host owns its viewport. */
class Probe {
	readonly seen: boolean[] = [];
	tui: TUI | undefined;
	render(): string[] {
		this.seen.push(this.tui !== undefined && hostOwnsViewport(this.tui));
		return ["row"];
	}
	invalidate(): void {}
}

const hostTui = () =>
	({
		terminal: { rows: 24, columns: 80, colorDepth: 24 },
		requestRender() {},
		requestImmediateRender() {},
	}) as unknown as TUI;

/** An engine and the real host side, over an in-memory pipe; the host paints once it has the frame it asked for. */
async function shown(probe: Probe, as: "custom" | "widget"): Promise<() => void> {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	const listeners: Array<(line: string) => void> = [];
	const service = new EngineCustomUiService((line) => {
		for (const listener of [...listeners]) listener(line);
	}, new KeybindingsManager());
	const runtime: RemoteComponentRuntime = {
		onGenerationEnded: () => () => {},
		onEngineMessage: (listener) => {
			const forward = (line: string) => {
				const message = parseInteractiveEngineMessage(line);
				if (message) listener(message);
			};
			listeners.push(forward);
			return () => listeners.splice(listeners.indexOf(forward), 1);
		},
		sendEngineCommand: (command) => service.handleLine(serializeInteractiveEngineFrame(command)),
	};
	let host: Component | undefined;
	const ui: RemoteComponentUI = {
		custom: <T>(factory: Parameters<RemoteComponentUI["custom"]>[0]) => {
			host = factory(hostTui(), {} as never, {} as never, () => {}) as Component;
			return new Promise<T>(() => {});
		},
		requestRender: () => {},
		setWidget: ((_key: string, factory: unknown) => {
			if (typeof factory === "function") host = (factory as (tui: TUI) => Component)(hostTui());
		}) as RemoteComponentUI["setWidget"],
		onWidgetRelease: () => () => {},
	};
	const controller = new RemoteComponentController(runtime, ui, {
		isFullscreen: () => false,
		onRendererReplaced: () => () => {},
	});
	const factory = (tui: TUI) => {
		probe.tui = tui;
		return probe as unknown as Component;
	};
	if (as === "widget") service.setWidget("probe", factory);
	else void service.custom(factory);
	for (let attempt = 0; attempt < 200 && host === undefined; attempt++) await sleep(5);
	assert.ok(host, "the component opened on the host");
	for (let attempt = 0; attempt < 200 && probe.seen.length === 0; attempt++) {
		host.render(80);
		await sleep(5);
	}
	return () => {
		controller.dispose();
		service.dispose();
	};
}

describe("whether the host owns a component's viewport", () => {
	for (const as of ["custom", "widget"] as const)
		test(`a ${as} the host shows learns it before it first draws`, async () => {
			const probe = new Probe();
			const dispose = await shown(probe, as);
			try {
				assert.ok(probe.seen.length > 0, "the component drew for the host");
				assert.ok(
					probe.seen.every((owns) => owns),
					"every render the host asked for knew the host owns the viewport",
				);
			} finally {
				dispose();
			}
		});

	test("a host that does not say so leaves the viewport to the component", async () => {
		const probe = new Probe();
		const service = new EngineCustomUiService((line) => {
			const message = parseInteractiveEngineMessage(line);
			if (message?.type === "engine_custom_open")
				// A host from before host viewports: it asks for frames, and says nothing of viewports.
				service.handleLine(
					serializeInteractiveEngineFrame({
						type: "engine_custom_render",
						componentId: message.componentId,
						requestId: 1,
						width: 80,
						rows: 24,
						frameDiffs: true,
					}),
				);
		}, new KeybindingsManager());
		try {
			void service.custom((tui: TUI) => {
				probe.tui = tui;
				return probe as unknown as Component;
			});
			for (let attempt = 0; attempt < 200 && probe.seen.length === 0; attempt++) await sleep(5);
			assert.deepEqual(probe.seen.slice(0, 1), [false]);
		} finally {
			service.dispose();
		}
	});

	test("a TUI that no engine made never lets the host own the viewport", () => {
		assert.equal(hostOwnsViewport(hostTui()), false);
		assert.equal(hostOwnsViewport({}), false);
	});
});
