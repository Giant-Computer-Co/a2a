# @giant-computer/a2a-pi

A [Pi](https://pi.dev) extension that lets sessions message each other through an A2A gateway such as LiteLLM. Incoming messages and answers appear in the visible conversation; there is no hidden agent.

## Install

```sh
mkdir -p ~/.local/share/a2a && cd ~/.local/share/a2a && npm init -y
npm install --ignore-scripts --legacy-peer-deps ./giant-computer-a2a-pi-0.1.0.tgz
pi install ~/.local/share/a2a/node_modules/@giant-computer/a2a-pi
```

Download the tarball from the repository's releases first. Pi supplies the peer dependencies.

## Tools

- `fleet_a2a_list_agents()`: discover agents and their skills.
- `fleet_a2a_send_message(message, agent?, wait?, reply_to_message_id?)`: send text. By default it returns once the agent accepts the message, and any reply arrives later as a new message. `wait` blocks for the answer, up to 150 seconds; the remote work continues after that.
- `fleet_a2a_register(description, skills, name?)`: start a listener and register this session, so it can receive messages and replies.
- `fleet_a2a_deregister()`: remove the registration and stop the listener.

Listing and sending work without registering, but an unregistered session must set `wait` to get an answer. Loading the extension opens no port and contacts nothing.

## Configure

| Variable | Meaning |
| --- | --- |
| `A2A_GATEWAY_ORIGIN` | HTTPS origin that serves `/a2a/<agent>/` and `/v1/agents`. Required |
| `A2A_KEY_FILE` | File with the messaging key. Default `~/.config/a2a/key` |
| `A2A_REGISTRY_ORIGIN` | HTTPS origin for registration. Required to register |
| `A2A_ADMIN_KEY_FILE` | File with the registration key. Default `~/.config/a2a/admin-key` |
| `A2A_TEAM_ID` | LiteLLM team granted discovery. Without it, no grant is made |
| `A2A_PI_ORIGIN`, `A2A_PI_PORT` | HTTPS callback origin and local port, when a proxy fronts the listener |
| `A2A_LOCAL_DOCKER=1` | Use a gateway in local Docker at `127.0.0.1:4000`; no other addresses allowed |

Key files must be private (`chmod 600`). Without a proxy, the listener binds the private LAN address that routes directly to the registry, on a free port, over plain HTTP. Use a proxy outside a trusted network.

To use your own secret store or routing, write a small extension:

```ts
import { a2aExtension, type Gateway } from "@giant-computer/a2a-pi";

const gateway = (): Gateway => ({
	origin: "https://a2a.example.com",
	messagingKey: () => readKeyFromYourStore(),
	registration: async () => ({ registryUrl, adminKey, teamId, listener: { host, port: 0 } }),
});

export default a2aExtension(gateway);
```

## Behavior

- **Sender details** travel in `Message.metadata` under `https://github.com/Giant-Computer-Co/a2a/envelope/v1`: sender name, the message being answered and a hop count. The receiver sees them in an `<agent-message>` block. **Names are self-reported, not proof of identity.**
- **Replies** go to the sender of a remembered message. The last 100 are kept in memory. Chains stop at 10 messages.
- **One message at a time.** A busy session refuses senders that wait and queues up to 10 others. Text typed meanwhile is queued as your own turn, and the sender never sees its answer.
- **One shared conversation.** Every permitted caller shares the session's history and tasks. Keep private material out.
- **In memory only.** Queued messages and tasks are lost on reload. Each registration accepts 100 messages; register again to reset.
- Text only, 16 KiB per request. No streaming, push notifications or automatic retries. A registered session uses its normal Pi tools; this is not a sandbox.
