import type { Component } from "@bastani/atomic-tui";
import type { ToolRenderContext } from "./tool-types.ts";

/**
 * A tool render context whose `lastComponent` is the renderer's previous component during the call, and `undefined`
 * once `forget()` runs after it. A component that keeps the context, as a closure that reads its state does, would
 * otherwise keep the component before it, which kept the one before that, so a row redrawn every frame kept every
 * component it ever drew (#7111). The component lives in this closure, not on the context, so forgetting it works
 * even on a context the renderer froze.
 */
export function renderContextWithLastComponent(
	context: Omit<ToolRenderContext, "lastComponent">,
	lastComponent: Component | undefined,
): { readonly context: ToolRenderContext; forget(): void } {
	let previous = lastComponent;
	return {
		context: Object.defineProperty(context, "lastComponent", {
			get: () => previous,
			set: (component: Component | undefined) => {
				previous = component;
			},
			enumerable: true,
			configurable: true,
		}) as ToolRenderContext,
		forget: () => {
			previous = undefined;
		},
	};
}
