import { type A2AConfig, cachedKey, loadConfig, sessionListener } from "@giant-computer/a2a-core";
import { commandCallback } from "./callback.ts";

/** A listener made reachable at an address other than its own, such as through a host's proxy. */
export type PublishedListener = {
	origin: string;
	/** Called with the agent ID once the gateway has registered it. */
	registered?(agentId: string): Promise<void>;
	close(): Promise<void>;
};

/** What registering a session needs. Fetched only when the user registers. */
export type RegistrationAccess = {
	registryUrl: string;
	adminKey: string;
	/** Team granted discovery. Without it, the agent is registered but no grant is made. */
	teamId?: string;
	/** Grant through this LiteLLM access group instead of editing the team. */
	accessGroupId?: string;
	listener: { host: string; port: number; advertisedOrigin?: string; localDocker?: boolean };
	publishListener?(listener: {
		port: number;
		token: string;
		name: string;
		signal?: AbortSignal;
	}): Promise<PublishedListener>;
};

/** Everything site-specific: addresses, credentials and routing. */
export type Gateway = {
	/** Origin that serves `/a2a/<agent>/` and `/v1/agents`. */
	origin: string;
	/** Called for each request. `rejected` is a key the gateway just refused. */
	messagingKey(signal?: AbortSignal, rejected?: string): string | Promise<string>;
	/** Ask for a new key after HTTP 401. Reads are retried once; messages are never resent. */
	refreshRejectedKey?: boolean;
	registration(signal?: AbortSignal): Promise<RegistrationAccess>;
};

/** The gateway described by the config file. A session's own callback address comes from its environment. */
export function configuredGateway(config: A2AConfig = loadConfig(), env: NodeJS.ProcessEnv = process.env): Gateway {
	return {
		origin: config.gateway,
		messagingKey: cachedKey(config.credentials, "messaging"),
		refreshRejectedKey: true,
		async registration(signal) {
			// Check the route first, so a session that cannot be reached never fetches the registration key.
			const { callbackCommand } = config;
			const listener = callbackCommand
				? { host: "127.0.0.1", port: 0 }
				: await sessionListener(config, { origin: env.A2A_PI_ORIGIN, port: env.A2A_PI_PORT });
			const { value: adminKey } = await config.credentials.get("registration", signal);
			const { registry = config.gateway, teamId, accessGroupId } = config;
			return {
				registryUrl: registry,
				listener,
				teamId,
				accessGroupId,
				adminKey,
				...(callbackCommand && {
					publishListener: (opened) => commandCallback(callbackCommand, { ...opened, accessGroupId }),
				}),
			};
		},
	};
}
