import assert from "node:assert/strict";
import {
	AgentCard,
	CancelTaskRequest,
	GetTaskRequest,
	ListTasksRequest,
	SendMessageRequest,
	TaskState,
} from "@a2a-js/sdk";
import { ServerCallContext } from "@a2a-js/sdk/server";
import { test } from "vitest";
import { gatewayTaskTransport } from "../src/gateway-tasks.ts";
import { sessionReply } from "../src/session-reply.ts";
import { sessionTasks } from "../src/tasks.ts";

const context = () => new ServerCallContext({ requestedVersion: "1.0" });
const request = () =>
	SendMessageRequest.fromJSON({
		message: { role: "ROLE_USER", messageId: crypto.randomUUID(), parts: [{ text: "work" }] },
		configuration: { returnImmediately: true },
	});

test("SDK task cancel waits for actual settlement and same store serves gateway adapter", async () => {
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
	const tasks = sessionTasks(AgentCard.fromJSON({ capabilities: {} }), session.reply, () => !session.busy);
	try {
		const task = await tasks.handler.sendMessage(request(), context());
		assert.ok("id" in task);
		assert.equal(task.status?.state, TaskState.TASK_STATE_WORKING);
		const waiting = SendMessageRequest.fromJSON({
			message: { role: "ROLE_USER", messageId: crypto.randomUUID(), parts: [{ text: "work" }] },
		});
		await assert.rejects(tasks.handler.sendMessage(waiting, context()), /busy/); // a caller that waits is still refused
		let done = false;
		const cancellation = tasks.handler
			.cancelTask(CancelTaskRequest.fromJSON({ id: task.id }), context())
			.then((t) => {
				done = true;
				return t;
			});
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(aborted, 1);
		assert.equal(done, false);
		assert.equal(session.busy, true);
		session.settled(true);
		assert.equal((await cancellation).status?.state, TaskState.TASK_STATE_CANCELED);
		const transport = gatewayTaskTransport(tasks.handler);
		const result = await transport(
			JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: task.id } }),
			context(),
		);
		assert.ok("result" in result);
		const list = await transport(
			JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tasks/list", params: {} }),
			context(),
		);
		assert.ok("result" in list);
		const recovery = await tasks.handler.sendMessage(request(), context());
		assert.ok("id" in recovery);
		session.assistant("done", "stop");
		session.settled(false);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(
			(await tasks.handler.getTask(GetTaskRequest.fromJSON({ id: recovery.id }), context())).status?.state,
			TaskState.TASK_STATE_COMPLETED,
		);
		await assert.rejects(
			tasks.handler.cancelTask(CancelTaskRequest.fromJSON({ id: recovery.id }), context()),
			/cancelable/,
		);
		const firstPage = await tasks.handler.listTasks(ListTasksRequest.fromJSON({ pageSize: 1 }), context());
		assert.equal(firstPage.tasks.length, 1);
		assert.ok(firstPage.nextPageToken);
		const nextPage = await tasks.handler.listTasks(
			ListTasksRequest.fromJSON({ pageSize: 1, pageToken: firstPage.nextPageToken }),
			context(),
		);
		assert.equal(nextPage.tasks.length, 1);
		assert.notEqual(firstPage.tasks[0].id, nextPage.tasks[0].id);
		const raced = await tasks.handler.sendMessage(request(), context());
		assert.ok("id" in raced);
		const cancelRace = tasks.handler.cancelTask(CancelTaskRequest.fromJSON({ id: raced.id }), context());
		session.assistant("completion racing cancellation", "stop");
		session.settled(false);
		assert.equal((await cancelRace).status?.state, TaskState.TASK_STATE_CANCELED);
		const failed = await tasks.handler.sendMessage(request(), context());
		assert.ok("id" in failed);
		session.assistant("partial", "error");
		session.settled(false);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(
			(await tasks.handler.getTask(GetTaskRequest.fromJSON({ id: failed.id }), context())).status?.state,
			TaskState.TASK_STATE_FAILED,
		);
		const stopping = await tasks.handler.sendMessage(request(), context());
		assert.ok("id" in stopping);
		const closing = tasks.close();
		assert.equal(session.busy, true);
		await assert.rejects(tasks.handler.sendMessage(request(), context()), /stopping/);
		session.settled(true);
		await closing;
		assert.equal(
			(await tasks.handler.getTask(GetTaskRequest.fromJSON({ id: stopping.id }), context())).status?.state,
			TaskState.TASK_STATE_CANCELED,
		);
	} finally {
		session.settled(true);
		await tasks.close();
		session.close();
	}
});

test("a message that returns immediately is queued while pi is busy and runs, in order, once pi is idle", async () => {
	const sent: string[] = [];
	let idle = false;
	const session = sessionReply(
		{
			isIdle: () => idle,
			send: (text) => {
				sent.push(text);
				idle = false;
			},
			abort: () => {},
		},
		0,
		true,
	);
	const tasks = sessionTasks(AgentCard.fromJSON({ capabilities: {} }), session.reply, () => idle && !session.busy);
	const notify = (text: string) =>
		SendMessageRequest.fromJSON({
			message: { role: "ROLE_USER", messageId: crypto.randomUUID(), parts: [{ text }] },
			configuration: { returnImmediately: true },
		});
	const state = async (id: string) =>
		(await tasks.handler.getTask(GetTaskRequest.fromJSON({ id }), context())).status?.state;
	try {
		// The visible user's own turn is running: both reports are accepted, neither is delivered yet.
		const first = await tasks.handler.sendMessage(notify("report one"), context());
		assert.ok("id" in first);
		const second = await tasks.handler.sendMessage(notify("report two"), context());
		assert.ok("id" in second);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(sent, []);
		assert.equal(await state(first.id), TaskState.TASK_STATE_WORKING);
		// The user's turn ends: the first report is delivered and answered, then the second.
		idle = true;
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(sent, ["report one"]);
		session.assistant("ack one", "stop");
		idle = true;
		session.settled(false);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(sent, ["report one", "report two"]);
		session.assistant("ack two", "stop");
		idle = true;
		session.settled(false);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(await state(first.id), TaskState.TASK_STATE_COMPLETED);
		assert.equal(await state(second.id), TaskState.TASK_STATE_COMPLETED);
	} finally {
		idle = true;
		session.settled(true);
		await tasks.close();
		session.close();
	}
});

test("the message queue is bounded", async () => {
	const session = sessionReply({ isIdle: () => false, send: () => {}, abort: () => {} }, 0, true);
	const tasks = sessionTasks(AgentCard.fromJSON({ capabilities: {} }), session.reply, () => false);
	try {
		for (let i = 0; i < 10; i++) await tasks.handler.sendMessage(request(), context());
		await assert.rejects(tasks.handler.sendMessage(request(), context()), /queue is full/);
	} finally {
		await tasks.close();
		session.close();
	}
});
