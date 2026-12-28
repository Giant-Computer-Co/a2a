import { grantAgentToTeam } from "./register.ts";

/** Delete only an explicitly owned ID. A 404 is already-clean success. */
export async function deregisterAgent(options: {
	gatewayUrl: string;
	adminKey: string;
	agentId: string;
	teamId?: string;
	accessGroupId?: string;
	signal?: AbortSignal;
}): Promise<void> {
	const signal = AbortSignal.any([AbortSignal.timeout(8_000), ...(options.signal ? [options.signal] : [])]);
	const response = await fetch(new URL(`/v1/agents/${encodeURIComponent(options.agentId)}`, options.gatewayUrl), {
		method: "DELETE",
		redirect: "error",
		headers: { authorization: `Bearer ${options.adminKey.trim()}` },
		signal,
	});
	if (!response.ok && response.status !== 404) throw new Error("Could not delete agent registration");
	if (options.teamId) await grantAgentToTeam({ ...options, teamId: options.teamId, signal, remove: true });
}

/** Runtime-owned state; retains credentials for shutdown without rereading a removed file. */
export function registrationLifecycle(cleanup = deregisterAgent) {
	let owned: Parameters<typeof deregisterAgent>[0] | undefined;
	let cleaning: Promise<void> | undefined;
	return {
		get registered() {
			return owned !== undefined;
		},
		own(value: Parameters<typeof deregisterAgent>[0]) {
			if (owned) throw new Error("This session is already registered");
			owned = { ...value, signal: undefined };
		},
		deregister(signal?: AbortSignal): Promise<void> {
			if (cleaning) return cleaning;
			if (!owned) return Promise.resolve();
			const target = owned;
			cleaning = cleanup({ ...target, signal })
				.then(() => {
					owned = undefined;
				})
				.finally(() => {
					cleaning = undefined;
				});
			return cleaning;
		},
	};
}
