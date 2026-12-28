import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import { cachedKey, commandProvider, fileProvider, type OpenBaoAuth, openBaoProvider } from "../src/index.ts";

function directory() {
	const path = mkdtempSync(join(tmpdir(), "a2a-credentials-"));
	onTestFinished(() => rmSync(path, { recursive: true }));
	return path;
}

test("key files must be private, nonempty and not links", async () => {
	const path = join(directory(), "key");
	const provider = fileProvider({ messaging: path });
	await assert.rejects(provider.get("messaging"), /Missing/);
	writeFileSync(path, "file-key\n", { mode: 0o600 });
	assert.equal((await provider.get("messaging")).value, "file-key");
	symlinkSync(path, `${path}.link`);
	await assert.rejects(fileProvider({ messaging: `${path}.link` }).get("messaging"));
	chmodSync(path, 0o644);
	await assert.rejects(provider.get("messaging"), /chmod 600/);
	chmodSync(path, 0o600);
	writeFileSync(path, "");
	await assert.rejects(provider.get("messaging"), /empty/);
});

test("commands run without a shell and never leak their output", async () => {
	const node = (script: string) => commandProvider({ messaging: [process.execPath, "-e", script, "$HOME; echo x"] });
	assert.equal((await node("console.log(process.argv[1].length)").get("messaging")).value, "13");
	for (const script of ["console.log('two words')", "console.error('secret'); process.exit(1)", ""]) {
		await assert.rejects(node(script).get("messaging"), (error: Error) => {
			assert.match(error.message, /messaging key command failed/);
			assert.doesNotMatch(error.message, /secret|words/);
			return true;
		});
	}
});

test("cached keys are replaced when they expire or are refused", async () => {
	let now = 0;
	let loads = 0;
	let expiresAt: number | undefined;
	const provider = { get: async () => ({ value: `key-${++loads}`, expiresAt }) };
	const key = cachedKey(provider, "messaging", { ttlMs: 100, now: () => now });
	assert.equal(await key(), "key-1");
	assert.equal(await key(), "key-1");
	assert.equal(await key(undefined, "key-1"), "key-2");
	assert.equal(await key(undefined, "key-1"), "key-2"); // an old refusal cannot clear the new key
	now = 100;
	expiresAt = 110;
	assert.equal(await key(), "key-3");
	now = 110;
	assert.equal(await key(), "key-4");
	await assert.rejects(key(AbortSignal.abort()));
});

test("OpenBao logs in, checks the token and reads one field", async () => {
	const identityFile = join(directory(), "identity.json");
	writeFileSync(identityFile, JSON.stringify({ role_id: "role", secret_id: "secret-id", accessor: "not sent" }), {
		mode: 0o600,
	});
	const calls: [string, RequestInit][] = [];
	let token = { client_token: "short-token", policies: ["reader"], lease_duration: 60 };
	let data: Record<string, unknown> = { key: "stored-key" };
	const fetcher: typeof fetch = async (url, init) => {
		calls.push([String(url), init!]);
		return Response.json(init?.method === "POST" ? { auth: token } : { data: { data } });
	};
	const approle: OpenBaoAuth = { method: "approle", identityFile, policy: "reader", maxTokenSeconds: 60 };
	const provider = openBaoProvider(
		{
			address: "https://vault.lan.example.test",
			auth: approle,
			messaging: { path: "secret/data/messaging", field: "key" },
			registration: {
				path: "secret/data/registration",
				field: "key",
				auth: { method: "jwt", mount: "workload", role: "worker", jwtCommand: [process.execPath, "-p", "'a.b.c'"] },
			},
		},
		fetcher,
	);
	assert.deepEqual(await provider.get("messaging"), { value: "stored-key" });
	assert.deepEqual(
		calls.map(([url, init]) => [url, init.redirect]),
		[
			["https://vault.lan.example.test/v1/auth/approle/login", "error"],
			["https://vault.lan.example.test/v1/secret/data/messaging", "error"],
		],
	);
	assert.deepEqual(JSON.parse(String(calls[0][1].body)), { role_id: "role", secret_id: "secret-id" });
	assert.equal(new Headers(calls[1][1].headers).get("authorization"), "Bearer short-token");

	// Each key can log in its own way.
	await provider.get("registration");
	assert.equal(calls[2][0], "https://vault.lan.example.test/v1/auth/workload/login");
	assert.deepEqual(JSON.parse(String(calls[2][1].body)), { role: "worker", jwt: "a.b.c" });

	const good = token;
	for (token of [
		{ ...good, policies: ["other"] },
		{ ...good, policies: ["reader", "default"] },
		{ ...good, lease_duration: 61 },
		{ ...good, lease_duration: 0 },
	]) {
		calls.length = 0;
		await assert.rejects(provider.get("messaging"), /check the OpenBao login/);
		assert.equal(calls.length, 1); // the token was never used
	}
	token = good;
	data = { other: "stored-key" };
	await assert.rejects(provider.get("messaging"), /secret for the messaging key/);
	calls.length = 0;
	chmodSync(identityFile, 0o644);
	await assert.rejects(provider.get("messaging"), /check the OpenBao identity/);
	assert.equal(calls.length, 0);
});

test("OpenBao errors never repeat what the server or identity contained", async () => {
	const auth: OpenBaoAuth = { method: "jwt", role: "worker", jwtCommand: [process.execPath, "-p", "'secret.jwt'"] };
	const messaging = { path: "secret/data/a2a", field: "key" };
	for (const fetcher of [
		async () => Promise.reject(new Error("secret.jwt")),
		async () => new Response("secret.jwt", { status: 403 }),
		async () => new Response("secret.jwt"),
		async () => new Response(`"${"x".repeat(70_000)}"`),
	]) {
		await assert.rejects(
			openBaoProvider({ address: "https://vault.lan.example.test", auth, messaging }, fetcher).get("messaging"),
			{ message: "Could not get the messaging key: check the OpenBao login" },
		);
	}
	assert.throws(() => openBaoProvider({ address: "http://vault.example.test", auth, messaging }), /HTTPS/);
	openBaoProvider({ address: "http://127.0.0.1:8200", auth, messaging });
});
