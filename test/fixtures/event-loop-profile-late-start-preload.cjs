// The main thread loses 20 ms between reading the clock and starting the profiler, as a busy machine can make it.
const { Session } = require("node:inspector");

const post = Session.prototype.post;
Session.prototype.post = function (method, ...args) {
	if (method === "Profiler.start") {
		const until = performance.now() + 20;
		while (performance.now() < until) {}
	}
	return post.call(this, method, ...args);
};
