# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-12-29

DeepSeek Harness `0.4.1-alpha.1` compatibility release.

### Added

- Editable **Maximum summary characters** setting (`maxProgressChars`, default 240, range
  40–4000) in Settings → Think Summary, exposed as a volatile host Config field. The summary
  prompt and output parser both honor the current value, and the cache key changes when a
  non-default cap is used so a raised limit regenerates previously trimmed summaries.
- Editable **Rate limiting** settings for the client sliding window: `rateLimit` (default 60,
  range 1–10000), `rateWindowMs` (default 600000 ms, range 1000–3600000), and `rateRetryMs`
  (default 60000 ms, range 1000–600000). The browser follows live settings-form updates.
- Editable **Concurrency** settings: `maxConcurrentRequests` (default 3, range 1–64) caps
  simultaneous browser summary requests, and `maxConcurrentCalls` (default 2, range 1–64) caps
  simultaneous host calls to the configured model. Excess work waits in a FIFO queue, and saved
  changes apply live.
- Editable **Summary appearance** settings for the Thinking summary text only: font family
  (optional CSS `font-family`, empty inherits the UI font), font size, font weight, font style,
  line height, and text color (optional 6-digit hex color, empty inherits the theme text color).
  The heading, status labels, and expanded raw reasoning keep their original styling. The
  Summary appearance card includes a live preview that reflects the unsaved draft values before
  Save, and reverts to the saved values when Discard is chosen. Changes save through the
  volatile host Config and update rendered rows live.

### Changed

- Updated DSH compatibility declarations (`engines.dsh` and `dsh.compatibility.dsh`) to
  `^0.4.1-alpha.1`, targeting DeepSeek Harness `0.4.1-alpha.1` on the `web` and `desktop`
  profiles.
- Aligned the Client plugin with the DSH 0.4.1 slot contracts: the shadowed `assistant-step`
  registration declares the `chat` locale seat, follows the `usePresentation` folded-replies
  policy for inline reasoning visibility, and imports Markdown primitives from the canonical
  `@deepseek-ai/dsh-client-ui-primitives/client` subpath.
- Host route registration now uses WebServer `auth: 'required'` admission and registers
  through `ctx.effect`, so plugin reload or recomposition disposes the old route before the
  same prefix registers again. Removed the retired `connection.requestRejection` fallback.
- Updated `@deepseek-ai/schemastery` to `^3.21.1-alpha.1` to match the DSH 0.4.1 release line.
- Assistant-step image blocks use a small `loadImage` fallback when the shadowed slot entry
  does not expose `renderSlot`.

### Fixed

- Saved summary appearance settings now render on Thinking summaries in chat. Rendered rows
  receive the same inline typography and color styles as the Settings preview instead of
  relying on root CSS variables that did not take effect in the conversation view.
- Hot-reloaded Client bundles refresh their injected stylesheet, and the Settings form
  subscription is disposed with the plugin lifetime.

[0.6.0]: https://github.com/Sicaduj/dsh-think-summary-EN/releases/tag/v0.6.0

## [0.5.0] - 2026-12-17

### Added

- Editable **Think Summary** Settings page in the DSH Settings sidebar, with an icon, live
  validation, Save changes, Discard, read-only, loading, and unavailable states.
- Editable provider, model, enabled switch, input/output limits, timeout, and call ceilings.
  The page also appears as the **Configure** form on the Plugins page for the bundle row.
- Exported Schemastery `Config` schema with volatile runtime fields, using
  `@deepseek-ai/schemastery` as a runtime dependency so DSH's settings service can expose the
  form and validate writes.
- Client plugin now injects `configForms` and declares `@deepseek-ai/dsh-client-ui-settings`
  in `dsh.client.inject`.

### Changed

- Host runtime preferences are read live from Cordis volatile config, so saved Settings edits
  apply immediately without restarting the plugin.
- Staged settings edits capture the base revision and baseline when editing begins. If another
  editor saves first, Save fails with conflict guidance and keeps the draft instead of
  reverting the concurrent change. The editable `minChars` range starts at 160, matching the
  client-side minimum, and rows skipped as too short explain the threshold in their tooltip.
- `cacheFile` remains a boot-time configuration field and is intentionally not shown in the
  live Settings form.
- Added host tests for Config defaults/validation and live volatile updates, plus client tests
  for settings registration, save/discard/error/read-only/unavailable behavior.
- CI now installs dependencies with `npm ci` before running checks.

[0.5.0]: https://github.com/Sicaduj/dsh-think-summary-EN/releases/tag/v0.5.0

## [0.4.0] - 2026-12-17

English conversion of [Drifter-yh/dsh-think-summary](https://github.com/Drifter-yh/dsh-think-summary)
v0.3.0.

### Changed

- Renamed the package to `dsh-think-summary-en`, and updated the client module ID, CSS
  namespace, repository metadata, and installation documentation for
  `Sicaduj/dsh-think-summary-EN`.
- Translated the host prompt, parser, runtime errors/logs, client UI labels/tooltips,
  comments, and all user documentation into English. The built-in Chinese README and the
  upstream npm publishing workflow were removed; publication is now GitHub-only.
- The system prompt now targets English reasoning traces and asks for one or two natural
  English progress sentences (at most 45 words, no bullets, code, or Markdown).
- The progress parser now handles English sentence punctuation, preserves decimals and common
  abbreviations, strips headings/labels such as `Progress:`, joins the first two sentences,
  and caps output at 240 characters on a word boundary.
- Changed default route to the official DeepSeek API Flash model:
  `provider: deepseek-official`, `model: deepseek-flash` (displayed as DeepSeek-V4.1-Flash).
  The host selects the model's lowest reasoning effort (`off` on the official route).
- Changed default `maxInputChars` to `12000` in both code and bundle configuration. Clamping
  now strictly respects the configured length.
- Moved the persisted cache to `~/.dsh/storages/think-summary-en/cache.json`, and bumped the
  prompt/cache namespace to `progress-en-v1` so stale Chinese summaries are never reused.
- Raised `maxOutputTokens` code default to `2000` to match the bundle configuration.
- Updated DSH compatibility declarations to `^0.3.0-rc.2`.
- Added host tests covering English prompt/parser behavior, defaults, clamping, cache
  invalidation, and English errors, plus client English UI assertions.

[0.4.0]: https://github.com/Sicaduj/dsh-think-summary-EN/releases/tag/v0.4.0

## [0.3.0] - 2026-12-13

Upstream release by Drifter-yh.

### Changed

- Targets Harness `^0.3.0-rc.1`; 0.2.x is no longer supported.
- The `assistant-step` renderer follows the 0.3 Chat Node contract: reasoning rows register
  with the Turn-process disclosure through the slot-provided `useGroupAction` hook, so folding
  the whole turn still hides and reveals them.
- Assistant-step image blocks render through the `conversation.chat.message.images` slot when
  the slot supplies `renderSlot`, and interrupted steps show the localized stopped marker.
- Host and client manifests declare `engines.dsh` and `dsh.compatibility.dsh` as
  `^0.3.0-rc.1`.

[0.3.0]: https://github.com/Drifter-yh/dsh-think-summary/releases/tag/v0.3.0

## [0.2.0] - 2026-11-08

Upstream release by Drifter-yh.

### Changed

- Summaries became one or two plain progress sentences instead of up to three bullets.
- The cache key mixes in a prompt version (`progress-v2`), invalidating old bullet-format
  entries.
- README recommended `collapseTiming: next-input` for `ui-chat`, so the latest turn stays
  open and progress appears step by step without expanding the process row.

### Fixed

- Replaced the old lifetime request cap with a sliding window (60 requests per 10 minutes)
  that recovers on its own.
- Remembered host `skipped` answers for ten minutes, avoiding repeated requests when rows
  remount.
- Cancelled in-flight requests when rows unmount, with reference counting so shared requests
  are aborted only when the last caller leaves.
- Aborts, rate-limit rejections, suppressed answers, cached failures, and an open circuit no
  longer count toward the five-strike circuit breaker.
- The row shows a pause label with a reason tooltip instead of silently degrading.

[0.2.0]: https://github.com/Drifter-yh/dsh-think-summary/releases/tag/v0.2.0

## [0.1.0] - 2026-11-07

First public upstream release.

### Added

- Per-step thinking summaries generated by a configurable LLM route and rendered inline in
  the collapsed state.
- Expandable original reasoning with the shipped Markdown rendering.
- Content-hash cache persisted under `~/.dsh/storages/think-summary/cache.json`.
- Cost controls: per-session and per-process call ceilings, input clamping, output token
  budget, per-call timeout, and concurrency limits.
- Master switch (`config.enabled`) plus a browser-side emergency switch via
  `localStorage['dsh-think-summary.enabled']`.
- Hardened local endpoint: loopback-only, 512 KB body cap, POST required for summarizing.
- Graceful degradation: failures fall back to the original one-line excerpt, and the renderer
  is wrapped in an error boundary.

[0.1.0]: https://github.com/Drifter-yh/dsh-think-summary/releases/tag/v0.1.0
