# Security policy

## Reporting a vulnerability

If you find a security issue (such as XSS, credential leakage, or unsafe tool execution), report it privately instead of opening a public issue:

- Email `lucasgh@mailbox.org`
- Or use GitHub's private vulnerability reporting on this repository if enabled

Include reproduction steps and both the plugin version and Super Productivity version.

## Data handling

- **API keys:** Stored locally per provider using `PluginAPI.setSecret()`, which keeps secrets local-only and unsynced (currently unencrypted at rest in Super Productivity, and purged automatically on plugin uninstall). `localStorage` is used only as a fallback when `setSecret()` is unavailable or fails. Keys are excluded from `persistDataSynced()` cloud sync data and diagnostic exports.
- **Synced data & chat history:** Conversations, settings, working memory, and custom skills sync by default via Super Productivity's configured sync (`persistDataSynced()`). You can disable chat history sync in **Settings → Import & Export**. Binary attachments (images and PDFs) stay in memory only and are never synced. API keys and MCP Bearer tokens are never synced.
- **LLM requests:** Prompts, attached files, active task/project/tag context, and working memory go straight from your client to whichever provider you configured (OpenRouter, Google AI Studio, or your custom endpoint). This plugin does not run an intermediary backend.
- **MCP servers:** User-configured MCP endpoints receive tool call arguments directly from the client. MCP Bearer tokens are stored locally via `PluginAPI.setSecret()` (with a `localStorage` fallback only when `setSecret()` is unavailable or fails) and are never synced or included in exports.
- **Diagnostic exports:** The diagnostic JSON export strips API keys, chat messages, task titles, and working memory, and redacts bearer/API tokens from recent error strings.
- **Markdown rendering:** Assistant replies and working memory are sanitized with `DOMPurify` using an allowlist for tags, attributes, and link protocols (`http:`, `https:`, `mailto:`).
