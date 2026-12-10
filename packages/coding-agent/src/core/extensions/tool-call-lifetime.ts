/** Extension tool calls whose work goes on after the call returned, by the call's own signal, until each hold settles. */
const heldCalls = new WeakMap<AbortSignal, Promise<void>>();

/**
 * Keeps the extension tool call whose own signal is `callSignal` open for the calls it makes after it returns, as a
 * script that went on in the background does: they run until the returned function is called. The run's signal no
 * longer stops them.
 */
export function holdToolCallLifetime(callSignal: AbortSignal): () => void {
	const { promise, resolve } = Promise.withResolvers<void>();
	heldCalls.set(callSignal, promise);
	return () => {
		if (heldCalls.get(callSignal) === promise) heldCalls.delete(callSignal);
		resolve();
	};
}

/** The hold on the lifetime of the call whose own signal is `callSignal`, if its work goes on after it returned. */
export function heldToolCallLifetime(callSignal: AbortSignal): Promise<void> | undefined {
	return heldCalls.get(callSignal);
}
