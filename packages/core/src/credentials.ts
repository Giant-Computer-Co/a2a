import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readPrivateFile } from "./files.ts";
import { openBaoProvider } from "./openbao.ts";

/** `messaging` lists and calls agents. `registration` adds and removes them. */
export type KeyPurpose = "messaging" | "registration";

export type Credential = {
	value: string;
	/** Milliseconds since the epoch, when the provider knows it. */
	expiresAt?: number;
};

/** Fetches a current key each time it is asked. Add a provider by implementing this. */
export type CredentialProvider = { get(purpose: KeyPurpose, signal?: AbortSignal): Promise<Credential> };

/** Returns a key; pass the one the gateway just refused to have it replaced. */
export type KeySource = (signal?: AbortSignal, rejected?: string) => Promise<string>;

/** Keys that are safe to put in an HTTP header. */
export function checkKey(value: unknown): string {
	if (typeof value !== "string" || !/^[!-~]{1,8192}$/.test(value)) throw new Error("Invalid key");
	return value;
}

/** Keys in private files. */
export function fileProvider(paths: Partial<Record<KeyPurpose, string>>): CredentialProvider {
	return {
		async get(purpose) {
			return { value: checkKey(await readPrivateFile(required(paths[purpose], purpose))) };
		},
	};
}

/** Keys printed by a program, given as an argument list. No shell is involved. */
export function commandProvider(commands: Partial<Record<KeyPurpose, readonly string[]>>): CredentialProvider {
	return {
		async get(purpose, signal) {
			const command = required(commands[purpose], purpose);
			try {
				return { value: checkKey(await run(command, signal)) };
			} catch {
				// The error could contain the program's output.
				throw new Error(`The ${purpose} key command failed: ${command[0]}`);
			}
		},
	};
}

/** Run a program and return its trimmed output. Allows time for an unlock prompt. */
export async function run([program, ...args]: readonly string[], signal?: AbortSignal): Promise<string> {
	const { stdout } = await promisify(execFile)(program, args, { signal, timeout: 30_000, maxBuffer: 16_384 });
	return stdout.trim();
}

function required<T>(value: T | undefined, purpose: KeyPurpose): T {
	if (value === undefined) throw new Error(`No ${purpose} key is configured`);
	return value;
}

/** The provider named in a parsed configuration. */
export function createProvider(
	settings:
		| ({ provider: "file" } & Parameters<typeof fileProvider>[0])
		| ({ provider: "command" } & Parameters<typeof commandProvider>[0])
		| ({ provider: "openbao" } & Parameters<typeof openBaoProvider>[0]),
): CredentialProvider {
	switch (settings.provider) {
		case "file":
			return fileProvider(settings);
		case "command":
			return commandProvider(settings);
		case "openbao":
			return openBaoProvider(settings);
	}
}

/** Keep a key in memory until it expires, at most `ttlMs`. A refused old key cannot clear a newer one. */
export function cachedKey(
	provider: CredentialProvider,
	purpose: KeyPurpose,
	{ ttlMs = 5 * 60_000, now = Date.now } = {},
): KeySource {
	let cached: { value: string; until: number } | undefined;
	return async (signal, rejected) => {
		signal?.throwIfAborted();
		if (cached?.value === rejected) cached = undefined;
		if (cached && cached.until > now()) return cached.value;
		const { value, expiresAt = Number.POSITIVE_INFINITY } = await provider.get(purpose, signal);
		cached = { value, until: Math.min(now() + ttlMs, expiresAt) };
		return value;
	};
}
