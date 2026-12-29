// Optional LiteLLM integration: task forwarding to the listener, and registration in LiteLLM's A2A registry.
import { mkdir, rmdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { LegacyJsonRpcTransportHandler } from "@a2a-js/sdk/compat/v0_3/server";
import { type A2ARequestHandler, JsonRpcTransportHandler, type ServerCallContext } from "@a2a-js/sdk/server";

/** A JSON-RPC transport for one POST path: the request body in, the JSON-RPC response out. */
export type A2ATransport = (
	body: string,
	context: ServerCallContext,
) => Promise<object | AsyncGenerator<unknown, void, undefined>>;

/**
 * Transport for LiteLLM's task forwarding to POST `/`, mounted with
 * `extraRoutes: { "/": liteLLMTaskHandler(handler) }`. Remove once native task operations pass through the deployed
 * gateway: https://github.com/BerriAI/litellm/pull/44769
 */
export function liteLLMTaskHandler(handler: A2ARequestHandler): A2ATransport {
	const native = new JsonRpcTransportHandler(handler);
	const legacy = new LegacyJsonRpcTransportHandler(handler);
	return async (body, context) => {
		let request: { method?: unknown };
		try {
			request = JSON.parse(body);
		} catch {
			return native.handle(body, context);
		}
		// tasks/list is LiteLLM's alias for native ListTasks, not an A2A v0.3 method; the SDK handles the v0.3 ones.
		if (request?.method === "tasks/list") return native.handle({ ...request, method: "ListTasks" }, context);
		if (request?.method === "tasks/get" || request?.method === "tasks/cancel") return legacy.handle(request, context);
		return native.handle(body, context);
	};
}

/** The gateway, the operator's administrative key, and the team granted discovery. */
export type LiteLLMConfig = {
	readonly url: string;
	/** Reads LiteLLM's administrative key; keep it outside the agent's reach. */
	readonly adminKey: (signal?: AbortSignal) => string | Promise<string>;
	/** Team granted discovery. Without it, registrations are made without a grant. */
	readonly teamId?: string;
	/** Grant through this access group, assigned only to `teamId`, instead of editing the team. */
	readonly accessGroupId?: string;
	/** Directory created as a lock while grants are rewritten, to coordinate separate processes. */
	readonly grantLockDirectory?: string;
	/** How long to wait before checking that another process has not overwritten a new grant. Default 1000 ms. */
	readonly settleMs?: number;
};

/** The agent to register: its listener's base URL, which LiteLLM forwards to, and the listener token. */
export type LiteLLMAgent = {
	readonly name: string;
	readonly description: string;
	readonly version?: string;
	readonly listener: string;
	readonly token: string;
	readonly skills: readonly { id: string; name: string; description: string; tags: string[] }[];
};

/** A registration this agent owns, as persisted by the operator. */
export type LiteLLMRegistration = { readonly id: string; readonly name: string };

/** Registration and grant operations against one LiteLLM gateway. */
export type LiteLLMRegistry = {
	/**
	 * Create or adopt the registration, updating a changed description or skills, persist ownership, then grant
	 * discovery. A grant failure leaves the registration
	 * owned for a retry, never a second create.
	 */
	publish(
		agent: LiteLLMAgent,
		saved: LiteLLMRegistration | undefined,
		persist: (registration: LiteLLMRegistration) => void | Promise<void>,
		signal?: AbortSignal,
	): Promise<LiteLLMRegistration>;
	/** Remove this agent's own registration and grant; refuses records it does not own. */
	withdraw(agent: LiteLLMAgent, saved: LiteLLMRegistration | undefined, signal?: AbortSignal): Promise<void>;
	/**
	 * Remove a registration and its grant by ID, without checking ownership. For an operator cleaning up after an agent
	 * that was killed and whose token is gone. Already removed is success.
	 */
	remove(id: string, signal?: AbortSignal): Promise<void>;
	/**
	 * Close the team if it is open: a missing or empty agents list, which LiteLLM reads as every agent, becomes
	 * `["none"]`. Call at startup, and before putting a key into the team; `publish` and `withdraw` already do it.
	 */
	ensureClosed(): Promise<void>;
};

// Gateway responses, as far as this module reads them.
type AgentRow = {
	agent_id: string;
	agent_name: string;
	agent_card_params?: { url?: string; description?: unknown; skills?: unknown };
	static_headers?: { Authorization?: string };
};
type AccessGroup = {
	access_group_id?: unknown;
	assigned_team_ids?: unknown;
	assigned_key_ids?: unknown;
	access_agent_ids?: unknown;
};
type TeamInfo = {
	team_info?: { team_id?: string; object_permission?: Record<string, unknown> & { agents?: unknown } };
};

// Grant updates within this process run one at a time: LiteLLM has no atomic append.
let grantQueue: Promise<void> = Promise.resolve();

const agentName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

/**
 * Publish an agent in the LiteLLM A2A registry and grant a team discovery access. Uses LiteLLM's administrative key:
 * run it from operator code, never from a model-callable tool. Separate processes updating one team's grants must
 * share a lock directory or run one at a time.
 */
export function liteLLMRegistry(config: LiteLLMConfig): LiteLLMRegistry {
	const url = new URL(config.url);
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
		throw new Error("gateway_configuration");
	}
	const { teamId, accessGroupId } = config;
	if (accessGroupId && !teamId) throw new Error("gateway_configuration");

	const request = async (
		path: string,
		{ method = "GET", body, signal }: { method?: string; body?: unknown; signal?: AbortSignal } = {},
	): Promise<unknown> => {
		const deadline = AbortSignal.timeout(20_000);
		const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const key = (await config.adminKey(stop)).trim();
		const response = await fetch(new URL(path, url), {
			method,
			body: body === undefined ? undefined : JSON.stringify(body),
			// Registration sends the listener token in the body; a redirect could deliver it elsewhere.
			redirect: "error",
			signal: stop,
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
		});
		if (response.status === 404 && method === "DELETE") return null;
		if (!response.ok) throw new Error("gateway_unavailable");
		return response.status === 204 ? null : response.json();
	};

	const list = async (signal?: AbortSignal): Promise<AgentRow[]> => {
		const rows = await request("/v1/agents", { signal });
		if (!Array.isArray(rows)) throw new Error("gateway_registry_invalid");
		return rows;
	};

	// LiteLLM reads a team's missing or empty agents list as "every agent", so an empty grant is written as this
	// sentinel, which names no agent, and a saved team list must never be empty.
	const NONE = "none";
	const groupPath = accessGroupId && `/v1/access_group/${encodeURIComponent(accessGroupId)}`;
	const strings = (value: unknown): value is string[] =>
		Array.isArray(value) && value.every((item) => typeof item === "string");

	const readGrants = async (signal?: AbortSignal) => {
		if (groupPath) {
			const group = (await request(groupPath, { signal })) as AccessGroup;
			// Refuse a group that would grant anyone but this team.
			if (
				group.access_group_id !== accessGroupId ||
				!strings(group.assigned_team_ids) ||
				group.assigned_team_ids.length !== 1 ||
				group.assigned_team_ids[0] !== teamId ||
				!strings(group.assigned_key_ids) ||
				group.assigned_key_ids.length > 0 ||
				!strings(group.access_agent_ids)
			) {
				throw new Error("gateway_access_group_invalid");
			}
			return { permissions: {}, agents: group.access_agent_ids, open: false };
		}
		const info = (await request(`/team/info?team_id=${encodeURIComponent(teamId!)}`, { signal })) as TeamInfo;
		if (info.team_info?.team_id !== teamId) throw new Error("gateway_team_invalid");
		const permissions = info.team_info?.object_permission ?? {};
		const agents = permissions.agents ?? [];
		if (!strings(agents)) throw new Error("gateway_team_invalid");
		return { permissions, agents: agents.filter((agent) => agent !== NONE), open: agents.length === 0 };
	};

	const writeGrants = (agents: string[], permissions: Record<string, unknown>, signal?: AbortSignal) => {
		if (groupPath) return request(groupPath, { method: "PUT", body: { access_agent_ids: agents }, signal });
		const { object_permission_id: _id, ...other } = permissions;
		const written = agents.length > 0 ? agents : [NONE];
		const body = { team_id: teamId, object_permission: { ...other, agents: written } };
		return request("/team/update", { method: "POST", body, signal });
	};

	// LiteLLM replaces the whole grant list, so read, modify, write and verify, one at a time in this process.
	// `id` undefined changes no agent and only closes an open team. False means the list then lacked the change.
	const tryGrant = (id: string | undefined, granted: boolean, signal?: AbortSignal): Promise<boolean> => {
		const update = grantQueue.then(() =>
			locked(async () => {
				const { permissions, agents: existing, open } = await readGrants(signal);
				// An open team is always rewritten, even when the grant is already as asked.
				if (!open && (id === undefined || existing.includes(id) === granted)) return true;
				const agents =
					id === undefined || existing.includes(id) === granted
						? existing
						: granted
							? [...existing, id]
							: existing.filter((agent) => agent !== id);
				await writeGrants(agents, permissions, signal);
				const saved = await readGrants(signal);
				return (
					!saved.open &&
					agents.every((agent) => saved.agents.includes(agent)) &&
					(id === undefined || granted || !saved.agents.includes(id))
				);
			}),
		);
		grantQueue = update.then(
			() => undefined,
			() => undefined,
		);
		return update;
	};

	// Another process may write a list it read before our change. Waiting a varying time stops two from colliding again.
	const settle = (signal?: AbortSignal) =>
		delay((config.settleMs ?? 1_000) * (1 + Math.random()), undefined, { signal });

	const setGrant = async (id: string | undefined, granted: boolean, signal?: AbortSignal): Promise<void> => {
		if (!teamId) return;
		for (let attempt = 1; !(await tryGrant(id, granted, signal)); attempt++) {
			if (attempt === 5) throw new Error("gateway_grant_failed");
			await settle(signal);
		}
	};

	/** Grant, then check once other writers have had time to finish: without it the agent is listed but unreachable. */
	const grant = async (id: string, signal?: AbortSignal): Promise<void> => {
		if (!teamId) return;
		for (let attempt = 1; attempt <= 5; attempt++) {
			const { agents, open } = await readGrants(signal);
			if (!open && agents.includes(id)) return;
			await setGrant(id, true, signal);
			await settle(signal);
		}
		const { agents, open } = await readGrants(signal);
		if (open || !agents.includes(id)) throw new Error("gateway_grant_failed");
	};

	const locked = async <T>(change: () => Promise<T>): Promise<T> => {
		const directory = config.grantLockDirectory;
		if (!directory) return change();
		try {
			await mkdir(directory, { mode: 0o700 });
		} catch {
			throw new Error("gateway_grant_locked");
		}
		try {
			return await change();
		} finally {
			await rmdir(directory);
		}
	};

	// Ours only if the name, upstream URL and private listener token all match.
	const base = (agent: LiteLLMAgent) => agent.listener.replace(/\/$/, "");
	const owns = (row: AgentRow, agent: LiteLLMAgent) =>
		row.agent_name === agent.name &&
		row.agent_card_params?.url === base(agent) &&
		row.static_headers?.Authorization === `Bearer ${agent.token}`;

	const remove = async (id: string, signal?: AbortSignal) => {
		// Revoke first: once the row is gone, a retry without a saved ID can no longer find this grant.
		await setGrant(id, false, signal);
		await request(`/v1/agents/${encodeURIComponent(id)}`, { method: "DELETE", signal });
	};

	return {
		ensureClosed: () => setGrant(undefined, false),
		remove,

		async publish(agent, saved, persist, signal) {
			if (!reachableListener(new URL(agent.listener), url)) throw new Error("gateway_listener_invalid");
			if (
				!agentName.test(agent.name) ||
				!agent.description.trim() ||
				new Set(agent.skills.map((skill) => skill.id)).size !== agent.skills.length
			) {
				throw new Error("gateway_agent_invalid");
			}
			const rows = await list(signal);
			const sameName = rows.filter((row) => row.agent_name === agent.name);
			let registration: LiteLLMRegistration;
			if (sameName.length > 0) {
				if (sameName.length !== 1 || !owns(sameName[0], agent) || (saved && saved.id !== sameName[0].agent_id)) {
					throw new Error("gateway_name_conflict");
				}
				const [{ agent_id: id, agent_card_params: card }] = sameName;
				const { description, skills } = agent;
				if (card?.description !== description || !isDeepStrictEqual(card.skills, skills)) {
					const body = { agent_card_params: { ...card, description, skills } };
					await request(`/v1/agents/${encodeURIComponent(id)}`, { method: "PATCH", signal, body });
				}
				registration = { id, name: agent.name };
			} else {
				if (saved && rows.some((row) => row.agent_id === saved.id)) throw new Error("gateway_ownership_conflict");
				const created = (await request("/v1/agents", {
					method: "POST",
					signal,
					body: {
						agent_name: agent.name,
						// LiteLLM's registry DTO, not the native Agent Card the listener serves.
						agent_card_params: {
							name: agent.name,
							description: agent.description,
							version: agent.version ?? "0.1.0",
							url: base(agent),
							protocolVersion: "1.0",
							preferredTransport: "JSONRPC",
							capabilities: { streaming: false, pushNotifications: false },
							skills: agent.skills,
							defaultInputModes: ["text/plain"],
							defaultOutputModes: ["text/plain"],
							securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
							security: [{ bearer: [] }],
						},
						static_headers: { Authorization: `Bearer ${agent.token}` },
					},
				})) as { agent_id?: unknown } | null;
				if (typeof created?.agent_id !== "string") throw new Error("gateway_registration_uncertain");
				registration = { id: created.agent_id, name: agent.name };
			}
			await persist(registration);
			await grant(registration.id, signal);
			return registration;
		},

		async withdraw(agent, saved, signal) {
			const rows = await list(signal);
			const candidates = rows.filter((row) => row.agent_name === agent.name || row.agent_id === saved?.id);
			if (candidates.some((row) => !owns(row, agent))) throw new Error("gateway_ownership_conflict");
			for (const row of candidates) await remove(row.agent_id, signal);
			if (candidates.length === 0 && saved) await setGrant(saved.id, false, signal);
		},
	};
}

/** Whether the gateway can forward to a listener. Loopback works only when the gateway is on the same machine. */
export function reachableListener(listener: URL, gateway: URL): boolean {
	const loopback = (host: string) => host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
	return (
		["http:", "https:"].includes(listener.protocol) &&
		!listener.username &&
		!listener.password &&
		!["", "0.0.0.0", "[::]"].includes(listener.hostname) &&
		(!loopback(listener.hostname) || loopback(gateway.hostname))
	);
}
