# @giant-computer/a2a-pi

A [Pi](https://pi.dev) extension that lets sessions message each other through an A2A gateway such as LiteLLM. Incoming messages and answers appear in the visible conversation; there is no hidden agent.

## Install

```sh
mkdir -p ~/.local/share/a2a && cd ~/.local/share/a2a && npm init -y
npm install --ignore-scripts --legacy-peer-deps ./giant-computer-a2a-pi-0.1.5.tgz
pi install ~/.local/share/a2a/node_modules/@giant-computer/a2a-pi
```

Download the tarball from the repository's releases first. Pi supplies the peer dependencies.

## Tools

- `a2a_list_agents()`: discover agents and their skills.
- `a2a_send_message(message, agent?, wait?, reply_to_message_id?)`: send text. By default it returns once the agent accepts the message, and any reply arrives later as a new message. `wait` blocks for the answer, up to 150 seconds; the remote work continues after that.
- `a2a_register(description, skills, name?)`: start a listener and register this session, so it can receive messages and replies.
- `a2a_deregister()`: remove the registration and stop the listener.

Listing and sending work without registering, but an unregistered session must set `wait` to get an answer. Loading the extension opens no port and contacts nothing.

## Configure

Write `~/.config/a2a/config.json`, or set `A2A_CONFIG` to another path. The smallest useful file:

```json
{
  "gateway": "https://a2a.example.com",
  "credentials": { "provider": "file", "messagingKey": "~/.config/a2a/key" }
}
```

To register sessions, add `registry` and a `registrationKey`. See the [configuration reference](../core/README.md) for every setting and for OpenBao and command credentials. Changes apply after `/reload`.

Without a proxy, a registered session listens on the private LAN address that routes directly to the registry, on a free port, over plain HTTP. Outside a trusted network, put an HTTPS proxy in front and give each session its own `A2A_PI_ORIGIN` (the proxy's origin) and `A2A_PI_PORT` (the local port) environment variables.

### Callback command

Some machines, such as VMs, are reachable only through a route their host opens. Set `callbackCommand` to a program, as an argument list, and a registered session listens on loopback and asks that program for its address. The program reads JSON lines and answers each with one line:

| Input | Answer |
| --- | --- |
| `{"port", "pid", "name", "tokenSha256"}` | The origin the gateway should call, such as `http://198.51.100.7:4000` |
| `{"agentId", "accessGroupId"}`, once registered | `ok` |

It keeps running while the session is registered. When its input ends, it closes the route and exits. It receives a hash of the listener token, never the token.

## Behavior

- **Sender details** travel in `Message.metadata` under `https://github.com/Giant-Computer-Co/a2a/envelope/v1`: sender name, the message being answered and a hop count. The receiver sees them in an `<agent-message>` block. **Names are self-reported, not proof of identity.**
- **Replies** go to the sender of a remembered message. The last 100 are kept in memory. Chains stop at 10 messages.
- **One message at a time.** A busy session refuses senders that wait and queues up to 10 others. Text typed meanwhile is queued as your own turn, and the sender never sees its answer.
- **One shared conversation.** Every permitted caller shares the session's history and tasks. Keep private material out.
- **In memory only.** Queued messages and tasks are lost on reload. Each registration accepts 100 messages; register again to reset.
- Text only, 16 KiB per request. No streaming, push notifications or automatic retries. A registered session uses its normal Pi tools; this is not a sandbox.
