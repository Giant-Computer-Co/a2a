import { type CredentialProvider, checkKey, type KeyPurpose, run } from "./credentials.ts";
import { readPrivateFile } from "./files.ts";

type TokenLimits = {
	/** Refuse the login unless its token has exactly this policy. */
	policy?: string;
	/** Refuse the login if its token lasts longer than this. */
	maxTokenSeconds?: number;
};

export type OpenBaoAuth = TokenLimits &
	(
		| {
				method: "approle";
				/** Where the method is mounted. Default `approle`. */
				mount?: string;
				/** Private JSON file with `role_id` and `secret_id`. */
				identityFile: string;
		  }
		| {
				method: "jwt";
				/** Where the method is mounted. Default `jwt`. */
				mount?: string;
				role: string;
				/** Program that prints a JWT, as an argument list. */
				jwtCommand: readonly string[];
		  }
	);

type OpenBaoKey = {
	/** API path of a KV version 2 secret, including `data`: `secret/data/a2a`. */
	path: string;
	field: string;
	/** Log in differently for this key. */
	auth?: OpenBaoAuth;
};

export type OpenBaoOptions = {
	/** HTTPS origin. Plain HTTP is allowed only on loopback. */
	address: string;
	auth: OpenBaoAuth;
} & Partial<Record<KeyPurpose, OpenBaoKey>>;

/** Keys in OpenBao, or a compatible Vault server. Logs in for each read and keeps no token. */
export function openBaoProvider(options: OpenBaoOptions, fetcher: typeof fetch = fetch): CredentialProvider {
	const address = new URL(options.address);
	const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(address.hostname);
	if (address.protocol !== "https:" && !(address.protocol === "http:" && loopback)) {
		throw new Error("OpenBao address must use HTTPS");
	}

	return {
		async get(purpose, signal) {
			const key = options[purpose];
			if (!key) throw new Error(`No ${purpose} key is configured`);
			const auth = key.auth ?? options.auth;
			const deadline = AbortSignal.timeout(30_000);
			const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
			let stage = "OpenBao identity";
			try {
				if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error();
				const credentials = await identity(auth, stop);
				stage = "OpenBao login";
				const login = await request(`auth/${auth.mount ?? auth.method}/login`, stop, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(credentials),
				});
				checkToken(login.auth, auth);
				stage = `OpenBao secret for the ${purpose} key`;
				const secret = await request(key.path, stop, {
					headers: { authorization: `Bearer ${checkKey(login.auth.client_token)}` },
				});
				return { value: checkKey(secret.data.data[key.field]) };
			} catch {
				// Server errors and parser excerpts can contain credentials. Report only where it failed.
				throw new Error(`Could not get the ${purpose} key: check the ${stage}`);
			}
		},
	};

	async function request(path: string, signal: AbortSignal, init: RequestInit) {
		const response = await fetcher(new URL(`/v1/${path}`, address), {
			...init,
			redirect: "error",
			credentials: "omit",
			signal,
		});
		if (response.status !== 200 || !response.body) {
			await response.body?.cancel();
			throw new Error();
		}
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of response.body) {
			size += chunk.length;
			if (size > 65_536) throw new Error();
			chunks.push(chunk);
		}
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	}
}

async function identity(auth: OpenBaoAuth, signal: AbortSignal) {
	if (auth.method === "jwt") return { role: auth.role, jwt: checkKey(await run(auth.jwtCommand, signal)) };
	const { role_id, secret_id } = JSON.parse(await readPrivateFile(auth.identityFile));
	return { role_id: checkKey(role_id), secret_id: checkKey(secret_id) };
}

function checkToken(token: { policies?: unknown; lease_duration?: unknown }, { policy, maxTokenSeconds }: TokenLimits) {
	if (policy !== undefined) {
		const { policies } = token;
		if (!Array.isArray(policies) || policies.length !== 1 || policies[0] !== policy) throw new Error();
	}
	if (maxTokenSeconds !== undefined) {
		// Zero means the token never expires.
		const seconds = token.lease_duration;
		if (!Number.isInteger(seconds) || (seconds as number) < 1 || (seconds as number) > maxTokenSeconds)
			throw new Error();
	}
}
