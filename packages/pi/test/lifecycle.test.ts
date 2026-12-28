import assert from "node:assert/strict";
import { test } from "vitest";
import { registrationLifecycle } from "../src/lifecycle.ts";

test("withdrawal happens once, and can be retried after a failure", async () => {
	let calls = 0;
	let fail = true;
	const lifecycle = registrationLifecycle();
	await lifecycle.deregister();
	const withdraw = async () => {
		calls++;
		if (fail) throw new Error("offline");
	};
	lifecycle.own(withdraw);
	assert.throws(() => lifecycle.own(withdraw), /already registered/);
	await assert.rejects(lifecycle.deregister(), /offline/);
	assert.equal(lifecycle.registered, true);
	fail = false;
	await Promise.all([lifecycle.deregister(), lifecycle.deregister()]);
	await lifecycle.deregister();
	assert.equal(calls, 2);
	assert.equal(lifecycle.registered, false);
});
