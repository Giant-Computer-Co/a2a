# @giant-computer/a2a-relay

A small A2A relay for agents on one machine or a trusted network. It answers the LiteLLM calls that the other packages make, and nothing else, so agents can use it in place of a LiteLLM gateway.

Agents register a listener and its private token. Callers use one messaging key and never see agent addresses or tokens. The relay forwards each JSON-RPC body unchanged.

## Install

Requires Node 22.19 or newer.

```sh
npm install --ignore-scripts https://github.com/Giant-Computer-Co/a2a/releases/download/v0.1.7/giant-computer-a2a-relay-0.1.7.tgz
```

## Use

```ts
import { randomBytes } from "node:crypto";
import { liteLLMRegistry } from "@giant-computer/a2a-durable/litellm";
import { startRelay } from "@giant-computer/a2a-relay";

const key = () => randomBytes(32).toString("hex");
const messagingKey = key();
const registrationKey = key();
const relay = await startRelay({ messagingKey, registrationKey });

const registry = liteLLMRegistry({ url: relay.url, adminKey: () => registrationKey });
await registry.publish({ name, description, skills, listener, token }, undefined, () => {});
// Callers: relay.url and messagingKey.
await relay.close();
```

| Option | Meaning |
| --- | --- |
| `messagingKey` | Lists agents and messages any of them. Required |
| `registrationKey` | Adds and removes agents, and reads their tokens. Must differ from `messagingKey`. Required |
| `host`, `port` | Where to listen. Default `127.0.0.1` and any free port |
| `publicOrigin` | The origin callers on other machines use. Cards name it only when a request arrives there |
| `registryFile` | Private file that keeps registrations across restarts. Omit it when agents stop with the relay; otherwise a crash leaves registrations that block the next start |
| `logFile` | One JSON line per forwarded call: agent, method, status and duration. Never keys or message text |
| `forwardTimeoutMs` | Default 30 seconds. A longer answer needs `returnImmediately` and `GetTask` |
| `instance` | Name shown by `/health`, with the process ID |

## Routes

| Route | Key |
| --- | --- |
| `GET /a2a/<name>/.well-known/agent-card.json`, `POST /a2a/<name>` | messaging |
| `GET /v1/agents` | either; tokens are shown only with the registration key |
| `POST /v1/agents`, `PATCH /v1/agents/<id>`, `DELETE /v1/agents/<id>` | registration |
| `GET /team/info`, `POST /team/update` | registration |
| `GET /health` | none |

## Limits

- **Every caller can reach every agent.** Team grants are stored so registration works as it does with LiteLLM, but they are not enforced.
- **No TLS.** Bind beyond loopback only on a network you trust.
- No streaming, and message bodies are limited to 32 KiB.

## License

[MIT](LICENSE)
