import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, get, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCard, GetTaskRequest, SendMessageRequest, Task, TaskState } from "@a2a-js/sdk";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import {
	AgentEvent,
	DefaultRequestHandler,
	InMemoryTaskStore,
	JsonRpcTransportHandler,
	ServerCallContext,
} from "@a2a-js/sdk/server";
import { liteLLMRegistry } from "@giant-computer/a2a-core";
import { afterAll as after, beforeAll as before, test } from "vitest";
import { type Relay, startRelay } from "../src/relay.ts";

const CALLER_KEY = "messaging-key-for-tests";
const REGISTRAR_KEY = "registration-key-for-tests";
const AGENT_TOKEN = "agent-token-for-tests-0123456789";

type Seen = {
	readonly url: string | undefined;
	readonly authorization: string | undefined;
	readonly traceparent: string | undefined;
	readonly method: string;
};

/** A real A2A 1.0 agent built from the SDK: answers every message with a completed task echoing the text. */
async function startUpstream(token: string) {
	const seen: Seen[] = [];
	const listen = await new Promise<Server>((resolve) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => resolve(server));
	});
	const base = `http://127.0.0.1:${(listen.address() as AddressInfo).port}`;
	const card = AgentCard.fromJSON({
		name: "upstream",
		description: "echo",
		version: "1.0.0",
		supportedInterfaces: [{ url: `${base}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
		capabilities: {},
		defaultInputModes: ["text/plain"],
		defaultOutputModes: ["text/plain"],
		skills: [],
	});
	const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), {
		async execute(context, bus) {
			const text = context.userMessage.parts
				.map((part) => (part.content?.$case === "text" ? part.content.value : ""))
				.join("");
			bus.publish(
				AgentEvent.task(
					Task.fromJSON({
						id: context.taskId,
						contextId: context.contextId,
						status: {
							state: "TASK_STATE_COMPLETED",
							message: {
								messageId: `${context.taskId}-reply`,
								role: "ROLE_AGENT",
								parts: [{ text: `echo: ${text}` }],
							},
						},
					}),
				),
			);
			bus.finished();
		},
		async cancelTask() {},
	});
	const transport = new JsonRpcTransportHandler(handler);
	const body = async (req: IncomingMessage) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks).toString("utf8");
	};
	listen.on("request", async (req, res) => {
		const send = (status: number, value: unknown) =>
			res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
		if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "Unauthorized" });
		if (req.method === "GET" && req.url === "/.well-known/agent-card.json") return send(200, AgentCard.toJSON(card));
		if (req.method !== "POST" || req.url !== "/a2a") return send(404, { error: "Not found" });
		const text = await body(req);
		seen.push({
			url: req.url,
			authorization: req.headers.authorization,
			traceparent: req.headers.traceparent as string | undefined,
			method: JSON.parse(text).method,
		});
		const version = req.headers["a2a-version"];
		send(
			200,
			await transport.handle(
				text,
				new ServerCallContext({ requestedVersion: typeof version === "string" ? version : "" }),
			),
		);
	});
	return { base, seen, close: () => new Promise<void>((resolve) => listen.close(() => resolve())) };
}

let dir: string;
let upstream: Awaited<ReturnType<typeof startUpstream>>;
let relay: Relay;
const registrar = { authorization: `Bearer ${REGISTRAR_KEY}`, "content-type": "application/json" };
const caller = { authorization: `Bearer ${CALLER_KEY}` };

before(async () => {
	dir = await mkdtemp(join(tmpdir(), "demo-relay-"));
	upstream = await startUpstream(AGENT_TOKEN);
	relay = await startRelay({
		publicOrigin: "http://relay.example.test:4100",
		port: 0,
		host: "127.0.0.1",
		registryFile: join(dir, "registry.json"),
		logFile: join(dir, "calls.jsonl"),
		messagingKey: CALLER_KEY,
		registrationKey: REGISTRAR_KEY,
	});
});

after(async () => {
	await relay.close();
	await upstream.close();
	await rm(dir, { recursive: true, force: true });
});

const register = (name: string, url = upstream.base, token = AGENT_TOKEN) =>
	fetch(`${relay.url}/v1/agents`, {
		method: "POST",
		headers: registrar,
		body: JSON.stringify({
			agent_name: name,
			agent_card_params: {
				name,
				description: "echo agent",
				version: "0.1.0",
				url,
				protocolVersion: "1.0",
				skills: [],
			},
			static_headers: { Authorization: `Bearer ${token}` },
		}),
	});

/** The SDK client, as callers build it. */
const client = (agent: string, key = CALLER_KEY) => {
	const fetchImpl: typeof fetch = (input, init) => {
		const headers = new Headers(init?.headers);
		headers.set("authorization", `Bearer ${key}`);
		headers.set("traceparent", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01");
		return fetch(input, { ...init, headers, redirect: "error" });
	};
	return new ClientFactory({
		transports: [new JsonRpcTransportFactory({ fetchImpl })],
		cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
	}).createFromUrl(`${relay.url}/a2a/${encodeURIComponent(agent)}/`);
};

test("an agent registered at the relay is reachable by the SDK client: send, then read the task back", async () => {
	const created = (await (await register("demo-echo")).json()) as { agent_id: string };
	assert.equal(typeof created.agent_id, "string");

	const echo = await client("demo-echo");
	const sent = await echo.sendMessage(
		SendMessageRequest.fromJSON({
			message: { role: "ROLE_USER", messageId: "m-1", parts: [{ text: "hello" }] },
			configuration: { returnImmediately: true },
		}),
	);
	assert.ok("id" in sent, "expected a task");
	const read = await echo.getTask(GetTaskRequest.fromJSON({ id: sent.id }));
	assert.equal(read.status?.state, TaskState.TASK_STATE_COMPLETED);
	const answer = read.status?.message?.parts[0]?.content;
	assert.deepEqual(answer, { $case: "text", value: "echo: hello" });
});

test("the relay swaps credentials: the agent sees its own token, never the messaging key, and the trace header passes through", async () => {
	const before = upstream.seen.length;
	const echo = await client("demo-echo");
	await echo.sendMessage(
		SendMessageRequest.fromJSON({ message: { role: "ROLE_USER", messageId: "m-2", parts: [{ text: "x" }] } }),
	);
	const call = upstream.seen.slice(before).find((seen) => seen.method === "SendMessage");
	assert.ok(call, "the agent received the message");
	assert.equal(call.authorization, `Bearer ${AGENT_TOKEN}`);
	assert.equal(call.url, "/a2a");
	assert.equal(call.traceparent, "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01");
});

test("the card points callers at the relay and declares v1.0 security, not the agent address", async () => {
	const response = await fetch(`${relay.url}/a2a/demo-echo/.well-known/agent-card.json`, { headers: caller });
	const card = (await response.json()) as Record<string, unknown> & {
		supportedInterfaces: { url: string; protocolVersion: string }[];
	};
	const served = JSON.stringify(card);
	assert.equal(card.supportedInterfaces[0].url, `${relay.url}/a2a/demo-echo`);
	assert.equal(card.supportedInterfaces[0].protocolVersion, "1.0");
	// A LAN client must get the published endpoint; never advertise an arbitrary Host header.
	for (const host of ["relay.example.test:4100", "untrusted.test"]) {
		const body = await new Promise<string>((resolve, reject) => {
			get(`${relay.url}/a2a/demo-echo/.well-known/agent-card.json`, { headers: { ...caller, host } }, (res) => {
				let json = "";
				res.on("data", (chunk) => {
					json += chunk;
				});
				res.on("end", () => resolve(json));
			}).on("error", reject);
		});
		const remote = JSON.parse(body) as typeof card;
		assert.equal(
			remote.supportedInterfaces[0].url,
			`${host === "relay.example.test:4100" ? "http://relay.example.test:4100" : relay.url}/a2a/demo-echo`,
		);
	}
	assert.ok(!served.includes(upstream.base), "the agent address must not reach callers");
	assert.ok(!served.includes(AGENT_TOKEN), "the agent token must not reach callers");
	assert.ok("securityRequirements" in card && !("security" in card));
});

test("callers without the messaging key are refused before anything reaches an agent", async () => {
	const before = upstream.seen.length;
	const body = JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "SendMessage",
		params: { message: { role: "ROLE_USER", messageId: "m-3", parts: [{ text: "x" }] } },
	});
	for (const authorization of [undefined, "Bearer wrong", `Bearer ${REGISTRAR_KEY}x`]) {
		const headers: Record<string, string> = {
			"content-type": "application/json",
			...(authorization ? { authorization } : {}),
		};
		assert.equal((await fetch(`${relay.url}/a2a/demo-echo`, { method: "POST", headers, body })).status, 401);
		assert.equal((await fetch(`${relay.url}/a2a/demo-echo/.well-known/agent-card.json`, { headers })).status, 401);
	}
	assert.equal(upstream.seen.length, before);
});

test("the registry API needs the registration key, and the messaging key alone cannot register or delete", async () => {
	assert.equal(
		(
			await fetch(`${relay.url}/v1/agents`, {
				method: "POST",
				headers: { ...caller, "content-type": "application/json" },
				body: "{}",
			})
		).status,
		401,
	);
	const listed = (await (await fetch(`${relay.url}/v1/agents`, { headers: registrar })).json()) as {
		agent_id: string;
	}[];
	assert.equal(
		(await fetch(`${relay.url}/v1/agents/${listed[0].agent_id}`, { method: "DELETE", headers: caller })).status,
		401,
	);
});

test("callers listing agents never see tokens; the registrar sees its own so it can withdraw and re-register", async () => {
	const callerView = await (await fetch(`${relay.url}/v1/agents`, { headers: caller })).text();
	assert.ok(callerView.includes("demo-echo"));
	assert.ok(!callerView.includes(AGENT_TOKEN));
	const registrarView = (await (await fetch(`${relay.url}/v1/agents`, { headers: registrar })).json()) as {
		agent_name: string;
		static_headers?: { Authorization?: string };
	}[];
	assert.equal(
		registrarView.find((agent) => agent.agent_name === "demo-echo")?.static_headers?.Authorization,
		`Bearer ${AGENT_TOKEN}`,
	);
});

test("an unknown agent and an unreachable agent each answer the caller with a JSON-RPC error", async () => {
	const body = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "GetTask", params: { id: "t" } });
	const headers = { ...caller, "content-type": "application/json" };
	const missing = await fetch(`${relay.url}/a2a/demo-nobody`, { method: "POST", headers, body: body(7) });
	assert.equal(missing.status, 404);
	assert.deepEqual(await missing.json(), {
		jsonrpc: "2.0",
		id: 7,
		error: { code: -32001, message: "Agent demo-nobody is not registered" },
	});

	await register("demo-gone", "http://127.0.0.1:9");
	const gone = await fetch(`${relay.url}/a2a/demo-gone`, { method: "POST", headers, body: body(8) });
	assert.equal(gone.status, 502);
	const error = (await gone.json()) as { id: number; error: { code: number } };
	assert.equal(error.id, 8);
	assert.equal(error.error.code, -32603);
});

test("a second registration of a name is refused, and delete is idempotent like the gateway", async () => {
	const conflict = await register("demo-echo", upstream.base, "another-token-0123456789abcdef");
	assert.equal(conflict.status, 409);
	const listed = (await (await fetch(`${relay.url}/v1/agents`, { headers: registrar })).json()) as {
		agent_id: string;
		agent_name: string;
	}[];
	const gone = listed.find((agent) => agent.agent_name === "demo-gone");
	assert.ok(gone);
	assert.equal(
		(await fetch(`${relay.url}/v1/agents/${gone.agent_id}`, { method: "DELETE", headers: registrar })).status,
		200,
	);
	assert.equal(
		(await fetch(`${relay.url}/v1/agents/${gone.agent_id}`, { method: "DELETE", headers: registrar })).status,
		404,
	);
});

test("team grants round-trip in the shape the gateway client reads and writes", async () => {
	const team = "team-1";
	const update = await fetch(`${relay.url}/team/update`, {
		method: "POST",
		headers: registrar,
		body: JSON.stringify({ team_id: team, object_permission: { agents: ["none", "agent-a"] } }),
	});
	assert.equal(update.status, 200);
	const info = await (await fetch(`${relay.url}/team/info?team_id=${team}`, { headers: registrar })).json();
	assert.deepEqual(info, { team_info: { team_id: team, object_permission: { agents: ["none", "agent-a"] } } });
});

test("every forwarded call is logged with caller, agent, method, status and no credentials", async () => {
	const log = await readFile(join(dir, "calls.jsonl"), "utf8");
	const lines = log
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const send = lines.find((line) => line.method === "SendMessage" && line.agent === "demo-echo");
	assert.ok(send);
	assert.equal(send.status, 200);
	assert.equal(typeof send.ms, "number");
	assert.ok(!log.includes(CALLER_KEY) && !log.includes(AGENT_TOKEN) && !log.includes(REGISTRAR_KEY));
});

test("the real gateway registrar publishes, re-publishes and withdraws an agent at the relay", async () => {
	const registry = liteLLMRegistry({
		url: relay.url,
		adminKey: () => REGISTRAR_KEY,
		teamId: "team-1",
		grantLockDirectory: join(dir, "grant-lock"),
	});
	const agent = {
		name: "demo-registrar",
		description: "d",
		listener: "http://198.51.100.20:8801",
		token: "registrar-token-0123456789abcdef",
		skills: [],
	};
	let saved: { id: string; name: string } | undefined;
	const first = await registry.publish(agent, undefined, (value) => {
		saved = value;
	});
	const again = await registry.publish({ ...agent, description: "updated" }, saved, () => {});
	assert.equal(again.id, first.id);
	const unusable = await fetch(`${relay.url}/v1/agents/${first.id}`, {
		method: "PATCH",
		headers: registrar,
		body: JSON.stringify({ agent_card_params: { description: "no address" } }),
	});
	assert.equal(unusable.status, 400);
	const card = (await (
		await fetch(`${relay.url}/a2a/demo-registrar/.well-known/agent-card.json`, { headers: caller })
	).json()) as { name: string; description: string };
	assert.deepEqual([card.name, card.description], ["demo-registrar", "updated"]);
	await registry.withdraw(agent, saved);
	assert.equal(
		(await fetch(`${relay.url}/a2a/demo-registrar/.well-known/agent-card.json`, { headers: caller })).status,
		404,
	);
	const grants = (await (await fetch(`${relay.url}/team/info?team_id=team-1`, { headers: registrar })).json()) as {
		team_info: { object_permission: { agents: string[] } };
	};
	assert.ok(!grants.team_info.object_permission.agents.includes(first.id));
});

test("without files, registrations last only as long as the relay", async () => {
	const options = { messagingKey: CALLER_KEY, registrationKey: REGISTRAR_KEY };
	const agent = { name: "brief", description: "d", listener: upstream.base, token: AGENT_TOKEN, skills: [] };
	for (let run = 0; run < 2; run++) {
		// The second run stands in for a restart after a crash: nothing is left to conflict with.
		const brief = await startRelay(options);
		try {
			await liteLLMRegistry({ url: brief.url, adminKey: () => REGISTRAR_KEY, teamId: "team-1" }).publish(
				agent,
				undefined,
				() => {},
			);
			assert.equal(
				(await fetch(`${brief.url}/a2a/brief/.well-known/agent-card.json`, { headers: caller })).status,
				200,
			);
		} finally {
			await brief.close();
		}
	}
});

test("refuses missing or shared keys, and malformed paths", async () => {
	for (const [messagingKey, registrationKey] of [
		["", "b"],
		["a", ""],
		["same", "same"],
	]) {
		await assert.rejects(startRelay({ messagingKey, registrationKey }), /two different keys/);
	}
	assert.equal((await fetch(`${relay.url}/a2a/%zz`, { method: "POST", headers: caller, body: "{}" })).status, 400);
});
