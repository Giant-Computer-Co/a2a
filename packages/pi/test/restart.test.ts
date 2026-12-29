import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AgentCard } from "@a2a-js/sdk";
import { createA2AClient } from "@giant-computer/a2a-core";
import { onTestFinished, test } from "vitest";
import { startHelloServer } from "../src/server.ts";

test("a sender can still reach a session that restarted since its last message", async () => {
	const token = "a".repeat(43);
	const received: string[] = [];
	const start = () =>
		startHelloServer({
			token,
			port: 0,
			tasks: { isIdle: () => true },
			reply: async (text) => {
				received.push(text);
				return { text: "ok", contextId: "unused" };
			},
		});
	let peer = await start();
	// Stands in for a gateway: a stable address in front of whichever listener the session has now.
	const gateway = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		res.setHeader("content-type", "application/json");
		if (req.method === "GET") {
			const supportedInterfaces = [
				{ url: `${origin}/a2a/peer`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
			];
			res.end(JSON.stringify(AgentCard.toJSON(AgentCard.fromJSON({ name: "peer", supportedInterfaces }))));
			return;
		}
		const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "a2a-version": "1.0" };
		res.end(await (await fetch(`${peer.url}/a2a`, { method: "POST", body, headers })).text());
	});
	await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
	onTestFinished(async () => {
		await peer.close();
		gateway.close();
		gateway.closeAllConnections();
	});
	const client = createA2AClient(origin, () => "key");
	await client.send("peer", "first", { wait: true });
	await client.send("peer", "second", { wait: true });
	await peer.close();
	peer = await start();
	await client.send("peer", "after restart", { wait: true });
	assert.deepEqual(received, ["first", "second", "after restart"]);
});
