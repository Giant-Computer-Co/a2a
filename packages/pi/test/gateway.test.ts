import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import { a2aExtension, environmentGateway } from "../src/index.ts";

test("environment settings supply the origin and private key files", async () => {
	const directory = mkdtempSync(join(tmpdir(), "a2a-gateway-"));
	onTestFinished(() => rmSync(directory, { recursive: true }));
	const key = join(directory, "key");
	writeFileSync(key, "messaging-key\n", { mode: 0o600 });
	const gateway = environmentGateway({ A2A_GATEWAY_ORIGIN: "https://a2a.lan.example.test", A2A_KEY_FILE: key });
	assert.equal(gateway.origin, "https://a2a.lan.example.test");
	assert.equal(await gateway.messagingKey(), "messaging-key");
	await assert.rejects(gateway.registration(), /A2A_REGISTRY_ORIGIN/);
	const local = environmentGateway({ A2A_LOCAL_DOCKER: "1", A2A_ADMIN_KEY_FILE: key, A2A_TEAM_ID: "team" });
	const access = await local.registration();
	assert.deepEqual(
		[access.registryUrl, access.adminKey, access.teamId],
		["http://127.0.0.1:4000", "messaging-key", "team"],
	);
	assert.throws(() => environmentGateway({}), /A2A_GATEWAY_ORIGIN/);
});

test("a gateway is not consulted until a tool needs it", async () => {
	let calls = 0;
	const tools: Record<string, { execute(...args: unknown[]): Promise<unknown> }> = {};
	a2aExtension(() => {
		calls++;
		throw new Error("not configured");
	})({
		registerTool: (tool: { name: string; execute(): Promise<unknown> }) => {
			tools[tool.name] = tool;
		},
		registerCommand() {},
		on() {},
	} as unknown as Parameters<ReturnType<typeof a2aExtension>>[0]);
	assert.equal(calls, 0);
	await assert.rejects(tools.fleet_a2a_list_agents.execute("1", {}), /not configured/);
	assert.equal(calls, 1);
});
