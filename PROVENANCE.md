# Where this code came from

The first commit combines two earlier repositories, without their history. The relay and agent host came later from a third. All are by the same author.

| Package | Imported from | Commit |
| --- | --- | --- |
| `packages/pi` | `ipdelete/pi-a2a` 0.2.0 | `c14cc16` |
| `packages/core` | Sending, the envelope and the OpenBao login from `ipdelete/pi-a2a` 0.2.0; the LiteLLM registry from `agentland/pi-durable-a2a` 0.8.0; the config file and providers are new | `c14cc16`, `0176a94` |
| `packages/durable` | `agentland/pi-durable-a2a` 0.8.0 | `0176a94` |
| `packages/relay` | `Giant-Computer-Co/3x`, without its process management | `b32205f` |
| `packages/durable/src/host.ts` | `Giant-Computer-Co/3x`, made configurable | `b32205f` |

In the first commit, `packages/durable/src` was unchanged apart from the package name. In `packages/pi`, site-specific addresses and credentials became configuration, tool names lost their `fleet_` prefix, and the message envelope has a new identifier.
