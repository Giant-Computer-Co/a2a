import assert from "node:assert/strict";
import { parseConfig } from "@giant-computer/a2a-core";
import { test } from "vitest";
import { a2aExtension, configuredGateway } from "../src/index.ts";

const print = (key: string) => [process.execPath, "-p", `'${key}'`];
const credentials = { provider: "command", messagingKey: print("messaging"), registrationKey: print("registration") };

test("the config supplies addresses, keys and grants", async () => {
	const gateway = configuredGateway(
		parseConfig({ localDocker: true, teamId: "team", accessGroupId: "group", credentials }),
		{},
	);
	assert.equal(await gateway.messagingKey(), "messaging");
	assert.deepEqual(await gateway.registration(), {
		registryUrl: "http://127.0.0.1:4000",
		listener: { host: "127.0.0.1", port: 0, localDocker: true },
		teamId: "team",
		accessGroupId: "group",
		adminKey: "registration",
	});
});

test("a session that cannot be reached never fetches the registration key", async () => {
	const config = parseConfig({ gateway: "https://a2a.lan.example.test", credentials });
	config.credentials.get = async () => assert.fail("key was fetched");
	await assert.rejects(configuredGateway(config, {}).registration(), /registry is required/);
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
	await assert.rejects(tools.a2a_list_agents.execute("1", {}), /not configured/);
	assert.equal(calls, 1);
});
