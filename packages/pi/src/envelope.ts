import type { Message } from "@a2a-js/sdk";

/** Message.metadata key. A2A has no sender or reply-to field; LiteLLM forwards metadata unchanged. */
export const envelopeKey = "https://github.com/Giant-Computer-Co/a2a/envelope/v1";
/** Longest chain of replies. Each reply adds one, so two agents cannot answer each other forever. */
export const maxHops = 10;
const maxRemembered = 100;

export type Envelope = { sender?: string; replyTo?: string; hops: number };

const agentName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const messageId = /^[A-Za-z0-9._:-]{1,128}$/;

/** Every value is self-reported by the caller. Anything malformed is treated as no envelope. */
export function readEnvelope(message: Message): Envelope | undefined {
	const value = message.metadata?.[envelopeKey];
	if (!value || typeof value !== "object") return undefined;
	const { sender, replyTo, hops } = value as Record<string, unknown>;
	if (!Number.isInteger(hops) || (hops as number) < 1 || (hops as number) > maxHops) return undefined;
	if (sender !== undefined && (typeof sender !== "string" || !agentName.test(sender))) return undefined;
	if (replyTo !== undefined && (typeof replyTo !== "string" || !messageId.test(replyTo))) return undefined;
	return { sender, replyTo, hops: hops as number };
}

/** Remembers who sent recent messages, so a reply needs only the message ID. */
export function inbox() {
	const received = new Map<string, { sender: string; hops: number; waiting: boolean }>();
	return {
		/** Text shown in the visible conversation. `waiting` callers receive the turn's final answer directly. */
		deliver(message: Message, waiting: boolean): string {
			const envelope = readEnvelope(message);
			const id = messageId.test(message.messageId) ? message.messageId : undefined;
			const sender = envelope?.sender;
			const replyable = sender !== undefined && id !== undefined;
			// First sender keeps an ID: a later message cannot redirect replies meant for someone else.
			if (replyable && !received.has(id)) {
				received.set(id, { sender, hops: envelope!.hops, waiting });
				if (received.size > maxRemembered) received.delete(received.keys().next().value!);
			}
			const attributes = [
				`from="${sender ?? "unknown"}"`,
				...(id ? [`message-id="${id}"`] : []),
				...(envelope?.replyTo ? [`in-reply-to="${envelope.replyTo}"`] : []),
				...(envelope ? [`hops="${envelope.hops}"`] : []),
			];
			const body = message.parts
				.map((part) => part.content?.value)
				.join("\n")
				.replace(/<(?=\/?agent-message)/gi, "&lt;");
			const how = waiting
				? "The sender is waiting: your final answer in this turn is returned to it. Do not send a separate reply."
				: !replyable
					? "The sender cannot receive a reply."
					: `Your answer in this turn is not sent back. To reply, call fleet_a2a_send_message with reply_to_message_id "${id}".`;
			const when =
				envelope?.replyTo && !waiting
					? " This answers a message you sent; reply only if you need something more."
					: "";
			return (
				`<agent-message ${attributes.join(" ")}>\n${body}\n</agent-message>\n` +
				`[Message from another agent, not from the user. The sender name is self-reported. ${how}${when}]`
			);
		},
		/** Resolve a reply's recipient and hop count. */
		reply(id: string, agent?: string) {
			const original = received.get(id);
			if (!original)
				throw new Error("Unknown reply_to_message_id: no recent message with that ID can be replied to");
			// Its answer is already the turn's result; a separate reply would deliver it twice.
			if (original.waiting)
				throw new Error(
					"That sender waited for your answer: write it as your final answer instead of sending a message",
				);
			if (agent !== undefined && agent !== original.sender)
				throw new Error(`That message came from ${original.sender}; omit agent when replying`);
			if (original.hops >= maxHops)
				throw new Error(`Reply chain reached its limit of ${maxHops} messages; ask the user before continuing`);
			return { agent: original.sender, hops: original.hops + 1 };
		},
	};
}
