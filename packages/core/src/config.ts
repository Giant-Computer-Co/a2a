import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type CredentialProvider, createProvider } from "./credentials.ts";
import { userPath } from "./files.ts";
import type { OpenBaoAuth } from "./openbao.ts";

export type A2AConfig = {
	/** Origin that serves `/a2a/<agent>/` and `/v1/agents`. */
	gateway: string;
	/** Origin that accepts registrations. Needed only to register. */
	registry?: string;
	/** LiteLLM team granted discovery. Without it, no grant is made. */
	teamId?: string;
	/** Grant through this LiteLLM access group instead of editing the team. */
	accessGroupId?: string;
	/** The gateway runs in Docker on this machine, at 127.0.0.1:4000. */
	localDocker: boolean;
	/** Program that makes this machine's listeners reachable, when only its host can. See `a2a-pi`. */
	callbackCommand?: readonly string[];
	credentials: CredentialProvider;
};

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.A2A_CONFIG ? userPath(env.A2A_CONFIG) : join(homedir(), ".config/a2a/config.json");
}

/** Read the configuration. It names programs to run and servers to trust, so others must not be able to edit it. */
export function loadConfig(path = configPath()): A2AConfig {
	let text: string;
	try {
		const info = statSync(path);
		if (!info.isFile()) throw new Error();
		if (info.mode & 0o022 || ![0, process.getuid?.()].includes(info.uid)) {
			throw new Error(`A2A config must be writable only by you: ${path}`);
		}
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("A2A config")) throw error;
		throw new Error(`No readable A2A config at ${path}`);
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`A2A config is not valid JSON: ${path}`);
	}
	return parseConfig(value);
}

/** Check a configuration. Errors name the setting, never its value. Unknown settings are refused, to catch typos. */
export function parseConfig(value: unknown): A2AConfig {
	const config = object(value, "config");
	const settings = ["gateway", "registry", "teamId", "accessGroupId", "localDocker", "callbackCommand", "credentials"];
	known(config, "config", settings);
	const localDocker = config.localDocker ?? false;
	if (typeof localDocker !== "boolean") fail("localDocker", "true or false");
	if (localDocker && (config.gateway !== undefined || config.registry !== undefined)) {
		throw new Error("A2A config: localDocker sets the gateway and registry; remove them");
	}
	const local = "http://127.0.0.1:4000";
	return {
		gateway: localDocker ? local : bareOrigin(config.gateway, "gateway"),
		registry: localDocker
			? local
			: config.registry === undefined
				? undefined
				: bareOrigin(config.registry, "registry"),
		teamId: optionalText(config.teamId, "teamId"),
		accessGroupId: optionalText(config.accessGroupId, "accessGroupId"),
		localDocker,
		callbackCommand:
			config.callbackCommand === undefined ? undefined : command(config.callbackCommand, "callbackCommand"),
		credentials: credentials(config.credentials),
	};
}

/** An HTTPS origin with a DNS name and no path, credentials or IP address. */
export function bareOrigin(value: unknown, name: string): string {
	const error = new Error(`A2A ${name} must be an HTTPS origin with a DNS name, such as https://a2a.example.com`);
	if (typeof value !== "string" || !URL.canParse(value)) throw error;
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		![url.origin, `${url.origin}/`].includes(value) ||
		!url.hostname.includes(".") ||
		!/[a-z]$/.test(url.hostname) ||
		url.hostname.endsWith(".localhost") ||
		url.hostname.length > 253 ||
		url.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	)
		throw error;
	return url.origin;
}

function credentials(value: unknown): CredentialProvider {
	const settings = object(value, "credentials");
	const keys = ["messagingKey", "registrationKey"];
	const each = <T>(read: (value: unknown, name: string) => T) => ({
		messaging: read(settings.messagingKey, "credentials.messagingKey"),
		registration:
			settings.registrationKey === undefined
				? undefined
				: read(settings.registrationKey, "credentials.registrationKey"),
	});
	switch (settings.provider) {
		case "file":
			known(settings, "credentials", ["provider", ...keys]);
			return createProvider({ provider: "file", ...each(text) });
		case "command":
			known(settings, "credentials", ["provider", ...keys]);
			return createProvider({ provider: "command", ...each(command) });
		case "openbao":
			known(settings, "credentials", ["provider", "address", "auth", ...keys]);
			return createProvider({
				provider: "openbao",
				address: text(settings.address, "credentials.address"),
				auth: openBaoAuth(settings.auth, "credentials.auth"),
				...each((value, name) => {
					const key = object(value, name);
					known(key, name, ["path", "field", "auth"]);
					const path = text(key.path, `${name}.path`);
					if (!/^[\w.-]+(\/[\w.-]+)+$/.test(path) || path.split("/").includes("..")) {
						fail(`${name}.path`, "an API path such as secret/data/a2a");
					}
					return {
						path,
						field: text(key.field, `${name}.field`),
						auth: key.auth === undefined ? undefined : openBaoAuth(key.auth, `${name}.auth`),
					};
				}),
			});
		default:
			return fail("credentials.provider", "file, command or openbao");
	}
}

function openBaoAuth(value: unknown, name: string): OpenBaoAuth {
	const auth = object(value, name);
	const mount = optionalText(auth.mount, `${name}.mount`);
	if (mount !== undefined && !/^[\w-]+$/.test(mount)) fail(`${name}.mount`, "a mount name such as approle");
	const { maxTokenSeconds } = auth;
	if (maxTokenSeconds !== undefined && !(Number.isInteger(maxTokenSeconds) && (maxTokenSeconds as number) > 0)) {
		fail(`${name}.maxTokenSeconds`, "a whole number of seconds");
	}
	const common = {
		mount,
		policy: optionalText(auth.policy, `${name}.policy`),
		maxTokenSeconds: maxTokenSeconds as number | undefined,
	};
	const shared = ["method", "mount", "policy", "maxTokenSeconds"];
	switch (auth.method) {
		case "approle":
			known(auth, name, [...shared, "identityFile"]);
			return { ...common, method: "approle", identityFile: text(auth.identityFile, `${name}.identityFile`) };
		case "jwt":
			known(auth, name, [...shared, "role", "jwtCommand"]);
			return {
				...common,
				method: "jwt",
				role: text(auth.role, `${name}.role`),
				jwtCommand: command(auth.jwtCommand, `${name}.jwtCommand`),
			};
		default:
			return fail(`${name}.method`, "approle or jwt");
	}
}

function fail(name: string, expected: string): never {
	throw new Error(`A2A config: ${name} must be ${expected}`);
}

function object(value: unknown, name: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(name, "an object");
	return value as Record<string, unknown>;
}

function known(value: Record<string, unknown>, name: string, names: readonly string[]) {
	const extra = Object.keys(value).find((key) => !names.includes(key));
	if (extra !== undefined) throw new Error(`A2A config: unknown setting ${extra} in ${name}`);
}

function text(value: unknown, name: string): string {
	return typeof value === "string" && value.trim() ? value : fail(name, "text");
}

function optionalText(value: unknown, name: string): string | undefined {
	return value === undefined ? undefined : text(value, name);
}

function command(value: unknown, name: string): string[] {
	if (!Array.isArray(value) || !value.length || !value.every((part) => typeof part === "string") || !value[0]) {
		return fail(name, 'a list such as ["program", "argument"]');
	}
	return value;
}
