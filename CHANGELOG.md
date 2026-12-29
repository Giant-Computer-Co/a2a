# Changelog

All packages share one version.

## [Unreleased]

## [0.1.7] - 2026-12-29

- Publishing an agent again updates a changed description or skills in place, keeping its ID and token. The relay accepts the same update.

## [0.1.6] - 2026-12-29

- Fixed messages sent in one step arriving out of order ([#9](https://github.com/Giant-Computer-Co/a2a/issues/9)). The A2A tools now run one at a time.
- Fixed agents being listed but unreachable when another process registered at the same moment ([#10](https://github.com/Giant-Computer-Co/a2a/issues/10)). Registering takes one to two seconds longer, to check that the grant stayed.

## [0.1.5] - 2026-12-29

- Fixed `a2a_deregister` hanging when a session calls it while answering another agent's message ([#7](https://github.com/Giant-Computer-Co/a2a/issues/7)). The sender gets an error, and the turn continues.

## [0.1.4] - 2026-12-29

- Fixed sends failing with `Unknown contextId` after the receiving session restarted or registered again ([#5](https://github.com/Giant-Computer-Co/a2a/issues/5)).

## [0.1.3] - 2026-12-28

- New `callbackCommand` setting: a program that makes a session reachable on machines whose address only their host knows, such as VMs.
- `sessionListener` moved to `@giant-computer/a2a-core`, for hosts without the Pi extension. `@giant-computer/a2a-pi` still exports it.

## [0.1.2] - 2026-12-28

- The message envelope can say `noReply`, for services that send but take no messages. Receivers see the sender's name and that it cannot be answered.
- `createA2AServer` and `createA2AHttpHandler` serve any SDK request handler that has an Agent Card, not only `A2AHandler`.
- `@giant-computer/a2a-core` exports `reachableListener`, the check `publish` makes, so a host can fail before it starts an agent.

## [0.1.1] - 2026-12-28

- New package `@giant-computer/a2a-relay`: a small relay for agents on one machine or a trusted network. It accepts the same registrations as LiteLLM.
- `@giant-computer/a2a-durable/host`: starts an agent from a definition and owns its state, listener, registration and shutdown. It needs `@earendil-works/pi-coding-agent`, now an optional peer dependency.

## [0.1.0] - 2026-12-28

First version of the combined repository.

- `@giant-computer/a2a-pi`: visible Pi sessions. Tools are `a2a_list_agents`, `a2a_send_message`, `a2a_register` and `a2a_deregister`.
- `@giant-computer/a2a-core`: one config file, with keys from private files, a command, or OpenBao; the message envelope, sending, and one LiteLLM registry for both packages.
- `@giant-computer/a2a-durable`: Pi Durable agents, which can now show who sent a message and reply to it, including after a restart.

Changes for users of `pi-durable-a2a` 0.8.0:

- The send tool is `a2a_send_message` instead of `a2a_send`. It tells the model that the message was delivered, not a task ID; hosts still get the task ID from `observe`, whose `state` field is gone. Set `sender` so recipients can reply.
- `liteLLMRegistry` takes `adminKey`, a function, instead of `adminKeyFile`. `teamId` and `grantLockDirectory` are optional.
- Stored tasks remain readable; no migration is needed.

Changes for users of `pi-a2a` 0.2.0:

- Registration can no longer leave a LiteLLM team's grant list empty, which LiteLLM reads as access to every agent.
- The message envelope has a new identifier, `https://github.com/Giant-Computer-Co/a2a/envelope/v1`.
