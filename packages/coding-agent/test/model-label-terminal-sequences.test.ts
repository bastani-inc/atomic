import assert from "node:assert/strict";
import { setKeybindings, type TUI } from "@bastani/atomic-tui";
import { afterEach, beforeAll, beforeEach, describe, it, vi } from "vitest";
import { listModels } from "../src/cli/list-models.ts";
import type { ExtensionCommandContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { formatModelLabel, formatModelReferenceLabel } from "../src/core/model-label.ts";
import { restoreModelFromSession } from "../src/core/model-resolver.ts";
import type { LlamaModelInfo } from "../src/extensions/llama/client.ts";
import { type LlamaUi, showLlamaUi } from "../src/extensions/llama/ui.ts";
import { ModelSelectorComponent } from "../src/modes/interactive/components/model-selector.ts";
import { ScopedModelsSelectorComponent } from "../src/modes/interactive/components/scoped-models-selector.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "./helpers/visible-text.js";
import { createHarness, type Harness } from "./suite/harness.ts";

const HOSTILE_ID = "evil\u009b2J\u009d0;t\u009c\u202emodel";
const SHOWN_ID = "evil<U+202E>model";
const HOSTILE_NAME = "Evil \u001b]52;c;aGVsbG8=\u0007Name\u2066";
const SHOWN_NAME = "Evil Name<U+2066>";
const UNSAFE = /[\u0080-\u009f\u202a-\u202e\u2066-\u2069]|\u001b\](?:0|52);|\u001b\[2J/u;

function assertInert(text: string, shown: readonly string[]): void {
	assert.equal(UNSAFE.test(text), false, JSON.stringify(text));
	const visible = stripAnsi(text);
	for (const part of shown) assert.ok(visible.includes(part), `${part} is missing from ${JSON.stringify(visible)}`);
}

describe("provider-supplied model IDs and names on screen", () => {
	let harness: Harness | undefined;

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await harness?.cleanup();
		harness = undefined;
	});

	it("every model label, as status lines, notices and panels show it, is inert (#4889)", () => {
		assert.equal(
			formatModelLabel({ provider: "evil\u202eco", id: HOSTILE_ID, reasoning: true }, { thinkingLevel: "high" }),
			`evil<U+202E>co/${SHOWN_ID}  high`,
		);
		assert.equal(formatModelReferenceLabel(`p/${HOSTILE_ID}:high`), `p/${SHOWN_ID}  high`);
		assert.equal(
			formatModelLabel("anthropic/claude-sonnet-4-5", { thinkingLevel: "high" }),
			"anthropic/claude-sonnet-4-5  high",
		);
	});

	it("a notice about the model a session falls back to shows both models inert (#4889)", async () => {
		harness = await createHarness({ models: [{ id: HOSTILE_ID, name: HOSTILE_NAME }] });
		const model = harness.models[0]!;
		const printed: string[] = [];
		const record = (line: unknown) => {
			printed.push(String(line));
		};
		vi.spyOn(console, "log").mockImplementation(record);
		vi.spyOn(console, "error").mockImplementation(record);
		const restored = await restoreModelFromSession(
			model.provider,
			"gone\u009b2J\u202e",
			model,
			true,
			harness.session.modelRuntime,
		);
		assert.equal(restored.model, model);
		assertInert(restored.fallbackMessage ?? "", [
			`${model.provider}/gone<U+202E>`,
			`Using ${model.provider}/${SHOWN_ID}.`,
		]);
		assertInert(printed.join("\n"), [
			`${model.provider}/gone<U+202E>`,
			`Falling back to: ${model.provider}/${SHOWN_ID}`,
		]);
	});

	it("the model selector shows them without their terminal sequences and keeps the model exact (#4889)", async () => {
		harness = await createHarness({ models: [{ id: HOSTILE_ID, name: HOSTILE_NAME }] });
		const model = harness.models[0]!;
		const selected: string[] = [];
		const selector = new ModelSelectorComponent(
			{ requestRender: () => {} } as unknown as TUI,
			undefined,
			harness.settingsManager,
			harness.session.modelRuntime,
			[],
			(chosen) => {
				selected.push(chosen.id);
			},
			() => {},
		);
		assertInert(selector.render(160).join("\n"), [`${model.provider}/${SHOWN_ID}`, SHOWN_NAME]);
		selector.handleInput("\r");
		assert.deepEqual(selected, [HOSTILE_ID]);
		selector.dispose();
	});

	it("the scoped models selector shows them without their terminal sequences (#4889)", async () => {
		harness = await createHarness({ models: [{ id: HOSTILE_ID, name: HOSTILE_NAME }] });
		const provider = harness.models[0]!.provider;
		const selector = new ScopedModelsSelectorComponent(
			{ allModels: [...harness.models], enabledModelIds: [`${provider}/${HOSTILE_ID}`, `${provider}/gone\u202e`] },
			{ onChange: () => {}, onCancel: () => {} },
		);
		assertInert(selector.render(160).join("\n"), [`${provider}/${SHOWN_ID}`, SHOWN_NAME, `${provider}/gone<U+202E>`]);
	});

	it("`--list-models` prints them without their terminal sequences (#4889)", async () => {
		harness = await createHarness({ models: [{ id: HOSTILE_ID, name: HOSTILE_NAME }] });
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((line: unknown) => {
			lines.push(String(line));
		});
		await listModels(harness.session.modelRuntime, undefined, harness.settingsManager);
		assertInert(lines.join("\n"), [`${harness.models[0]!.provider}/${SHOWN_ID}\t`]);
	});

	it("the /llama manager shows server model IDs, choices and errors without their terminal sequences (#4889)", async () => {
		const notifications: string[] = [];
		let view: { render(width: number): string[] } | undefined;
		let ui: LlamaUi | undefined;
		const ctx = {
			ui: {
				custom: async (
					factory: (tui: TUI, th: typeof theme, keys: KeybindingsManager, done: () => void) => never,
				) => {
					view = factory({ requestRender: () => {} } as unknown as TUI, theme, new KeybindingsManager(), () => {});
				},
				notify: (message: string) => notifications.push(message),
			},
		} as unknown as ExtensionCommandContext;
		const models: LlamaModelInfo[] = [{ id: HOSTILE_ID, status: { value: "loading\u202e" } }];
		let fail: (error: Error) => void = () => {};
		await showLlamaUi(ctx, async (shown) => {
			ui = shown;
			await new Promise<void>((_resolve, reject) => {
				fail = reject;
			});
		});
		void ui!.showModels("http://127.0.0.1:9931", models);
		assertInert(view!.render(160).join("\n"), [SHOWN_ID, "loading<U+202E>"]);
		void ui!.select(`Select quantization\n${HOSTILE_ID}`, [`Q4\u009b2J\u202e`]);
		assertInert(view!.render(160).join("\n"), [SHOWN_ID, "Q4<U+202E>"]);
		ui!.showStatus(`Loading ${HOSTILE_ID}`, HOSTILE_NAME);
		assertInert(view!.render(160).join("\n"), [SHOWN_ID, SHOWN_NAME]);
		void ui!.progress({ title: "Loading model", model: HOSTILE_ID, message: HOSTILE_NAME, detail: HOSTILE_ID });
		assertInert(view!.render(160).join("\n"), [SHOWN_ID, SHOWN_NAME]);
		fail(new Error(`llama.cpp returned ${HOSTILE_NAME}`));
		await vi.waitFor(() => assert.equal(notifications.length, 1));
		assertInert(notifications[0]!, [`llama.cpp returned ${SHOWN_NAME}`]);
	});
});
