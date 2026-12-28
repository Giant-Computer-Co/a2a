import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "vitest";
import { createA2AClient } from "../src/client.ts";
import { registerAgent } from "../src/register.ts";
import { startHelloServer } from "../src/server.ts";

test("discovery strips credentials; registration creates correct card and refuses duplicates", async () => {
	const agents: Array<Record<string, unknown>> = [];
	const server = createServer(async (req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.method === "POST") {
			assert.equal(req.headers.authorization, "Bearer admin-key");
			const chunks = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const body = JSON.parse(Buffer.concat(chunks).toString());
			agents.push({ ...body, agent_id: "registered-id" });
			res.end(JSON.stringify(agents[0]));
		} else res.end(JSON.stringify(agents));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const listener = await startHelloServer({ token: "a".repeat(32), port: 0 });
	try {
		const identity = {
			name: "peer",
			description: "Test peer",
			skills: [{ id: "hello", name: "Hello", description: "Greeting", tags: ["test"] }],
		};
		listener.setIdentity(identity);
		const options = {
			gatewayUrl,
			adminKey: "admin-key",
			token: "secret-upstream",
			listenerUrl: "http://198.51.100.116:8788",
			card: listener.getCard(),
			identity,
		};
		await assert.rejects(
			registerAgent({ ...options, identity: { ...identity, skills: [identity.skills[0], identity.skills[0]] } }),
			/unique IDs/,
		);
		const registered = await registerAgent(options);
		assert.deepEqual(registered, { id: "registered-id", name: "peer" });
		assert.equal(JSON.stringify(registered).includes("secret"), false);
		assert.equal((agents[0].agent_card_params as { url: string }).url, "http://198.51.100.116:8788");
		assert.equal((agents[0].agent_card_params as { protocolVersion: string }).protocolVersion, "1.0");
		assert.deepEqual((agents[0].agent_card_params as { security: unknown }).security, [{ bearer: [] }]);
		const listing = await createA2AClient(gatewayUrl, () => "user-key").list();
		assert.equal(listing[0].name, "peer");
		assert.equal(JSON.stringify(listing).includes("secret-upstream"), false);
		await assert.rejects(registerAgent(options), /already registered/);
		assert.equal(agents.length, 1);
		await assert.rejects(registerAgent({ ...options, listenerUrl: "http://127.0.0.1:8788" }), /non-loopback/);
		const card = (await (
			await fetch(`${listener.url}/.well-known/agent-card.json`, {
				headers: { authorization: `Bearer ${"a".repeat(32)}` },
			})
		).json()) as any;
		assert.equal(card.name, "peer");
	} finally {
		await listener.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
