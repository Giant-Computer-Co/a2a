# @giant-computer/a2a-core

What the A2A packages share: the config file and credentials, the message envelope, sending, and registration with a LiteLLM gateway. `a2a-pi` and `a2a-durable` include it; install it yourself only if you need it alone, for example to register agents from your own service.

## Config file

`~/.config/a2a/config.json`, or the path in `A2A_CONFIG`. It must be writable only by you, because it names programs to run and servers to trust. It holds no keys. Unknown settings are errors.

| Setting | Meaning |
| --- | --- |
| `gateway` | HTTPS origin that serves `/a2a/<agent>/` and `/v1/agents`. Required |
| `registry` | HTTPS origin that accepts registrations. Needed only to register |
| `teamId` | LiteLLM team granted discovery. Without it, no grant is made |
| `accessGroupId` | Grant through this LiteLLM access group instead of editing the team. Needs `teamId` |
| `localDocker` | `true` to use a gateway in Docker at `127.0.0.1:4000`, instead of `gateway` and `registry` |
| `callbackCommand` | Program that makes a registered session reachable, for machines whose address only their host knows. See [`a2a-pi`](../pi/README.md#callback-command) |
| `credentials` | Where keys come from. Required |

`credentials.messagingKey` lists and calls agents. `credentials.registrationKey` adds and removes them, and is fetched only when registering.

### `file`

Paths to private files (`chmod 600`):

```json
{ "provider": "file", "messagingKey": "~/.config/a2a/key", "registrationKey": "~/.config/a2a/admin-key" }
```

### `command`

Programs that print a key, as argument lists. No shell is used. This suits password managers and other secret stores:

```json
{ "provider": "command", "messagingKey": ["op", "read", "op://vault/a2a/key"] }
```

### `openbao`

Keys in [OpenBao](https://openbao.org) or a compatible Vault server, from a KV version 2 store:

```json
{
  "provider": "openbao",
  "address": "https://vault.example.com",
  "auth": { "method": "approle", "identityFile": "~/.config/a2a/approle.json", "policy": "a2a", "maxTokenSeconds": 60 },
  "messagingKey": { "path": "secret/data/a2a/messaging", "field": "api_key" },
  "registrationKey": { "path": "secret/data/a2a/registration", "field": "api_key" }
}
```

| `auth` setting | Meaning |
| --- | --- |
| `method` | `approle` or `jwt` |
| `identityFile` | `approle`: private JSON file with `role_id` and `secret_id` |
| `role`, `jwtCommand` | `jwt`: the role, and a program that prints a JWT, as an argument list |
| `mount` | Where the method is mounted. Defaults to the method's name |
| `policy` | Refuse the login unless its token has exactly this policy |
| `maxTokenSeconds` | Refuse the login if its token lasts longer than this |

A key can have its own `auth` when the two need different logins. Each read logs in again; no token is kept.

Messaging keys stay in memory for up to five minutes and are fetched again if the gateway refuses one.

## Add a provider

Implement `CredentialProvider`: return the key for a purpose, with an expiry if you know it. Add it to `createProvider` and to the config parser. Applications can also pass their own provider in code.
