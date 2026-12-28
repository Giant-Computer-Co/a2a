import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import { configPath, loadConfig, parseConfig } from "../src/index.ts";

const minimal = {
	gateway: "https://a2a.lan.example.test",
	credentials: { provider: "command", messagingKey: [process.execPath, "-p", "'command-key'"] },
};
const jwt = { method: "jwt", role: "worker", jwtCommand: ["print-jwt"] };
const openbao = {
	provider: "openbao",
	address: "https://vault.lan.example.test",
	auth: jwt,
	messagingKey: { path: "secret/data/a2a", field: "key" },
};

test("a minimal config supplies the gateway and a messaging key", async () => {
	const config = parseConfig(minimal);
	assert.equal(config.gateway, minimal.gateway);
	assert.equal(config.registry, undefined);
	assert.equal((await config.credentials.get("messaging")).value, "command-key");
	await assert.rejects(config.credentials.get("registration"), /No registration key is configured/);
});

test("local Docker replaces both origins", () => {
	const { gateway: _gateway, ...rest } = minimal;
	const config = parseConfig({ ...rest, localDocker: true });
	assert.deepEqual([config.gateway, config.registry], ["http://127.0.0.1:4000", "http://127.0.0.1:4000"]);
	assert.throws(() => parseConfig({ ...minimal, localDocker: true }), /localDocker/);
});

test("mistakes name the setting and never its value", () => {
	const cases: [unknown, RegExp][] = [
		[[], /config must be an object/],
		[{ ...minimal, gatway: "x" }, /unknown setting gatway/],
		[{ ...minimal, gateway: "http://private.example.test" }, /gateway must be an HTTPS origin/],
		[{ ...minimal, gateway: "https://private.example.test/path" }, /gateway/],
		[{ ...minimal, registry: "https://192.0.2.1" }, /registry/],
		[{ gateway: minimal.gateway }, /credentials must be an object/],
		[{ ...minimal, credentials: { provider: "private" } }, /credentials.provider/],
		[
			{ ...minimal, credentials: { provider: "command", messagingKey: "private | sh" } },
			/messagingKey must be a list/,
		],
		[{ ...minimal, credentials: { ...openbao, auth: { ...jwt, method: "private" } } }, /auth.method/],
		[{ ...minimal, credentials: { ...openbao, auth: { ...jwt, mount: "../private" } } }, /auth.mount/],
		[{ ...minimal, credentials: { ...openbao, auth: { ...jwt, maxTokenSeconds: 0 } } }, /maxTokenSeconds/],
		[{ ...minimal, credentials: { ...openbao, address: "http://private.example.test" } }, /must use HTTPS/],
		...["private", "/v1/private", "a/../private", "a/private?x"].map((path): [unknown, RegExp] => [
			{ ...minimal, credentials: { ...openbao, messagingKey: { path, field: "key" } } },
			/messagingKey.path/,
		]),
	];
	for (const [value, expected] of cases) {
		assert.throws(
			() => parseConfig(value),
			(error: Error) => {
				assert.match(error.message, expected);
				assert.doesNotMatch(error.message, /private/);
				return true;
			},
		);
	}
	parseConfig({ ...minimal, credentials: openbao });
});

test("the file must exist, parse and be writable only by its owner", () => {
	const directory = mkdtempSync(join(tmpdir(), "a2a-config-"));
	onTestFinished(() => rmSync(directory, { recursive: true }));
	const path = join(directory, "config.json");
	assert.equal(configPath({ A2A_CONFIG: path }), path);
	assert.match(configPath({}), /\.config\/a2a\/config\.json$/);
	assert.throws(() => configPath({ A2A_CONFIG: "config.json" }), /absolute path/);
	assert.throws(() => loadConfig(path), /No readable A2A config/);
	writeFileSync(path, "{");
	assert.throws(() => loadConfig(path), /not valid JSON/);
	writeFileSync(path, JSON.stringify(minimal));
	assert.equal(loadConfig(path).gateway, minimal.gateway);
	chmodSync(path, 0o666);
	assert.throws(() => loadConfig(path), /writable only by you/);
});
