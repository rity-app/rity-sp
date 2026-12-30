# Contributing

Pull requests, bug reports, and feature discussions are welcome.

## Development setup

Requirements: Node.js 24+, `pnpm`, and optionally [`just`](https://github.com/casey/just).

```bash
just setup   # installs dependencies and enables git hooks
just dev     # starts local HMR preview with mock PluginAPI (supports ?theme=light, ?empty=1, ?demo=plan)
just check   # runs formatting, Oxlint, svelte-check, Knip, Vitest, Gitleaks, and Trivy
```

Without `just`, run `pnpm install`, `pnpm run dev`, and `pnpm run check && pnpm run build`.

## Code guidelines

- Keep TypeScript strict: no `any`, non-null assertions (`!`), `@ts-ignore`, or lint suppressions in `src/`.
- Use Svelte 5 Runes (`$state`, `$derived`, `$effect`, `$props`) and co-locate component CSS in `<style>` blocks using `--chat-*` tokens from `styles/tokens.css`.
- Add or update Vitest tests under `test/` for behavior changes and bug fixes.
- Do not commit generated build artifacts (`index.html`, `plugin.js`, `*.zip`) or secrets.

## Contribution license

This project is licensed under the [PolyForm Internal Use License 1.0.0](LICENSE), with an additional permission explicitly granting personal, non-commercial use by individuals. Forking this repository on GitHub solely to submit pull requests back to `rity-app/rity-sp` is permitted.

By submitting a pull request, you confirm that:

1. You have the right to submit the contribution.
2. You retain copyright to your contribution.
3. You grant the project maintainer a perpetual, worldwide, non-exclusive, royalty-free, irrevocable license to use, modify, distribute, and relicense your contribution (including for commercial distributions).

**BYOK promise:** Bring-your-own-key (BYOK) usage of this plugin will remain free forever, and community contributions will never be moved behind a paywall.
