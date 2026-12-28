import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "vitest";
import { createA2AClient, gatewayTarget } from "../src/client.ts";

test("outbound client authenticates and preserves context for follow-ups", async () => {
	const messages: Array<{ contextId?: string; parts: Array<{ text: string }> }> = [];
	const server = createServer(async (req, res) => {
		assert.equal(req.headers.authorization, "Bearer test-key");
		if (req.method === "GET") {
			assert.equal(req.url, "/a2a/peer/.well-known/agent-card.json");
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					name: "peer",
					supportedInterfaces: [
						{
							url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a/peer`,
							protocolBinding: "JSONRPC",
							protocolVersion: "1.0",
						},
					],
				}),
			);
			return;
		}
		assert.equal(req.url, "/a2a/peer");
		assert.equal(req.headers["a2a-version"], "1.0");
		const chunks = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString());
		assert.equal(body.method, "SendMessage");
		assert.equal(body.params.message.role, "ROLE_USER");
		assert.equal(body.params.message.kind, undefined);
		assert.deepEqual(Object.keys(body.params.message.parts[0]), ["text"]);
		messages.push(body.params.message);
		res.setHeader("content-type", "application/json");
		res.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: body.id,
				result: {
					message: {
						messageId: "peer-message",
						role: "ROLE_AGENT",
						contextId: "peer-context",
						parts: [{ text: "Peer answer" }],
					},
				},
			}),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const client = createA2AClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, () => "test-key");
		assert.equal((await client.send("peer", "Hi", { wait: true })).text, "Peer answer");
		assert.equal((await client.send("peer", "Again")).text, "Peer answer");
		assert.equal(messages[0].contextId, undefined);
		assert.equal(messages[1].contextId, "peer-context");
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(client.send("peer", "cancelled", { signal: controller.signal }));
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("refresh a rejected listing key and retry once", async () => {
	const requests: string[] = [];
	const server = createServer((req, res) => {
		requests.push(req.headers.authorization ?? "");
		res.statusCode = requests.length === 1 ? 401 : 200;
		res.end(requests.length === 1 ? "Unauthorized" : "[]");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const client = createA2AClient(
			`http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			async (_signal, rejected) => {
				assert.ok(rejected === undefined || rejected === "stale");
				return rejected ? "fresh" : "stale";
			},
			true,
		);
		assert.deepEqual(await client.list(), []);
		assert.deepEqual(requests, ["Bearer stale", "Bearer fresh"]);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("only promote the exact fleet card host to HTTPS", () => {
	const base = new URL("https://a2a.lan.example.test");
	assert.equal(gatewayTarget(base, `http://${base.host}/a2a/librarian`).href, `${base.origin}/a2a/librarian`);
	for (const target of ["https://different.test/a2a/x", `${base.origin}/other`, `http://${base.host}:4000/a2a/x`]) {
		assert.throws(() => gatewayTarget(base, target), /Unexpected/);
	}
});

test("gateway URL rejects credential-bearing or non-HTTP addresses", () => {
	assert.throws(() => createA2AClient("http://user:secret@host", () => "key"));
	assert.throws(() => createA2AClient("file:///tmp/test", () => "key"));
});
