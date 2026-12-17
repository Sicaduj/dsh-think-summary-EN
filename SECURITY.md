# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems. Use GitHub's private
vulnerability reporting on this repository (Security → Report a vulnerability). You can expect
an acknowledgement within a few days.

## Scope and threat model

This plugin runs inside your DeepSeek Harness process and adds one local HTTP endpoint.
It is deliberately small, but three areas are worth knowing:

### 1. Local endpoint

- `GET /dsh-think-summary/status` — counters and active configuration, no secrets.
- `GET /dsh-think-summary/debug` — the reasoning-effort levels the configured model exposes
  and the effort level chosen by this plugin.
- `POST /dsh-think-summary/summarize` — the only route that spends money.

Mitigations:

- requests are rejected unless they originate from loopback;
- request bodies are capped at 512 KB;
- `summarize` requires `POST`;
- at most `maxConcurrentCalls` model calls run concurrently (default two), at most
  `maxConcurrentRequests` browser requests are in flight (default three), and both a per-session
  and a per-process call ceiling apply;
- if Harness exposes `connection.requestRejection`, it is consulted first.

A local process running as your user can still call `summarize` and consume budget up to those
ceilings. That is why the ceilings exist.

### 2. Data leaving the machine

Reasoning text is sent to the **provider you configure** (`config.provider` / `config.model`).
By default this is the official DeepSeek API route (`deepseek-official` / `deepseek-flash`).
No other network calls are made. Summaries are cached on disk at
`~/.dsh/storages/think-summary-en/cache.json`; delete that file to remove them.

### 3. Renderer shadowing

The client registers a replacement for the `assistant-step` chat node. It renders text,
reasoning, and images from the node payload and never injects remote content. Markdown is
rendered by Harness's own `MarkdownText` component, so its sanitisation applies unchanged.
An error boundary degrades a failing render to plain text.

### 4. Settings writes

The Settings form uses Harness's own `configForms` service and Host config editor. Edits are
validated by the exported `Config` schema and written to the active profile's
`cordis.patch.yml`; the plugin adds no settings-related HTTP endpoint and stores no secrets.

## Supported versions

Only the latest published version is supported. Harness versions outside the range declared
in `package.json` (`engines.dsh`) are untested.
