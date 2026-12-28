import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "vitest";
import { deregisterAgent, registrationLifecycle } from "../src/deregister.ts";

test("owned registration cleanup is idempotent and retryable after failure", async () => {
	let calls = 0;
	let fail = true;
	const lifecycle = registrationLifecycle(async (options) => {
		calls++;
		assert.equal(options.agentId, "owned");
		if (fail) throw new Error("offline");
	});
	await lifecycle.deregister();
	assert.equal(calls, 0);
	lifecycle.own({ gatewayUrl: "http://gateway", adminKey: "private", agentId: "owned" });
	assert.throws(() => lifecycle.own({ gatewayUrl: "http://gateway", adminKey: "private", agentId: "other" }));
	await assert.rejects(lifecycle.deregister(), /offline/);
	assert.equal(lifecycle.registered, true);
	fail = false;
	await Promise.all([lifecycle.deregister(), lifecycle.deregister()]);
	await lifecycle.deregister();
	assert.equal(calls, 2);
	assert.equal(lifecycle.registered, false);
});

test("delete tolerates already absent agent and removes only its team grant", async () => {
	let agents = ["owned", "other"];
	let deletes = 0;
	const server = createServer(async (req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.method === "DELETE") {
			assert.equal(req.url, "/v1/agents/owned");
			deletes++;
			res.writeHead(404);
			res.end("{}");
		} else if (req.method === "POST") {
			const chunks = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const permission = JSON.parse(Buffer.concat(chunks).toString()).object_permission;
			assert.deepEqual(permission.mcp_servers, ["keep"]);
			agents = permission.agents;
			res.end("{}");
		} else
			res.end(
				JSON.stringify({ team_info: { team_id: "fleet", object_permission: { agents, mcp_servers: ["keep"] } } }),
			);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const options = {
			gatewayUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			adminKey: "private",
			agentId: "owned",
			teamId: "fleet",
		};
		await deregisterAgent(options);
		await deregisterAgent(options);
		assert.deepEqual(agents, ["other"]);
		assert.equal(deletes, 2);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
