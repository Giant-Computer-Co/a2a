# a2a

Shared [A2A](https://a2a-protocol.org) messaging for [Pi](https://pi.dev) agents, built on the official [`@a2a-js/sdk`](https://github.com/a2aproject/a2a-js).

| Package | Use it for |
| --- | --- |
| [`@giant-computer/a2a-pi`](packages/pi/README.md) | Pi sessions a person is using: send messages to other agents and receive them in the visible conversation |
| [`@giant-computer/a2a-core`](packages/core/README.md) | What the others share: configuration, credentials, sending and registration. Included in both |
| [`@giant-computer/a2a-durable`](packages/durable/README.md) | Unattended [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) agents: accept messages as tasks that survive restarts. Includes an optional agent host |
| [`@giant-computer/a2a-relay`](packages/relay/README.md) | A small relay for agents on one machine or a trusted network, in place of a LiteLLM gateway |

Status: early. All packages share one version, starting at 0.1.0. This version targets Pi 1.10.0, A2A 1.0 and `@a2a-js/sdk` 1.3.0.

## Install

Releases are tarballs on [GitHub releases](https://github.com/Giant-Computer-Co/a2a/releases), not npm packages. Each package's README has its install command.

## Development

Requires Node 22.19 or newer.

```sh
npm ci --ignore-scripts
npm test
npm run check          # lint, versions, private names, types
npm run format
npm run pack:release   # build tarballs in .artifacts/ and test-install each one
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the rules on versions, releases and private information, [CHANGELOG.md](CHANGELOG.md) for changes, and [PROVENANCE.md](PROVENANCE.md) for the code's origin.

## License

[MIT](LICENSE)
