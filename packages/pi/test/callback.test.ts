import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "@giant-computer/a2a-core";
import { onTestFinished, test } from "vitest";
import { commandCallback } from "../src/callback.ts";
import { configuredGateway } from "../src/gateway.ts";

/** A program that records its input and answers with `answers`, one line each. */
function program(answers: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "a2a-callback-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const log = join(dir, "log");
	const script = join(dir, "callback.mjs");
	writeFileSync(
		script,
		`import { appendFileSync } from "node:fs"; import { createInterface } from "node:readline";
const answers = ${JSON.stringify(answers)}, log = ${JSON.stringify(log)};
for await (const line of createInterface({ input: process.stdin })) {
	appendFileSync(log, line + "\\n");
	const answer = answers.shift();
	if (answer === "exit") process.exit(1);
	if (answer !== undefined) console.log(answer);
}
appendFileSync(log, "closed\\n");`,
	);
	return { command: [process.execPath, script], lines: () => readFileSync(log, "utf8").trim().split("\n") };
}
const listener = { port: 4321, token: "secret-token", name: "me", accessGroupId: "group" };

test("the command provides the origin, learns the registration, and is told when the session leaves", async () => {
	const { command, lines } = program(["http://198.51.100.7:4000", "ok"]);
	const config = parseConfig({
		gateway: "https://a2a.example.com",
		registry: "https://registry.example.com",
		accessGroupId: "group",
		callbackCommand: command,
		credentials: { provider: "command", messagingKey: ["echo", "m"], registrationKey: ["echo", "r"] },
	});
	const access = await configuredGateway(config, {}).registration();
	assert.deepEqual(access.listener, { host: "127.0.0.1", port: 0 });
	const route = await access.publishListener!(listener);
	assert.equal(route.origin, "http://198.51.100.7:4000");
	await route.registered!("agent-1");
	await route.close();
	await route.close();
	const [request, registered, closed] = lines();
	assert.deepEqual(JSON.parse(request), {
		port: 4321,
		pid: process.pid,
		name: "me",
		tokenSha256: createHash("sha256").update("secret-token").digest("hex"),
	});
	assert.deepEqual(JSON.parse(registered), { agentId: "agent-1", accessGroupId: "group" });
	assert.equal(closed, "closed");
});

test("a command that fails, stalls or answers badly gives no route and is stopped", async () => {
	for (const answers of [["exit"], [], ["not a url"], ["http://198.51.100.7:4000/path"], ["ftp://198.51.100.7"]]) {
		await assert.rejects(commandCallback(program(answers).command, listener, 400), /did not provide a route/);
	}
	await assert.rejects(commandCallback(["/nonexistent/program"], listener), /did not provide a route/);
	const signal = AbortSignal.timeout(300);
	await assert.rejects(commandCallback(program([]).command, { ...listener, signal }), /did not provide a route/);
	const route = await commandCallback(program(["http://198.51.100.7:4000", "no"]).command, listener);
	await assert.rejects(route.registered!("agent-1"), /not confirmed/);
	await route.close();
});
