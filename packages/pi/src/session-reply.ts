import { randomUUID } from "node:crypto";

/** One visible pi conversation, shared by callers of this development endpoint. */
export function sessionReply(
	actions: {
		isIdle(): boolean;
		send(text: string): void;
		abort(): void;
	},
	timeoutMs = 120_000,
	waitForCancelledSettlement = false,
) {
	const contextId = randomUUID();
	let closed = false;
	let pending:
		| {
				finish(error?: Error): void;
				text: string;
				failed: boolean;
				answered: boolean;
				started: boolean;
				stopped: boolean;
				cancellation?: Error;
		  }
		| undefined;
	return {
		get busy() {
			return pending !== undefined;
		},
		/** False once the caller has its answer, even if the local user's queued turn is still running. */
		get answering() {
			return pending !== undefined && !pending.answered;
		},
		async reply(text: string, suppliedContext: string | undefined, signal: AbortSignal) {
			if (closed) throw new Error("Pi session closed");
			if (pending || !actions.isIdle()) throw new Error("Pi is busy");
			if (suppliedContext !== undefined && suppliedContext !== contextId) throw new Error("Unknown contextId");
			if (signal.aborted) throw new Error("Client disconnected");
			return new Promise<{ text: string; contextId: string }>((resolve, reject) => {
				const cancel = () => {
					run.cancellation = new Error("Request canceled");
					if (!waitForCancelledSettlement) run.finish(new Error("Client disconnected"));
					actions.abort(); // Keep busy until agent_settled, not merely until HTTP ends.
				};
				const timer =
					timeoutMs > 0
						? setTimeout(() => {
								run.finish(new Error("Pi response timed out"));
								actions.abort();
							}, timeoutMs)
						: undefined;
				const run = {
					text: "",
					failed: false,
					answered: false,
					started: false,
					stopped: false,
					cancellation: undefined as Error | undefined,
					finish(error?: Error) {
						if (run.answered) return;
						run.answered = true;
						clearTimeout(timer);
						signal.removeEventListener("abort", cancel);
						if (error) reject(error);
						else resolve({ text: run.text, contextId });
					},
				};
				pending = run;
				signal.addEventListener("abort", cancel, { once: true });
				try {
					actions.send(text);
				} catch {
					run.finish(new Error("Could not submit message to pi"));
					// Submission state is uncertain: fail closed until pi is known idle.
					actions.abort();
					if (actions.isIdle()) pending = undefined;
				}
			});
		},
		assistant(text: string, stopReason: string) {
			if (!pending || pending.answered) return;
			pending.text = text;
			pending.failed = stopReason !== "stop";
			pending.stopped = stopReason === "stop";
		},
		/** A second user message after a finished answer is the local user's queued input: answer the caller before it runs. */
		userMessage() {
			if (!pending) return;
			if (!pending.started) {
				pending.started = true;
				return;
			}
			// Stay busy until settlement, but the caller can no longer receive or cancel the local user's turn.
			if (pending.stopped && pending.text.trim() && !pending.cancellation) pending.finish();
		},
		settled(aborted: boolean) {
			const run = pending;
			pending = undefined;
			if (run)
				run.finish(
					run.cancellation ??
						(aborted || run.failed || !run.text.trim()
							? new Error("Pi did not produce a complete answer")
							: undefined),
				);
		},
		/** Fail the caller now. Without `abort`, the turn keeps running: a tool in it may be what is closing this. */
		close({ abort = true } = {}) {
			closed = true;
			pending?.finish(new Error("Pi session closed"));
			if (pending && abort) actions.abort();
			pending = undefined;
		},
	};
}
