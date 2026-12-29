// The HTTP listener with a host's own SDK request handler instead of a Durable conversation.
import { AgentCard, Message } from "@a2a-js/sdk";
import { UnsupportedOperationError } from "@a2a-js/sdk/errors";
import { type A2AServed, createA2AServer } from "@giant-computer/a2a-durable";
import { expect, onTestFinished, test } from "vitest";
import { listen, token } from "./support.ts";

test("serves a handler that only stores messages", async () => {
	const stored: string[] = [];
	const unsupported = () => {
		throw new UnsupportedOperationError();
	};
	const card = AgentCard.fromJSON({ name: "inbox", description: "Stores messages", version: "1", skills: [] });
	const inbox: A2AServed = {
		card,
		getAgentCard: async () => card,
		async sendMessage({ message }) {
			stored.push(message!.messageId);
			return Message.fromJSON({ role: "ROLE_AGENT", messageId: "r", contextId: "c", parts: [{ text: "Stored" }] });
		},
		getAuthenticatedExtendedAgentCard: unsupported,
		sendMessageStream: unsupported,
		resubscribe: unsupported,
		getTask: unsupported,
		listTasks: unsupported,
		cancelTask: unsupported,
		createTaskPushNotificationConfig: unsupported,
		getTaskPushNotificationConfig: unsupported,
		listTaskPushNotificationConfigs: unsupported,
		deleteTaskPushNotificationConfig: unsupported,
	};
	const server = createA2AServer(inbox, { token });
	onTestFinished(() => void server.close());
	const base = `http://127.0.0.1:${await listen(server)}`;
	const send = (authorization: string) =>
		fetch(`${base}/a2a`, {
			method: "POST",
			headers: { authorization, "content-type": "application/json", "a2a-version": "1.0" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "SendMessage",
				params: { message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "hi" }] } },
			}),
		});
	expect((await send("Bearer wrong")).status).toBe(401);
	expect(await (await send(`Bearer ${token}`)).text()).toContain("Stored");
	expect(stored).toEqual(["m1"]);
});
