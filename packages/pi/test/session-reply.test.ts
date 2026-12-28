import assert from "node:assert/strict";
import { test } from "vitest";
import { sessionReply } from "../src/session-reply.ts";

test("visible session gets literal request; reply waits for settlement and retains context", async () => {
	let sent = "";
	const session = sessionReply({
		isIdle: () => true,
		send: (text) => {
			sent = text;
		},
		abort: () => {},
	});
	const signal = new AbortController().signal;
	const request = session.reply("/literal", undefined, signal);
	assert.equal(sent, "/literal");
	await assert.rejects(session.reply("overlap", undefined, signal), /busy/);
	session.assistant("answer", "stop");
	assert.equal(session.busy, true);
	session.settled(false);
	const result = await request;
	assert.equal(result.text, "answer");
	await assert.rejects(session.reply("other", "wrong", signal), /contextId/);
	const followup = session.reply("again", result.contextId, signal);
	session.assistant("more", "stop");
	session.settled(false);
	assert.equal((await followup).contextId, result.contextId);
	session.close();
});

test("disconnect and timeout abort pi but retain lock until settlement", async () => {
	let aborted = 0;
	const session = sessionReply(
		{
			isIdle: () => true,
			send: () => {},
			abort: () => {
				aborted++;
			},
		},
		20,
	);
	const controller = new AbortController();
	const request = session.reply("hi", undefined, controller.signal);
	controller.abort();
	await assert.rejects(request, /disconnected/);
	assert.equal(session.busy, true);
	assert.equal(aborted, 1);
	session.settled(true);
	const timeout = session.reply("hi", undefined, new AbortController().signal);
	await assert.rejects(timeout, /timed out/);
	session.settled(true);
	assert.equal(aborted, 2);
	const closed = session.reply("hi", undefined, new AbortController().signal);
	session.close();
	session.close();
	await assert.rejects(closed, /closed/);
});

test("final failed model output rejected, successful retry can replace it", async () => {
	const session = sessionReply({ isIdle: () => true, send: () => {}, abort: () => {} });
	const request = session.reply("hi", undefined, new AbortController().signal);
	session.assistant("", "error");
	session.assistant("recovered", "stop");
	session.settled(false);
	assert.equal((await request).text, "recovered");
	const failed = session.reply("hi", undefined, new AbortController().signal);
	session.assistant("partial", "length");
	session.settled(false);
	await assert.rejects(failed, /complete answer/);
});

test("local input queued behind an agent message never becomes the caller's answer", async () => {
	let aborted = 0;
	const session = sessionReply(
		{
			isIdle: () => true,
			send: () => {},
			abort: () => {
				aborted++;
			},
		},
		0,
		true,
	);
	const controller = new AbortController();
	const request = session.reply("agent question", undefined, controller.signal);
	session.userMessage(); // the agent's own message
	session.assistant("agent answer", "stop");
	session.userMessage(); // the local user's queued input starts
	assert.equal((await request).text, "agent answer"); // answered without waiting for the user's turn
	assert.equal(session.busy, true);
	assert.equal(session.answering, false); // the user can steer their own turn again
	session.assistant("private answer to the user", "stop");
	controller.abort();
	assert.equal(aborted, 0); // the caller cannot cancel the user's turn
	session.settled(false);
	assert.equal(session.busy, false);
	// Input arriving mid-work must not release a partial answer.
	const steered = session.reply("work", undefined, new AbortController().signal);
	session.userMessage();
	session.assistant("partial", "toolUse");
	session.userMessage();
	session.assistant("final", "stop");
	session.settled(false);
	assert.equal((await steered).text, "final");
});
