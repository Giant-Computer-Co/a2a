import type { AgentIdentity } from "./server.ts";

// Serialize grant updates within this process. Multiple registrar processes must
// not update the same team concurrently: LiteLLM exposes no atomic append here.
let grantQueue: Promise<void> = Promise.resolve();

export function grantAgentToTeam(options: {
	gatewayUrl: string;
	adminKey: string;
	teamId: string;
	agentId: string;
	signal?: AbortSignal;
	remove?: boolean;
	accessGroupId?: string;
}): Promise<void> {
	const operation = grantQueue.then(async () => {
		const headers = { authorization: `Bearer ${options.adminKey.trim()}`, "content-type": "application/json" };
		const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...(options.signal ? [options.signal] : [])]);
		const group = options.accessGroupId;
		const groupPath = group && `/v1/access_group/${encodeURIComponent(group)}`;
		const read = async () => {
			const response = await fetch(
				new URL(groupPath || `/team/info?team_id=${encodeURIComponent(options.teamId)}`, options.gatewayUrl),
				{ headers, signal, redirect: "error" },
			);
			if (!response.ok) throw new Error("Could not read team grants");
			const body = (await response.json()) as {
				access_group_id?: unknown;
				assigned_team_ids?: unknown;
				assigned_key_ids?: unknown;
				access_agent_ids?: unknown;
				team_info?: { team_id?: unknown; object_permission?: Record<string, unknown> & { agents?: string[] } };
			};
			if (group) {
				if (
					body.access_group_id !== group ||
					!Array.isArray(body.assigned_team_ids) ||
					body.assigned_team_ids.length !== 1 ||
					body.assigned_team_ids[0] !== options.teamId ||
					!Array.isArray(body.assigned_key_ids) ||
					body.assigned_key_ids.length ||
					!Array.isArray(body.access_agent_ids) ||
					!body.access_agent_ids.every((id: unknown) => typeof id === "string")
				)
					throw new Error("Unexpected access group");
				return { agents: body.access_agent_ids as string[] };
			}
			if (body.team_info?.team_id !== options.teamId) throw new Error("Unexpected team response");
			return body.team_info.object_permission ?? {};
		};
		const permissions = await read();
		const agents: string[] = permissions.agents ?? [];
		if (agents.includes(options.agentId) !== Boolean(options.remove)) return;
		const { object_permission_id: _id, ...existing } = permissions;
		const merged = options.remove
			? agents.filter((id) => id !== options.agentId)
			: [...new Set([...agents, options.agentId])];
		const response = await fetch(new URL(groupPath || "/team/update", options.gatewayUrl), {
			method: group ? "PUT" : "POST",
			headers,
			signal,
			redirect: "error",
			body: JSON.stringify(
				group
					? { access_agent_ids: merged }
					: { team_id: options.teamId, object_permission: { ...existing, agents: merged } },
			),
		});
		if (!response.ok) throw new Error("Team grant update failed");
		const saved = await read();
		if (
			!merged.every((id) => saved.agents?.includes(id)) ||
			(options.remove && saved.agents?.includes(options.agentId))
		)
			throw new Error("Team grant verification failed");
	});
	grantQueue = operation.catch(() => undefined);
	return operation;
}

/** Explicit create-only registration. Never returns raw records containing credentials. */
export async function registerAgent(options: {
	gatewayUrl: string;
	adminKey: string;
	token: string;
	listenerUrl: string;
	card: Record<string, unknown>;
	identity: AgentIdentity;
	signal?: AbortSignal;
	teamId?: string;
	accessGroupId?: string;
}) {
	const listener = new URL(options.listenerUrl);
	if (
		!["http:", "https:"].includes(listener.protocol) ||
		listener.username ||
		listener.password ||
		["localhost", "127.0.0.1", "[::1]", "0.0.0.0", "[::]"].includes(listener.hostname)
	) {
		throw new Error("Registration requires a reachable non-loopback listener address");
	}
	if (
		!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(options.identity.name) ||
		!options.identity.description.trim() ||
		!options.identity.skills.length ||
		new Set(options.identity.skills.map((skill) => skill.id)).size !== options.identity.skills.length
	) {
		throw new Error("Supply an agent name, description and at least one skill with unique IDs");
	}
	const gateway = new URL(options.gatewayUrl);
	if (!["http:", "https:"].includes(gateway.protocol) || gateway.username || gateway.password)
		throw new Error("Invalid gateway URL");
	const headers = { authorization: `Bearer ${options.adminKey.trim()}`, "content-type": "application/json" };
	const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...(options.signal ? [options.signal] : [])]);
	const existing = await fetch(new URL("/v1/agents", gateway), { headers, signal, redirect: "error" });
	if (!existing.ok) throw new Error(`Registry check returned HTTP ${existing.status}`);
	const agents = await existing.json();
	if (!Array.isArray(agents)) throw new Error("Expected an agent list");
	if (agents.some((agent) => agent.agent_name === options.identity.name))
		throw new Error("Agent name already registered; not overwriting");
	const response = await fetch(new URL("/v1/agents", gateway), {
		method: "POST",
		headers,
		signal,
		redirect: "error",
		body: JSON.stringify({
			agent_name: options.identity.name,
			// LiteLLM's registry DTO is not the native card; it normalizes these fields on discovery.
			agent_card_params: {
				...options.identity,
				version: options.card.version,
				url: listener.origin,
				protocolVersion: "1.0",
				preferredTransport: "JSONRPC",
				capabilities: { streaming: false, pushNotifications: false },
				defaultInputModes: ["text/plain"],
				defaultOutputModes: ["text/plain"],
				securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
				security: [{ bearer: [] }],
			},
			static_headers: { Authorization: `Bearer ${options.token}` },
		}),
	});
	if (!response.ok) throw new Error(`Registration returned HTTP ${response.status}; inspect registry before retrying`);
	const agent = (await response.json()) as { agent_id?: unknown };
	if (typeof agent.agent_id !== "string")
		throw new Error("Registration result unclear; inspect registry before retrying");
	const result = { id: agent.agent_id as string, name: options.identity.name };
	if (!options.teamId) return result;
	try {
		await grantAgentToTeam({ ...options, agentId: result.id, teamId: options.teamId });
		return { ...result, discovery: "granted", teamId: options.teamId };
	} catch {
		// The agent already exists: keep its card published and never blindly create it again.
		return {
			...result,
			discovery: "pending",
			teamId: options.teamId,
			warning: "Agent registered, but team discovery grant failed. Repair the team grant; do not register again.",
		};
	}
}
