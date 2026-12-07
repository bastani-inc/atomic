"use strict";
/**
 * Preloaded into a broker a test starts (`node --require`), with ATOMIC_TEST_BROKER_LOOP_STALL set to
 * `<afterMs>:<stallMs>`: `afterMs` after the broker logs that it started (its socket listens), its event loop is busy for
 * `stallMs`, as a loaded machine can hold it. It writes `[loop-stall <pid>] begins` to stdout, synchronously, as the
 * stall begins.
 */
const fs = require("node:fs");

const setting = process.env.ATOMIC_TEST_BROKER_LOOP_STALL;
if (setting) {
	const [afterMs, stallMs] = setting.split(":").map(Number);
	const write = process.stdout.write.bind(process.stdout);
	let armed = true;
	process.stdout.write = (chunk, ...rest) => {
		if (armed && String(chunk).includes("Intercom broker started")) {
			armed = false;
			// The stall runs after a poll for I/O (setImmediate), so the next loop starts with the timers that fell due during
			// it, before it polls again and accepts what arrived meanwhile, as a busy machine can leave a broker.
			setTimeout(() => {
				setImmediate(() => {
					fs.writeSync(1, `[loop-stall ${process.pid}] begins\n`);
					const end = Date.now() + stallMs;
					while (Date.now() < end) {}
				});
			}, afterMs).unref();
		}
		return write(chunk, ...rest);
	};
}
