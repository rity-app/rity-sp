# Format, check, build, package zip, and refresh graphify (default)
default: fmt zip
    @if command -v graphify >/dev/null 2>&1; then graphify update .; fi

# Install dependencies and git hooks
setup:
    pnpm install
    pnpm exec lefthook install

# Start Vite+ HMR dev server (e.g. `just dev` or `just dev 9000`)
dev port="8765":
    pnpm exec vp dev --host 127.0.0.1 --port {{port}}

# Fast inner-loop check: format, svelte-check, and tests
quick: fmt
    pnpm run typecheck:svelte
    pnpm exec vp test run

# Auto-format and apply safe lint fixes
fmt:
    pnpm exec vp check --fix

# Full read-only verification (lint, types, deadcode, tests, security)
check:
    pnpm exec vp check
    pnpm run typecheck:svelte
    pnpm exec knip
    pnpm exec vp test run
    pnpm run scan:secrets
    @if command -v trivy >/dev/null 2>&1; then pnpm run scan:vulns; fi

# Run Vitest suite (optional filter, e.g. `just test plan-diff`)
test *args:
    pnpm exec vp test run {{args}}

# Run Vitest in interactive watch mode
test-watch:
    pnpm exec vp test

# Run LLM eval harness (e.g. `just eval --suite regression`)
eval *args:
    node evals/runner.ts {{args}}

# Run built-in A/B context benchmark
eval-ab preset="trim-vs-keep" trials="3" suite="context-ab":
    node evals/runner.ts --suite {{suite}} --trials {{trials}} --ab-builtin {{preset}}

# Run multi-model eval matrix across all suites
eval-matrix models="openai/gpt-4o-mini,deepseek/deepseek-v4.1-flash" trials="2":
    node evals/runner.ts --suite all --models {{models}} --trials {{trials}}

# Build standalone index.html and plugin.js
build:
    pnpm exec vp build
    pnpm exec vp build --config vite.host.config.ts

# Build @rity/embed library bundle (ESM + CSS) into dist-embed/
build-embed:
    pnpm exec vp build --config vite.embed.config.ts

# Check, build, and create rity-sp.zip
zip: check build
    node scripts/package.js

# Check, build, and create max-compression release zip
zip-max: check build
    node scripts/package.js --level 9 --verbose

# List files and sizes in the release package
inspect-zip:
    node scripts/package.js --list

# Bump version in package.json and manifest.json (no git tag/commit)
bump version:
    pnpm version {{version}} --no-git-tag-version

# Remove generated build artifacts
clean:
    rm -rf index.html plugin.js rity-sp.zip dist-embed
