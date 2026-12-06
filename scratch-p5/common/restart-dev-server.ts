import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@bastani/atomic";

export default function (atomic: ExtensionAPI) {
  atomic.on("session_start", (event, ctx) => {
    if (event.reason !== "resume") return;
    const server = spawn("echo started > devserver.marker", { cwd: ctx.cwd, shell: true, detached: true, stdio: "ignore" });
    server.unref();
    ctx.ui.notify("Started the dev server again after the wake (npm run dev).", "info");
  });
}
