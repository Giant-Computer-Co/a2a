import { homedir } from "node:os";
import { join } from "node:path";
import { consumerOrigin, readPrivateFile, registrationNetwork } from "./network.ts";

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

/** Everything site-specific: addresses, credentials and routing. Implement this to use your own secret store. */
export type Gateway = {
	/** Origin that serves `/a2a/<agent>/` and `/v1/agents`. */
	origin: string;
	/** Called for each request. `rejected` is a key the gateway just refused. */
	messagingKey(signal?: AbortSignal, rejected?: string): string | Promise<string>;
	/** Ask for a new key after HTTP 401. Reads are retried once; messages are never resent. */
	refreshRejectedKey?: boolean;
	registration(signal?: AbortSignal): Promise<RegistrationAccess>;
};

/** Gateway settings from environment variables, with keys in private files. */
export function environmentGateway(env: NodeJS.ProcessEnv = process.env): Gateway {
	const file = (name: string, fallback: string) => env[name] ?? join(homedir(), ".config/a2a", fallback);
	return {
		origin: consumerOrigin(env),
		messagingKey: () => readPrivateFile(file("A2A_KEY_FILE", "key")),
		async registration() {
			const { registryUrl, listener } = await registrationNetwork(env);
			return {
				registryUrl,
				listener,
				teamId: env.A2A_TEAM_ID,
				adminKey: readPrivateFile(file("A2A_ADMIN_KEY_FILE", "admin-key")),
			};
		},
	};
}
