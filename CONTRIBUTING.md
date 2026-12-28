# Contributing

## Rules

- **Use the official SDK.** Check what `@a2a-js/sdk` exports before writing protocol code. Any workaround needs a reason, a test and a condition for removing it.
- **Fix shared code here,** not in a copy. Applications install releases and import only public exports.
- **Keep changes small** and test behavior, not implementation.
- **Credential providers** implement `CredentialProvider` in `packages/core` and need no plugin loading. One that needs a large SDK belongs in its own package. Errors must never include keys, server responses or command output.
- **Tests stay local.** They use local listeners and no credentials or external services.

## Private information

This repository is public. Never commit internal host names, addresses, team or key identifiers, secret paths, or credentials, in files or commit messages. Site-specific settings belong in configuration or a private extension.

- `npm run check:private` refuses names matched by a private list, read from `A2A_PRIVATE_PATTERNS` or `~/.config/a2a/private-patterns`. The list is never committed, because it would reveal the names. Without a list, the check is skipped.
- Merging on GitHub writes a commit with your account's primary email. Turn on "Keep my email addresses private" in your GitHub email settings first, or land by fast-forward: `git push origin <branch>:main`.
- CI also runs [gitleaks](https://github.com/gitleaks/gitleaks) over the full history.
- Use `example.test` names and `198.51.100.0/24` addresses in tests and examples.

## Versions

All packages share one version and are released together; do not mix versions. While the version is `0.x`, a breaking change bumps the minor version and anything else bumps the patch version. These are the public contract:

- package names, exports and supported Pi versions
- tool names, parameters and defaults
- the config file, environment variables, and the `Gateway` and `CredentialProvider` interfaces
- `a2a-durable`'s stored format

The message envelope has its own version in its identifier. Change it only when the format changes; prefer adding optional fields.

Dependencies are exact versions. Target the newest Pi version we deploy, not the newest published.

## Release

1. In a pull request, set the version in every `packages/*/package.json` and `packages/pi/src/version.ts`, run `npm install --package-lock-only --ignore-scripts`, and date the changelog entry. `npm run check:versions` finds mistakes.
2. After merging, tag that commit `v<version>` and push the tag. CI builds, tests and publishes the tarballs.

Never move or reuse a published tag. Releasing does not deploy anything.
