import type { Message } from "@a2a-js/sdk";
import { type ReplyAddress, renderMessage, replyTarget } from "@giant-computer/a2a-core";

const maxRemembered = 100;

/** Remembers who sent recent messages, so a reply needs only the message ID. */
export function inbox() {
	const received = new Map<string, ReplyAddress>();
	return {
		/** Text shown in the visible conversation. */
		deliver(message: Message, waiting: boolean): string {
			const { text, replyAddress } = renderMessage(message, waiting);
			// First sender keeps an ID: a later message cannot redirect replies meant for someone else.
			if (replyAddress && !received.has(message.messageId)) {
				received.set(message.messageId, replyAddress);
				if (received.size > maxRemembered) received.delete(received.keys().next().value!);
			}
			return text;
		},
		reply: (id: string, agent?: string) => replyTarget(received.get(id), agent),
	};
}
