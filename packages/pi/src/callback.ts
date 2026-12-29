import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { PublishedListener } from "./gateway.ts";

/**
 * Ask a program to make a loopback listener reachable, for machines whose address only their host knows, such as VMs.
 * The program answers each input line with one line and runs as long as the route is needed:
 *
 * 1. `{"port", "pid", "name", "tokenSha256"}` is answered with the origin the gateway should use.
 * 2. `{"agentId", "accessGroupId"}`, once registered, is answered with `ok`.
 * 3. End of input means the session has left: close the route and exit.
 *
 * It gets a hash of the listener token, never the token.
 */
export async function commandCallback(
	[program, ...args]: readonly string[],
	listener: { port: number; token: string; name: string; accessGroupId?: string; signal?: AbortSignal },
	timeoutMs = 45_000,
): Promise<PublishedListener> {
	const child = spawn(program, args, { stdio: ["pipe", "pipe", "ignore"] });
	const exited = once(child, "exit").catch(() => {});
	child.stdin.on("error", () => {}); // The program may exit first; the missing answer reports it.
	const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const ask = async (question: object, signal?: AbortSignal): Promise<string> => {
		const deadline = AbortSignal.timeout(timeoutMs);
		const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
		stop.throwIfAborted();
		child.stdin.write(`${JSON.stringify(question)}\n`);
		const stopped = Promise.withResolvers<never>();
		const abort = () => stopped.reject(stop.reason);
		stop.addEventListener("abort", abort, { once: true });
		try {
			const { value, done } = await Promise.race([answers.next(), stopped.promise]);
			if (done) throw new Error("No answer");
			return value.trim();
		} finally {
			stop.removeEventListener("abort", abort);
		}
	};
	const close = async () => {
		child.stdin.end();
		const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
		await exited;
		clearTimeout(timer);
	};
	try {
		const tokenSha256 = createHash("sha256").update(listener.token).digest("hex");
		const { port, name, signal, accessGroupId } = listener;
		const origin = await ask({ port, pid: process.pid, name, tokenSha256 }, signal);
		const url = new URL(origin);
		if (url.origin !== origin || !["http:", "https:"].includes(url.protocol)) throw new Error("Unexpected origin");
		return {
			origin,
			close,
			async registered(agentId) {
				if ((await ask({ agentId, accessGroupId })) !== "ok") throw new Error(`Callback not confirmed: ${program}`);
			},
		};
	} catch {
		await close();
		// Its output could contain anything; name only the program.
		throw new Error(`The callback command did not provide a route: ${program}`);
	}
}
