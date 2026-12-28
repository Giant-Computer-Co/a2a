# Where this code came from

The first commit combines two earlier repositories, without their history. Both are by the same author.

| Package | Imported from | Commit |
| --- | --- | --- |
| `packages/pi` | `ipdelete/pi-a2a` 0.2.0 | `c14cc16` |
| `packages/core` | The OpenBao login in `ipdelete/pi-a2a` 0.2.0, made configurable; the rest is new | `c14cc16` |
| `packages/durable` | `agentland/pi-durable-a2a` 0.8.0 | `0176a94` |

`packages/durable/src` is unchanged apart from the package name. In `packages/pi`, site-specific addresses and credentials became configuration, tool names lost their `fleet_` prefix, and the message envelope has a new identifier.
