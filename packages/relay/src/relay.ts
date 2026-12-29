// The part of the LiteLLM gateway that A2A agents use, and nothing else. Agents register their listener here; callers
// reach them at /a2a/<name> with the messaging key, and the relay forwards each JSON-RPC body unchanged with the
// agent's own token. See README.md.
import { timingSafeEqual } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AgentCard } from "@a2a-js/sdk";
import { type AgentRecord, openRegistry, type Registry } from "./registry.ts";

export type RelayOptions = {
	/** Default 0: any free port. */
	readonly port?: number;
	/** Default loopback. */
	readonly host?: string;
	/** Origin that callers on other machines use. */
	readonly publicOrigin?: string;
	/** Private file that keeps registrations across restarts. Omit when agents live only as long as the relay. */
	readonly registryFile?: string;
	/** JSON lines of forwarded calls: caller-visible metadata only, never credentials or bodies. Omit for no log. */
	readonly logFile?: string;
	/** Callers present this to list agents and message any of them. */
	readonly messagingKey: string;
	/** Registration and grants need this. */
	readonly registrationKey: string;
	readonly forwardTimeoutMs?: number;
	/** Named relay instance, echoed by /health when set. */
	readonly instance?: string;
};

export type Relay = { readonly url: string; close(): Promise<void> };

const BODY_LIMIT = 32_768;
const FORWARDED_HEADERS = ["a2a-version", "a2a-extensions", "traceparent", "tracestate"] as const;

class TooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > BODY_LIMIT) throw new TooLarge();
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

const json = (res: ServerResponse, status: number, value: unknown) =>
	res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

/** The JSON-RPC id and method of a body, when it parses; the relay reads nothing else. */
function envelope(body: string): { id: unknown; method: string | undefined } {
	try {
		const parsed: unknown = JSON.parse(body);
		if (typeof parsed !== "object" || parsed === null) return { id: null, method: undefined };
		const { id, method } = parsed as { id?: unknown; method?: unknown };
		return { id: id ?? null, method: typeof method === "string" ? method : undefined };
	} catch {
		return { id: null, method: undefined };
	}
}

const rpcError = (res: ServerResponse, status: number, id: unknown, code: number, message: string) =>
	json(res, status, { jsonrpc: "2.0", id, error: { code, message } });

/** The agent's registered listener, where its native A2A endpoint is `/a2a`. */
const upstream = (agent: AgentRecord) => `${agent.agent_card_params.url.replace(/\/+$/, "")}/a2a`;

/** Registration fields shown to callers: the card fields, without the agent's token. */
const listed = ({ static_headers: _token, ...agent }: AgentRecord) => agent;

/** An A2A v1.0 card that names the relay as the agent's only interface. */
function servedCard(agent: AgentRecord, url: string) {
	// The SDK drops the registration-only fields, including the agent's address.
	return AgentCard.toJSON(
		AgentCard.fromJSON({
			capabilities: {},
			defaultInputModes: ["text/plain"],
			defaultOutputModes: ["text/plain"],
			skills: [],
			...agent.agent_card_params,
			name: agent.agent_name,
			supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
			securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
			securityRequirements: [{ schemes: { bearer: { list: [] } } }],
		}),
	);
}

function keyCheck(key: string) {
	const expected = Buffer.from(`Bearer ${key}`);
	return (req: IncomingMessage) => {
		const supplied = Buffer.from(req.headers.authorization ?? "");
		return supplied.length === expected.length && timingSafeEqual(supplied, expected);
	};
}

function isCard(value: unknown): value is AgentRecord["agent_card_params"] {
	const url = (value as { url?: unknown } | null | undefined)?.url;
	return typeof value === "object" && typeof url === "string" && URL.canParse(url);
}

function isNewAgent(value: unknown): value is Parameters<Registry["add"]>[0] {
	if (typeof value !== "object" || value === null) return false;
	const { agent_name: name, agent_card_params: card, static_headers: headers } = value as Record<string, unknown>;
	return (
		typeof name === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(name) &&
		isCard(card) &&
		typeof headers === "object" &&
		headers !== null &&
		typeof (headers as { Authorization?: unknown }).Authorization === "string"
	);
}

export async function startRelay(options: RelayOptions): Promise<Relay> {
	const published = options.publicOrigin ? new URL(options.publicOrigin) : undefined;
	// An empty key would accept `Bearer `, and one key for both would let any caller register agents.
	if (!options.messagingKey || !options.registrationKey || options.messagingKey === options.registrationKey) {
		throw new Error("Expected two different keys");
	}
	const registry = await openRegistry(options.registryFile);
	const isCaller = keyCheck(options.messagingKey);
	const isRegistrar = keyCheck(options.registrationKey);
	const timeout = options.forwardTimeoutMs ?? 30_000;
	const host = options.host ?? "127.0.0.1";
	let base = "";

	const { logFile } = options;
	const log = (entry: Record<string, unknown>) =>
		logFile &&
		appendFile(logFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 }).catch(
			() => {},
		);

	async function forward(req: IncomingMessage, res: ServerResponse, agentName: string) {
		const body = await readBody(req);
		const { id, method } = envelope(body);
		const agent = registry.byName(agentName);
		if (!agent) return rpcError(res, 404, id, -32001, `Agent ${agentName} is not registered`);
		const started = Date.now();
		const headers: Record<string, string> = { "content-type": "application/json", ...agent.static_headers };
		for (const name of FORWARDED_HEADERS) {
			const value = req.headers[name];
			if (typeof value === "string") headers[name] = value;
		}
		try {
			const response = await fetch(upstream(agent), {
				method: "POST",
				headers,
				body,
				redirect: "error",
				signal: AbortSignal.timeout(timeout),
			});
			const text = await response.text();
			void log({ agent: agentName, method, status: response.status, ms: Date.now() - started });
			res.writeHead(response.status, {
				"content-type": response.headers.get("content-type") ?? "application/json",
			}).end(text);
		} catch (error) {
			void log({ agent: agentName, method, status: 502, ms: Date.now() - started, error: (error as Error).name });
			rpcError(res, 502, id, -32603, `Agent ${agentName} is unreachable`);
		}
	}

	async function route(req: IncomingMessage, res: ServerResponse) {
		const url = new URL(req.url ?? "/", "http://relay");
		const path = url.pathname;
		if (req.method === "GET" && path === "/health") {
			return json(
				res,
				200,
				options.instance ? { status: "ok", instance: options.instance, pid: process.pid } : { status: "ok" },
			);
		}

		const a2a = /^\/a2a\/([^/]+)(\/.*)?$/.exec(path);
		if (a2a) {
			if (!isCaller(req)) return json(res, 401, { error: "Unauthorized" });
			const name = decodeURIComponent(a2a[1]);
			const rest = a2a[2] ?? "";
			if (req.method === "GET" && rest === "/.well-known/agent-card.json") {
				const agent = registry.byName(name);
				// LAN callers use the configured address; never reflect an arbitrary Host into a card.
				const origin = published && req.headers.host === published.host ? published.origin : base;
				return agent
					? json(res, 200, servedCard(agent, `${origin}/a2a/${encodeURIComponent(name)}`))
					: json(res, 404, { error: "Not found" });
			}
			if (req.method === "POST" && (rest === "" || rest === "/")) return forward(req, res, name);
			return json(res, 404, { error: "Not found" });
		}

		if (path === "/v1/agents" && req.method === "GET") {
			// The registrar matches its own row by token before re-registering or withdrawing; callers never see tokens.
			if (isRegistrar(req)) return json(res, 200, registry.list());
			if (!isCaller(req)) return json(res, 401, { error: "Unauthorized" });
			return json(res, 200, registry.list().map(listed));
		}
		if (!isRegistrar(req)) return json(res, 401, { error: "Unauthorized" });

		if (path === "/v1/agents" && req.method === "POST") {
			const input: unknown = JSON.parse(await readBody(req));
			if (!isNewAgent(input))
				return json(res, 400, {
					error: "Expected agent_name, agent_card_params.url and static_headers.Authorization",
				});
			if (registry.byName(input.agent_name))
				return json(res, 409, { error: `${input.agent_name} is already registered` });
			return json(res, 200, listed(await registry.add(input)));
		}
		const one = /^\/v1\/agents\/([^/]+)$/.exec(path);
		if (one && req.method === "PATCH") {
			const card = (JSON.parse(await readBody(req)) as { agent_card_params?: unknown } | null)?.agent_card_params;
			if (!isCard(card)) return json(res, 400, { error: "Expected agent_card_params.url" });
			const updated = await registry.update(decodeURIComponent(one[1]), card);
			return updated ? json(res, 200, listed(updated)) : json(res, 404, { error: "Not found" });
		}
		if (one && req.method === "DELETE") {
			return (await registry.remove(decodeURIComponent(one[1])))
				? json(res, 200, { deleted: true })
				: json(res, 404, { error: "Not found" });
		}
		if (path === "/team/info" && req.method === "GET") {
			const team = url.searchParams.get("team_id") ?? "";
			return json(res, 200, { team_info: { team_id: team, object_permission: { agents: registry.grants() } } });
		}
		if (path === "/team/update" && req.method === "POST") {
			const input = JSON.parse(await readBody(req)) as { object_permission?: { agents?: unknown } };
			const agents = input.object_permission?.agents;
			if (!Array.isArray(agents) || agents.some((agent) => typeof agent !== "string"))
				return json(res, 400, { error: "Expected object_permission.agents" });
			await registry.setGrants(agents);
			return json(res, 200, { updated: true });
		}
		return json(res, 404, { error: "Not found" });
	}

	const server = createServer((req, res) => {
		route(req, res).catch((error: unknown) => {
			if (res.headersSent) return res.destroy();
			if (error instanceof TooLarge) return json(res, 413, { error: "Request too large" });
			if (error instanceof SyntaxError) return json(res, 400, { error: "Invalid JSON" });
			if (error instanceof URIError) return json(res, 400, { error: "Invalid path" });
			json(res, 500, { error: "Relay error" });
		});
	});
	server.requestTimeout = timeout + 5_000;
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(options.port ?? 0, host, resolve));
	const { port } = server.address() as AddressInfo;
	// Wildcard listeners advertise loopback: 0.0.0.0 -> 127.0.0.1, :: -> ::1.
	const listen = { "0.0.0.0": "127.0.0.1", "::": "::1" }[host] ?? host;
	base = `http://${listen.includes(":") && !listen.startsWith("[") ? `[${listen}]` : listen}:${port}`;
	return { url: base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
