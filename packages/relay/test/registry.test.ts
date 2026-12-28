import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { openRegistry } from "../src/registry.ts";

const tempFile = async () => {
	const dir = await mkdtemp(join(tmpdir(), "demo-relay-registry-"));
	return { file: join(dir, "registry.json"), cleanup: () => rm(dir, { recursive: true, force: true }) };
};

const input = (name: string, token = "token-1") => ({
	agent_name: name,
	agent_card_params: { name, url: `http://198.51.100.10:8800`, description: "d" },
	static_headers: { Authorization: `Bearer ${token}` },
});

test("registry: agents and the grant list survive a reopen, written privately", async () => {
	const { file, cleanup } = await tempFile();
	try {
		const first = await openRegistry(file);
		const created = await first.add(input("demo-ce-demo"));
		await first.setGrants(["none", created.agent_id]);

		const reopened = await openRegistry(file);
		assert.deepEqual(
			reopened.list().map((agent) => agent.agent_name),
			["demo-ce-demo"],
		);
		assert.equal(reopened.byName("demo-ce-demo")?.agent_id, created.agent_id);
		assert.deepEqual(reopened.grants(), ["none", created.agent_id]);
		assert.equal((await stat(file)).mode & 0o777, 0o600);
	} finally {
		await cleanup();
	}
});

test("registry: a duplicate name is refused and the first registration is kept", async () => {
	const { file, cleanup } = await tempFile();
	try {
		const registry = await openRegistry(file);
		await registry.add(input("demo-ce-demo", "first"));
		await assert.rejects(registry.add(input("demo-ce-demo", "second")), /already registered/);
		assert.equal(registry.byName("demo-ce-demo")?.static_headers.Authorization, "Bearer first");
	} finally {
		await cleanup();
	}
});

test("registry: removing deletes by id and reports whether it existed", async () => {
	const { file, cleanup } = await tempFile();
	try {
		const registry = await openRegistry(file);
		const created = await registry.add(input("demo-ce-demo"));
		assert.equal(await registry.remove(created.agent_id), true);
		assert.equal(await registry.remove(created.agent_id), false);
		assert.equal((await openRegistry(file)).byName("demo-ce-demo"), undefined);
	} finally {
		await cleanup();
	}
});

test("registry: a missing file starts empty, a corrupt file refuses to start rather than forget every agent", async () => {
	const { file, cleanup } = await tempFile();
	try {
		const empty = await openRegistry(file);
		assert.deepEqual(empty.list(), []);
		assert.deepEqual(empty.grants(), []);
		await writeFile(file, "{not json", { mode: 0o600 });
		await assert.rejects(openRegistry(file), /registry/);
		assert.equal(await readFile(file, "utf8"), "{not json");
	} finally {
		await cleanup();
	}
});
