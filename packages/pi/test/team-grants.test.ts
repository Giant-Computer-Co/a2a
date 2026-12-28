import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished, test } from "vitest";
import { grantAgentToTeam, registerAgent } from "../src/register.ts";

test("machine access group: preserve other agents, reject wrong audience, never edit teams", async () => {
	const group = {
		access_group_id: "machine-group",
		assigned_team_ids: ["fleet"],
		assigned_key_ids: [] as string[],
		access_agent_ids: ["other"],
	};
	const writes: unknown[] = [];
	const routes = new Set<string>();
	const server = createServer(async (req, res) => {
		routes.add(`${req.method} ${req.url}`);
		if (req.method === "PUT") {
			const chunks = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const update = JSON.parse(Buffer.concat(chunks).toString());
			writes.push(update);
			group.access_agent_ids = update.access_agent_ids;
		}
		res.end(JSON.stringify(group));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => {
		server.closeAllConnections();
		server.close();
	});
	const options = {
		gatewayUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		adminKey: "test",
		accessGroupId: "machine-group",
		teamId: "fleet",
		agentId: "mine",
	};
	await grantAgentToTeam(options);
	await grantAgentToTeam(options);
	await grantAgentToTeam({ ...options, remove: true });
	group.assigned_key_ids.push("unrelated");
	await assert.rejects(grantAgentToTeam(options), /Unexpected access group/);
	group.assigned_key_ids = [];
	group.assigned_team_ids = ["unrelated"];
	await assert.rejects(grantAgentToTeam(options), /Unexpected access group/);
	assert.deepEqual(writes, [{ access_agent_ids: ["other", "mine"] }, { access_agent_ids: ["other"] }]);
	assert.deepEqual([...routes], ["GET /v1/access_group/machine-group", "PUT /v1/access_group/machine-group"]);
});

test("team grants preserve permissions, serialize concurrent additions, and expose partial failure", async () => {
	let permissions = { agents: ["existing"], mcp_servers: ["keep-mcp"] };
	let failUpdate = false;
	let creates = 0;
	const server = createServer(async (req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url?.startsWith("/team/info")) {
			res.end(JSON.stringify({ team_info: { team_id: "fleet", object_permission: permissions } }));
		} else if (req.url === "/team/update") {
			if (failUpdate) {
				res.writeHead(500);
				res.end("{}");
				return;
			}
			const chunks = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			permissions = JSON.parse(Buffer.concat(chunks).toString()).object_permission;
			res.end("{}");
		} else if (req.method === "GET") res.end("[]");
		else {
			creates++;
			res.end(JSON.stringify({ agent_id: "new-agent" }));
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const options = { gatewayUrl, adminKey: "admin", teamId: "fleet" };
	try {
		await Promise.all(["one", "two"].map((agentId) => grantAgentToTeam({ ...options, agentId })));
		assert.deepEqual(permissions.agents, ["existing", "one", "two"]);
		assert.deepEqual(permissions.mcp_servers, ["keep-mcp"]);
		await grantAgentToTeam({ ...options, agentId: "one" });
		assert.equal(permissions.agents.length, 3);
		const registration = {
			...options,
			token: "token",
			listenerUrl: "http://198.51.100.116:8788",
			card: {},
			identity: {
				name: "peer",
				description: "Test",
				skills: [{ id: "text", name: "Text", description: "Test", tags: [] }],
			},
		};
		failUpdate = true;
		const pending = await registerAgent(registration);
		assert("discovery" in pending);
		assert.equal(pending.discovery, "pending");
		assert.equal(pending.id, "new-agent");
		assert.equal(creates, 1);
		failUpdate = false;
		await grantAgentToTeam({ ...options, agentId: pending.id });
		assert(permissions.agents.includes("new-agent"));
		assert.equal(creates, 1);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
