import { randomUUID } from "node:crypto";
import { Role, SendMessageRequest, TaskState, taskStateToJSON } from "@a2a-js/sdk";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";

import { type Envelope, envelopeKey } from "./envelope.ts";

// LiteLLM behind a TLS proxy can advertise http:// for its own https:// origin. Upgrade the scheme; never change hosts.
export function gatewayTarget(base: URL, input: string | URL | Request): URL {
	const target = new URL(input instanceof Request ? input.url : input);
	if (base.protocol === "https:" && target.protocol === "http:" && target.host === base.host) {
		target.protocol = "https:";
	}
	if (target.origin !== base.origin || target.username || target.password || !target.pathname.startsWith("/a2a/")) {
		throw new Error("Unexpected A2A gateway destination");
	}
	return target;
}

export type SendResult = {
	messageId: string;
	text?: string;
	/** The recipient's task, for host code. Do not show it to a model that has no use for it. */
	taskId?: string;
};

/** Calls one registered agent; remembers conversation IDs for follow-ups. Never replays RPCs. */
export function createA2AClient(
	baseUrl: string,
	getKey: (signal?: AbortSignal, rejected?: string) => string | Promise<string>,
	refresh = false,
) {
	const base = new URL(baseUrl);
	if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
		throw new Error("Expected an HTTP gateway URL without credentials");
	}
	const contexts = new Map<string, string>();
	let busy = false;
	async function authenticatedFetch(input: URL | Request, init: RequestInit, signal: AbortSignal) {
		const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
		const key = await getKey(signal);
		headers.set("authorization", `Bearer ${key.trim()}`);
		const response = await fetch(input, { ...init, headers, redirect: "error", signal });
		if (!refresh || response.status !== 401) return response;
		if ((init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() !== "GET") {
			// Refresh for the next call, but do not replay a possibly dispatched RPC.
			try {
				await getKey(signal, key);
			} catch {
				/* Preserve the original HTTP rejection. */
			}
			return response;
		}
		await response.body?.cancel();
		headers.set("authorization", `Bearer ${(await getKey(signal, key)).trim()}`);
		return fetch(input, { ...init, headers, redirect: "error", signal });
	}
	async function connect(agent: string, signal?: AbortSignal) {
		const requestSignal = AbortSignal.any([AbortSignal.timeout(150_000), ...(signal ? [signal] : [])]);
		const fetchImpl: typeof fetch = (input, init) => {
			const target = gatewayTarget(base, input);
			return authenticatedFetch(
				input instanceof Request ? new Request(target, input) : target,
				init ?? {},
				requestSignal,
			);
		};
		return new ClientFactory({
			transports: [new JsonRpcTransportFactory({ fetchImpl })],
			cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
		}).createFromUrl(new URL(`/a2a/${encodeURIComponent(agent)}/`, base).href);
	}
	return {
		async list(signal?: AbortSignal) {
			const response = await authenticatedFetch(
				new URL("/v1/agents", base),
				{},
				AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
			);
			if (!response.ok) throw new Error(`Agent listing returned HTTP ${response.status}`);
			const agents = await response.json();
			if (!Array.isArray(agents)) throw new Error("Expected an agent list");
			// Never expose raw registry records: they can include upstream credentials.
			return agents.map((agent) => ({
				id: agent.agent_id,
				name: agent.agent_name,
				description: agent.agent_card_params?.description ?? "",
				skills: (agent.agent_card_params?.skills ?? []).map(
					(skill: { id: string; name: string; description: string }) => ({
						id: skill.id,
						name: skill.name,
						description: skill.description,
					}),
				),
			}));
		},
		/** Without `wait`, success means the agent accepted the message; `text` is set only if it already answered. */
		async send(
			agent: string,
			text: string,
			options: { wait?: boolean; envelope?: Envelope; signal?: AbortSignal } = {},
		): Promise<SendResult> {
			const wait = options.wait ?? false;
			if (wait && busy) throw new Error("Already waiting for an A2A answer");
			if (!agent.trim() || !text.trim()) throw new Error("Agent and message are required");
			if (wait) busy = true;
			try {
				const client = await connect(agent, options.signal);
				const messageId = randomUUID();
				const result = await client.sendMessage(
					SendMessageRequest.fromJSON({
						message: {
							role: "ROLE_USER",
							messageId,
							contextId: contexts.get(agent),
							parts: [{ text }],
							...(options.envelope ? { metadata: { [envelopeKey]: options.envelope } } : {}),
						},
						configuration: { returnImmediately: !wait },
					}),
				);
				if ("id" in result) {
					contexts.set(agent, result.contextId);
					const state = result.status?.state;
					if (state === TaskState.TASK_STATE_COMPLETED)
						return {
							messageId,
							taskId: result.id,
							text:
								result.status?.message?.parts.map((part) => part.content?.value).join("\n") ?? "Task completed",
						};
					if (!wait && (state === TaskState.TASK_STATE_WORKING || state === TaskState.TASK_STATE_SUBMITTED))
						return { messageId, taskId: result.id };
					throw new Error(
						`Agent did not complete the message: ${state === undefined ? "no state" : taskStateToJSON(state)}`,
					);
				}
				if (
					result.role !== Role.ROLE_AGENT ||
					!result.messageId ||
					!result.contextId ||
					!result.parts.length ||
					result.parts.some((part) => part.content?.$case !== "text")
				) {
					throw new Error("Expected an A2A text Message response");
				}
				contexts.set(agent, result.contextId);
				return { messageId, text: result.parts.map((part) => part.content?.value).join("\n") };
			} finally {
				if (wait) busy = false;
			}
		},
	};
}
