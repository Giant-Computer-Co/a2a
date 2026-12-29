// LiteLLM registration against a local stand-in for its registry and team endpoints.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	type LiteLLMAgent,
	type LiteLLMConfig,
	type LiteLLMRegistration,
	type LiteLLMRegistry,
	liteLLMRegistry,
} from "../src/index.ts";

type Row = Record<string, unknown> & { agent_id: string };
type Route = (req: IncomingMessage, res: ServerResponse, body: string) => void;

const agent: LiteLLMAgent = {
	name: "test-agent",
	description: "Test agent",
	listener: "http://agent.example:8766/",
	token: "private-listener-token",
	skills: [{ id: "chat", name: "Chat", description: "Talk", tags: [] }],
};

const owned: Row = {
	agent_id: "owned-id",
	agent_name: agent.name,
	agent_card_params: { url: "http://agent.example:8766" },
	static_headers: { Authorization: `Bearer ${agent.token}` },
};

/** Run `use` with a registry for a gateway answering by `route`, behind the stand-in admin key. */
async function withGateway(
	route: Route,
	use: (registry: LiteLLMRegistry, url: string) => Promise<void>,
	grants: Partial<LiteLLMConfig> = { teamId: "team" },
) {
	const dir = await mkdtemp(join(tmpdir(), "a2a-durable-litellm-"));
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		res.setHeader("content-type", "application/json");
		route(req, res, body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	try {
		const registry = liteLLMRegistry({
			url,
			adminKey: () => "private-sentinel",
			...grants,
			settleMs: 5,
			grantLockDirectory: join(dir, "grant-lock"),
		});
		await use(registry, url);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		await rm(dir, { recursive: true, force: true });
	}
}

/** A stand-in for LiteLLM's registry and team grants, shaped like the deployed gateway's responses. */
function gateway(rows: Row[], agents: string[]) {
	const state = {
		rows,
		permissions: { agents, vector_stores: ["preserve-me"] } as Record<string, unknown>,
		creates: 0,
		patches: 0,
		outage: false,
		failGrant: false,
	};
	const route: Route = (req, res, body) => {
		if (state.outage || req.headers.authorization !== "Bearer private-sentinel") {
			res.writeHead(503);
			res.end();
		} else if (req.url === "/v1/agents" && req.method === "GET") res.end(JSON.stringify(state.rows));
		else if (req.url === "/v1/agents" && req.method === "POST") {
			state.creates++;
			const row = { ...JSON.parse(body), agent_id: "owned-id" };
			state.rows.push(row);
			res.end(JSON.stringify(row));
		} else if (req.url?.startsWith("/team/info")) {
			res.end(JSON.stringify({ team_info: { team_id: "team", object_permission: state.permissions } }));
		} else if (req.url === "/team/update") {
			if (state.failGrant) {
				res.writeHead(503);
				res.end();
				return;
			}
			state.permissions = JSON.parse(body).object_permission;
			res.end("{}");
		} else if (req.method === "PATCH") {
			const row = state.rows.find((candidate) => req.url === `/v1/agents/${candidate.agent_id}`);
			state.patches++;
			Object.assign(row!, JSON.parse(body));
			res.end("{}");
		} else if (req.method === "DELETE") {
			state.rows = state.rows.filter((row) => !req.url?.endsWith(row.agent_id));
			res.end("{}");
		} else {
			res.writeHead(404);
			res.end("{}");
		}
	};
	return { state, route };
}

test("publishes once, recovers ownership, keeps other grants and withdraws only its own record", async () => {
	const { state, route } = gateway([], ["unrelated"]);
	await withGateway(route, async (registry) => {
		let saved: LiteLLMRegistration | undefined;
		const persist = (registration: LiteLLMRegistration) => {
			saved = registration;
		};
		// Creation succeeds and the grant fails: ownership is kept, and the retry does not create again.
		state.failGrant = true;
		await expect(registry.publish(agent, undefined, persist)).rejects.toThrow();
		expect(saved?.id).toBe("owned-id");
		state.failGrant = false;
		await registry.publish(agent, saved, persist);
		expect(state.creates).toBe(1);
		expect(state.rows[0].agent_card_params).toMatchObject({ url: "http://agent.example:8766" });
		expect(state.permissions).toEqual({ agents: ["unrelated", "owned-id"], vector_stores: ["preserve-me"] });

		// Lost local ownership: the exact name, URL and token adopt the existing record.
		await registry.publish(agent, undefined, persist);
		expect(state.creates).toBe(1);
		await expect(registry.publish({ ...agent, token: "different" }, saved, () => {})).rejects.toThrow(
			/gateway_name_conflict/,
		);
		state.outage = true;
		await expect(registry.publish(agent, saved, () => {})).rejects.toThrow();
		state.outage = false;

		state.rows.push({ agent_id: "other-id", agent_name: "other-agent" });
		await registry.withdraw(agent, saved);
		expect(state.rows.map((row) => row.agent_id)).toEqual(["other-id"]);
		expect(state.permissions.agents).toEqual(["unrelated"]);
	});
});

test("never leaves a team with an empty grant list, which LiteLLM reads as every agent", async () => {
	// A new team has no list yet; withdrawing its only agent must write the sentinel, not [].
	const { state, route } = gateway([], []);
	delete state.permissions.agents;
	await withGateway(route, async (registry) => {
		let saved: LiteLLMRegistration | undefined;
		await registry.publish(agent, undefined, (registration) => {
			saved = registration;
		});
		expect(state.permissions.agents).toEqual(["owned-id"]);
		await registry.withdraw(agent, saved);
		expect(state.permissions.agents).toEqual(["none"]);
		// Withdrawing from a team that is already open (empty or missing list) repairs it instead of returning early.
		state.permissions.agents = [];
		await registry.withdraw(agent, saved);
		expect(state.permissions.agents).toEqual(["none"]);
		delete state.permissions.agents;
		await registry.withdraw(agent, saved);
		expect(state.permissions.agents).toEqual(["none"]);
		// Publishing again replaces the sentinel rather than keeping it beside a real grant.
		await registry.publish(agent, undefined, () => {});
		expect(state.permissions.agents).toEqual(["owned-id"]);
	});
});

test("ensureClosed closes a new team with no list, and leaves a closed one alone", async () => {
	const { state, route } = gateway([], []);
	delete state.permissions.agents;
	await withGateway(route, async (registry) => {
		await registry.ensureClosed();
		expect(state.permissions).toEqual({ agents: ["none"], vector_stores: ["preserve-me"] });
		state.permissions.agents = ["unrelated"];
		await registry.ensureClosed();
		expect(state.permissions.agents).toEqual(["unrelated"]);
	});
});

test("a grant that saves as empty fails instead of leaving the team unrestricted", async () => {
	const { state, route } = gateway([], ["unrelated"]);
	const failing: Route = (req, res, body) => {
		if (req.url === "/team/update") {
			state.permissions = { ...JSON.parse(body).object_permission, agents: [] };
			res.end("{}");
		} else route(req, res, body);
	};
	await withGateway(failing, async (registry) => {
		await expect(registry.publish(agent, undefined, () => {})).rejects.toThrow(/gateway_grant_failed/);
	});
});

test("registration refuses redirects instead of sending the listener token elsewhere", async () => {
	const received: string[] = [];
	await withGateway(
		(req, res) => {
			received.push(req.url ?? "");
			res.end("[]");
		},
		async (_, destination) => {
			await withGateway(
				(req, res) => {
					if (req.method === "GET" && req.url === "/v1/agents") {
						res.end("[]");
						return;
					}
					res.writeHead(307, { location: `${destination}/v1/agents` });
					res.end();
				},
				async (registry) => {
					await expect(registry.publish(agent, undefined, () => {})).rejects.toThrow();
				},
			);
		},
	);
	expect(received).toEqual([]);
});

test("a failed grant removal leaves withdrawal retryable without saved ownership", async () => {
	const { state, route } = gateway([owned], ["unrelated", "owned-id"]);
	state.failGrant = true;
	await withGateway(route, async (registry) => {
		await expect(registry.withdraw(agent, undefined)).rejects.toThrow();
		expect(state.rows).toEqual([owned]);
		state.failGrant = false;
		await registry.withdraw(agent, undefined);
		expect(state.rows).toEqual([]);
		expect(state.permissions.agents).toEqual(["unrelated"]);
	});
});

test("without a team, registers and withdraws but never touches grants", async () => {
	const { state, route } = gateway([], ["unrelated"]);
	await withGateway(
		route,
		async (registry) => {
			const saved = await registry.publish(agent, undefined, () => {});
			expect(state.rows).toHaveLength(1);
			await registry.withdraw(agent, saved);
			expect(state.rows).toEqual([]);
			expect(state.permissions.agents).toEqual(["unrelated"]);
		},
		{},
	);
});

test("an access group is changed only when it belongs to this team alone, and the team never is", async () => {
	const { state, route } = gateway([], ["unrelated"]);
	const group = {
		access_group_id: "group",
		assigned_team_ids: ["team"],
		assigned_key_ids: [] as string[],
		access_agent_ids: ["other"],
	};
	const grouped: Route = (req, res, body) => {
		if (req.url !== "/v1/access_group/group") return route(req, res, body);
		if (req.method === "PUT") Object.assign(group, JSON.parse(body));
		res.end(JSON.stringify(group));
	};
	await withGateway(
		grouped,
		async (registry) => {
			const saved = await registry.publish(agent, undefined, () => {});
			expect(group.access_agent_ids).toEqual(["other", "owned-id"]);
			await registry.withdraw(agent, saved);
			// Unlike a team's list, an empty group grants nobody, so it needs no sentinel.
			group.access_agent_ids = ["owned-id"];
			await registry.withdraw(agent, saved);
			expect(group.access_agent_ids).toEqual([]);
			for (const other of [{ assigned_key_ids: ["key"] }, { assigned_team_ids: ["other"] }]) {
				const before = { ...group };
				Object.assign(group, other);
				await expect(registry.publish(agent, undefined, () => {})).rejects.toThrow("gateway_access_group_invalid");
				Object.assign(group, before);
			}
			expect(state.permissions.agents).toEqual(["unrelated"]);
		},
		{ teamId: "team", accessGroupId: "group" },
	);
	expect(() => liteLLMRegistry({ url: "http://gateway", adminKey: () => "", accessGroupId: "group" })).toThrow();
});

test("concurrent registrations in one process keep every grant without a lock directory", async () => {
	const { state, route } = gateway([], ["unrelated"]);
	let next = 0;
	const numbered: Route = (req, res, body) => {
		if (req.url !== "/v1/agents" || req.method !== "POST") return route(req, res, body);
		const row = { ...JSON.parse(body), agent_id: `id-${++next}` };
		state.rows.push(row);
		res.end(JSON.stringify(row));
	};
	await withGateway(numbered, async (_, url) => {
		const publish = (name: string) =>
			liteLLMRegistry({ url, adminKey: () => "private-sentinel", teamId: "team", settleMs: 5 }).publish(
				{ ...agent, name },
				undefined,
				() => {},
			);
		await Promise.all(["one", "two", "three"].map(publish));
		expect([...(state.permissions.agents as string[])].sort()).toEqual(["id-1", "id-2", "id-3", "unrelated"]);
	});
});

test("remove cleans up by ID and is safe to repeat", async () => {
	const { state, route } = gateway([{ ...owned }], ["unrelated", "owned-id"]);
	await withGateway(route, async (registry) => {
		await registry.remove("owned-id");
		await registry.remove("owned-id");
		expect(state.rows).toEqual([]);
		expect(state.permissions.agents).toEqual(["unrelated"]);
	});
});

test("refuses agents the gateway could not list or reach", async () => {
	const { state, route } = gateway([], ["unrelated"]);
	await withGateway(route, async (registry, url) => {
		const skill = agent.skills[0];
		for (const bad of [{ name: "bad name" }, { description: " " }, { skills: [skill, skill] }]) {
			await expect(registry.publish({ ...agent, ...bad }, undefined, () => {})).rejects.toThrow(
				"gateway_agent_invalid",
			);
		}
		for (const listener of ["http://0.0.0.0:1", "ftp://agent.example", "http://user:x@agent.example"]) {
			await expect(registry.publish({ ...agent, listener }, undefined, () => {})).rejects.toThrow(
				"gateway_listener_invalid",
			);
		}
		// Loopback listeners work only with a gateway on the same machine, such as a local relay.
		await registry.publish({ ...agent, listener: "http://127.0.0.1:1" }, undefined, () => {});
		const remote = liteLLMRegistry({ url: "https://gateway.example", adminKey: () => "x" });
		await expect(remote.publish({ ...agent, listener: url }, undefined, () => {})).rejects.toThrow(
			"gateway_listener_invalid",
		);
		expect(state.creates).toBe(1);
	});
});

test("a grant erased by another process's stale write is restored, keeping that process's grant", async () => {
	const { state, route } = gateway([], ["unrelated"]);
	let raced = false;
	const rival: Route = (req, res, body) => {
		route(req, res, body);
		// The rival read the list before our write, and writes just after we verified ours.
		const verified = req.url?.startsWith("/team/info") && (state.permissions.agents as string[]).includes("owned-id");
		if (verified && !raced) {
			raced = true;
			state.permissions.agents = ["unrelated", "rival"];
		}
	};
	await withGateway(rival, async (registry) => {
		await registry.publish(agent, undefined, () => {});
		expect(state.permissions.agents).toEqual(["unrelated", "rival", "owned-id"]);
	});
});

test("a withdrawal undone by another process's stale write is repeated", async () => {
	const { state, route } = gateway([{ ...owned }], ["unrelated", "owned-id"]);
	let updates = 0;
	const raced: Route = (req, res, body) => {
		route(req, res, body);
		if (req.url === "/team/update" && ++updates === 1) state.permissions.agents = ["owned-id"];
	};
	await withGateway(raced, async (registry) => {
		await registry.withdraw(agent, undefined);
		expect(state.rows).toEqual([]);
		expect(state.permissions.agents).toEqual(["none"]);
	});
});

test("publishing again updates a changed description or skills in place, keeping the ID and token", async () => {
	const { state, route } = gateway([], ["unrelated"]);
	await withGateway(route, async (registry) => {
		const saved = await registry.publish(agent, undefined, () => {});
		await registry.publish(agent, saved, () => {});
		expect(state.patches).toBe(0);
		const skills = [{ id: "search", name: "Search", description: "Find", tags: ["books"] }];
		const again = await registry.publish({ ...agent, description: "New", skills }, saved, () => {});
		expect(again.id).toBe(saved.id);
		expect([state.creates, state.patches]).toEqual([1, 1]);
		expect(state.rows[0]).toMatchObject({
			agent_card_params: { description: "New", skills, url: "http://agent.example:8766", protocolVersion: "1.0" },
			static_headers: { Authorization: `Bearer ${agent.token}` },
		});
	});
});
