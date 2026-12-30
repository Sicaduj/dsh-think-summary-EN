/**
 * dsh-think-summary-en · Client half
 *
 * Form: official Client module (window.__ModuleLoader__.load + lazy factory).
 *
 * It does two things:
 *   1. Shadows the `assistant-step` renderer in `conversation.chat.node`
 *      (priority -1), rewriting only the "Thinking" row: the collapsed state
 *      shows the model's progress summary, while expanding keeps the raw text.
 *   2. When a step settles, POSTs its reasoning text to the host endpoint for
 *      summarization and caches the result locally by content fingerprint.
 *
 * Rendering matches the shipped AssistantMarkdown:
 *   - groupPart === 'reasoning' renders only reasoning blocks;
 *   - groupPart === 'response' skips reasoning blocks;
 *   - text -> MarkdownText, image -> renderMessageImages, tool-call stays separate.
 *
 * The renderer skeleton follows the MIT-licensed dsh-thinking-panel (Fo-Rimuru)
 * findings on DSH 0.2.2-rc.1 (owner props / hookContext / priority rules),
 * rewritten for this plugin and migrated to the DSH 0.3 Chat Node contract.
 */

window.__ModuleLoader__.load({
  id: 'dsh-think-summary-en',

  factory(require) {
    const React = require('react');
    const h = React.createElement;

    let primitives = null;
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives/client'); } catch {
      try { primitives = require('@deepseek-ai/dsh-client-ui-primitives'); } catch { /* Fall back to plain text. */ }
    }
    const MarkdownText = primitives && primitives.MarkdownText ? primitives.MarkdownText : null;

    const ROUTE = 'dsh-think-summary';
    const MIN_CHARS = 160;
    /** Emergency switch: set localStorage 'dsh-think-summary.enabled' to 'false' to disable requests on this page. */
    const LOCAL_DISABLED = (() => {
      try {
        return typeof window !== 'undefined' && window.localStorage
          ? window.localStorage.getItem('dsh-think-summary.enabled') === 'false'
          : false;
      } catch { return false; }
    })();
    /** Summarize only recent steps: opening an old session must not trigger a costly backfill. */
    const RECENT_MS = 3 * 60 * 60 * 1000;
    /**
     * Sliding-window rate limit: at most `rateLimit` requests per `rateWindowMs`.
     * A lifetime page cap would eventually exhaust a desktop window that stays
     * open all day; a sliding window recovers automatically. The live values
     * follow the host Config through the shared settings form.
     */
    const RATE_DEFAULTS = { rateLimit: 60, rateWindowMs: 10 * 60 * 1000, rateRetryMs: 60 * 1000 };
    const rateSettings = { ...RATE_DEFAULTS };
    function boundedInt(value, fallback, min, max) {
      const number = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(number)) return fallback;
      return Math.min(max, Math.max(min, Math.floor(number)));
    }
    function syncRateSettings(value) {
      const source = value !== null && typeof value === 'object' ? value : {};
      rateSettings.rateLimit = boundedInt(source.rateLimit, RATE_DEFAULTS.rateLimit, 1, 10000);
      rateSettings.rateWindowMs = boundedInt(source.rateWindowMs, RATE_DEFAULTS.rateWindowMs, 1000, 3600000);
      rateSettings.rateRetryMs = boundedInt(source.rateRetryMs, RATE_DEFAULTS.rateRetryMs, 1000, 600000);
    }
    /** Typography for the summary text block only; the Thinking heading and raw reasoning keep their own styles. */
    const APPEARANCE_DEFAULTS = {
      summaryFontFamily: '',
      summaryFontSize: 13,
      summaryFontWeight: '400',
      summaryFontStyle: 'normal',
      summaryLineHeight: 21,
      summaryColor: '',
    };
    const HEX_COLOR = /^#[0-9a-fA-F]{6}$/u;
    const THEME_COLOR_SWATCH = '#d6d6d6';
    const FONT_WEIGHTS = new Set(['300', '400', '500', '600', '700', '800']);
    const FONT_STYLES = new Set(['normal', 'italic']);
    const appearanceSettings = { ...APPEARANCE_DEFAULTS };
    const appearanceListeners = new Set();
    function notifyAppearanceListeners() {
      for (const listener of [...appearanceListeners]) {
        try { listener(); } catch { /* A broken row must not block other rows. */ }
      }
    }
    function applyAppearanceSettings() {
      const root = typeof document !== 'undefined' && document !== null ? document.documentElement : null;
      const style = root !== null && root !== undefined ? root.style : null;
      if (style === null || style === undefined || typeof style.setProperty !== 'function') return;
      const family = appearanceSettings.summaryFontFamily;
      if (family === '') {
        if (typeof style.removeProperty === 'function') style.removeProperty('--ts-summary-font-family');
      } else {
        style.setProperty('--ts-summary-font-family', family);
      }
      style.setProperty('--ts-summary-font-size', `${appearanceSettings.summaryFontSize}px`);
      style.setProperty('--ts-summary-font-weight', appearanceSettings.summaryFontWeight);
      style.setProperty('--ts-summary-font-style', appearanceSettings.summaryFontStyle);
      style.setProperty('--ts-summary-line-height', `${appearanceSettings.summaryLineHeight}px`);
      if (appearanceSettings.summaryColor === '') {
        if (typeof style.removeProperty === 'function') style.removeProperty('--ts-summary-color');
      } else {
        style.setProperty('--ts-summary-color', appearanceSettings.summaryColor);
      }
    }
    function syncAppearanceSettings(value) {
      const source = value !== null && typeof value === 'object' ? value : {};
      const family = typeof source.summaryFontFamily === 'string' ? source.summaryFontFamily.trim().slice(0, 200) : '';
      const weight = source.summaryFontWeight === undefined || source.summaryFontWeight === null
        ? '' : String(source.summaryFontWeight);
      const fontStyle = typeof source.summaryFontStyle === 'string' ? source.summaryFontStyle : '';
      const color = typeof source.summaryColor === 'string' ? source.summaryColor.trim() : '';
      appearanceSettings.summaryFontFamily = family;
      appearanceSettings.summaryFontSize = boundedInt(source.summaryFontSize, APPEARANCE_DEFAULTS.summaryFontSize, 9, 48);
      appearanceSettings.summaryFontWeight = FONT_WEIGHTS.has(weight) ? weight : APPEARANCE_DEFAULTS.summaryFontWeight;
      appearanceSettings.summaryFontStyle = FONT_STYLES.has(fontStyle) ? fontStyle : APPEARANCE_DEFAULTS.summaryFontStyle;
      appearanceSettings.summaryLineHeight = boundedInt(source.summaryLineHeight, APPEARANCE_DEFAULTS.summaryLineHeight, 12, 72);
      appearanceSettings.summaryColor = HEX_COLOR.test(color) ? color : '';
      applyAppearanceSettings();
      notifyAppearanceListeners();
    }
    /** After the host explicitly skips a step (budget/disabled), do not retry it for this long. */
    const SUPPRESS_TTL = 10 * 60 * 1000;
    /** Default maximum simultaneous browser requests. */
    const DEFAULT_MAX_CONCURRENT_REQUESTS = 3;
    const concurrencySettings = { maxConcurrentRequests: DEFAULT_MAX_CONCURRENT_REQUESTS };
    /** Tooltips for the "Summary paused" state. */
    const PAUSED_HINTS = {
      'rate-limited': 'Requests are too frequent; this resumes automatically when the rate window slides.',
      budget: 'This session has reached its summary call limit.',
      'budget-total': 'This process has reached its total summary call limit.',
      disabled: 'Summaries are disabled in the host configuration.',
      'too-short': 'This step is shorter than the configured minimum input length.',
    };

    /** Host profile entry id and settings section id. */
    const SETTINGS_ID = 'think-summary-en';

    /** Editable settings fields mirrored by the host Config schema. */
    const SETTINGS_FIELDS = {
      enabled: {
        kind: 'boolean',
        label: 'Enable summaries',
        hint: 'Generate a short progress summary for each settled reasoning step. When off, the Thinking row falls back to a raw preview.',
        default: true,
      },
      provider: {
        kind: 'text',
        label: 'Provider',
        hint: 'Registered LLM route used for summaries. Default: deepseek-official (the official DeepSeek API).',
        default: 'deepseek-official',
        placeholder: 'deepseek-official',
      },
      model: {
        kind: 'text',
        label: 'Model',
        hint: 'Model ID used for summaries. Default: deepseek-flash (DeepSeek-V4.1-Flash).',
        default: 'deepseek-flash',
        placeholder: 'deepseek-flash',
      },
      maxInputChars: {
        kind: 'number',
        label: 'Maximum input characters',
        hint: 'Longer reasoning traces are clamped head and tail before summarization. Default: 12000.',
        default: '12000',
        min: 100,
        max: 200000,
      },
      maxOutputTokens: {
        kind: 'number',
        label: 'Maximum output tokens',
        hint: 'Completion token budget for one summary call, including any model reasoning tokens. Default: 2000.',
        default: '2000',
        min: 50,
        max: 32768,
      },
      minChars: {
        kind: 'number',
        label: 'Minimum input characters',
        hint: 'Reasoning traces shorter than this are not summarized. Minimum and default: 160.',
        default: '160',
        min: 160,
        max: 100000,
      },
      maxProgressChars: {
        kind: 'number',
        label: 'Maximum summary characters',
        hint: 'Progress summaries longer than this are trimmed at a word boundary with an ellipsis. Default: 240.',
        default: '240',
        min: 40,
        max: 4000,
      },
      rateLimit: {
        kind: 'number',
        label: 'Requests per rate window',
        hint: 'Maximum summary requests the browser may send in one sliding rate window. Default: 60.',
        default: '60',
        min: 1,
        max: 10000,
      },
      rateWindowMs: {
        kind: 'number',
        label: 'Rate window (ms)',
        hint: 'Length of the client-side sliding rate window in milliseconds. Default: 600000 (10 minutes).',
        default: '600000',
        min: 1000,
        max: 3600000,
      },
      rateRetryMs: {
        kind: 'number',
        label: 'Paused retry interval (ms)',
        hint: 'How long a rate-limited row waits before retrying, in milliseconds. Default: 60000 (1 minute).',
        default: '60000',
        min: 1000,
        max: 600000,
      },
      maxConcurrentRequests: {
        kind: 'number',
        label: 'Simultaneous browser requests',
        hint: 'Maximum summary requests the browser may have in flight at once; extra requests wait in order. Default: 3.',
        default: '3',
        min: 1,
        max: 64,
      },
      maxConcurrentCalls: {
        kind: 'number',
        label: 'Simultaneous model calls',
        hint: 'Maximum summary calls the host may send to the configured model at once; extra calls wait in order. Default: 2.',
        default: '2',
        min: 1,
        max: 64,
      },
      timeoutMs: {
        kind: 'number',
        label: 'Timeout (ms)',
        hint: 'Per-call timeout in milliseconds. Default: 25000.',
        default: '25000',
        min: 1000,
        max: 300000,
      },
      maxCallsPerSession: {
        kind: 'number',
        label: 'Maximum calls per session',
        hint: 'Hard summary-call ceiling for each session. Set to 0 to disable calls for every session. Default: 300.',
        default: '300',
        min: 0,
        max: 10000,
      },
      maxCallsTotal: {
        kind: 'number',
        label: 'Maximum calls per process',
        hint: 'Hard summary-call ceiling for this process until restart. Set to 0 to disable all calls. Default: 600.',
        default: '600',
        min: 0,
        max: 100000,
      },
      summaryFontFamily: {
        kind: 'text',
        label: 'Summary font family',
        hint: 'CSS font family for the Thinking summary text, for example "Georgia, serif". Leave empty to inherit the UI font. Only the summary block changes; the heading and expanded raw reasoning keep their own styles.',
        default: '',
        placeholder: 'Inherit UI font',
        optional: true,
        maxLength: 200,
      },
      summaryFontSize: {
        kind: 'number',
        label: 'Summary font size (px)',
        hint: 'Font size in pixels for the Thinking summary text. Default: 13.',
        default: '13',
        min: 9,
        max: 48,
      },
      summaryFontWeight: {
        kind: 'select',
        label: 'Summary font weight',
        hint: 'Weight of the Thinking summary text. Default: 400 (regular).',
        default: '400',
        options: [
          { value: '300', label: '300 — Light' },
          { value: '400', label: '400 — Regular' },
          { value: '500', label: '500 — Medium' },
          { value: '600', label: '600 — Semibold' },
          { value: '700', label: '700 — Bold' },
          { value: '800', label: '800 — Extra bold' },
        ],
      },
      summaryFontStyle: {
        kind: 'select',
        label: 'Summary font style',
        hint: 'Use normal or italic text for the Thinking summary. Default: normal.',
        default: 'normal',
        options: [
          { value: 'normal', label: 'Normal' },
          { value: 'italic', label: 'Italic' },
        ],
      },
      summaryLineHeight: {
        kind: 'number',
        label: 'Summary line height (px)',
        hint: 'Line height in pixels for the Thinking summary text. Default: 21.',
        default: '21',
        min: 12,
        max: 72,
      },
      summaryColor: {
        kind: 'color',
        label: 'Summary text color',
        hint: 'Text color for the Thinking summary as a 6-digit hex value, for example #d6d6d6 or #ffcc00. Leave empty to inherit the theme text color.',
        default: '',
        placeholder: 'Inherit theme color',
      },
    };

    const SETTINGS_GROUPS = [
      { title: 'Summary generation', fields: ['enabled', 'provider', 'model'] },
      { title: 'Summary appearance', fields: ['summaryFontFamily', 'summaryFontSize', 'summaryFontWeight', 'summaryFontStyle', 'summaryLineHeight', 'summaryColor'], preview: 'appearance' },
      { title: 'Input and output', fields: ['maxInputChars', 'maxOutputTokens', 'minChars', 'maxProgressChars'] },
      { title: 'Costs and reliability', fields: ['timeoutMs', 'maxCallsPerSession', 'maxCallsTotal'] },
      { title: 'Rate limiting', fields: ['rateLimit', 'rateWindowMs', 'rateRetryMs'] },
      { title: 'Concurrency', fields: ['maxConcurrentRequests', 'maxConcurrentCalls'] },
    ];

    /* ------------------------------------------------------------------ *
     * Text helpers (mirror the shipped reasoning-text.js)
     * ------------------------------------------------------------------ */
    function asText(value) {
      return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
    }

    function reasoningText(text) {
      if (text[0] !== '<') return text;
      const opening = '<signature>';
      if (opening.startsWith(text)) return '';
      if (!text.startsWith(opening)) return text;
      const end = text.indexOf('</signature>', 11);
      if (end === -1) return '';
      let start = end + 12;
      while (start < text.length) {
        if (text[start] === '\n') start += 1;
        else if (text[start] === '\r' && text[start + 1] === '\n') start += 2;
        else break;
      }
      return text.slice(start);
    }

    function visibleReasoningText(value) {
      const raw = asText(value);
      const text = reasoningText(raw);
      return text !== raw && text.trim() === '' ? null : text;
    }

    function firstLine(text) {
      const newline = text.indexOf('\n');
      return newline === -1 ? text : text.slice(0, newline);
    }

    function latestCompletedParagraphFirstLine(text) {
      let summary = '';
      let paragraphStart = 0;
      const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
      for (;;) {
        const nextParagraph = separator.exec(text);
        const paragraphEnd = nextParagraph === null
          ? text.length
          : nextParagraph.index + nextParagraph[0].indexOf('\n');
        const newline = text.indexOf('\n', paragraphStart);
        if (newline !== -1 && newline <= paragraphEnd) {
          const candidate = text.slice(paragraphStart, newline).trim();
          if (candidate !== '') summary = candidate;
        }
        if (nextParagraph === null) return summary;
        paragraphStart = nextParagraph.index + nextParagraph[0].length;
      }
    }

    /** 32-bit FNV-1a: sufficient as a cache key, not cryptographically strong. */
    function fingerprint(text) {
      let hash = 0x811c9dc5;
      for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return `${text.length.toString(36)}-${hash.toString(36)}`;
    }

    function markdownLabels(t) {
      const tr = typeof t === 'function' ? t : (key) => key;
      return {
        code: {
          copyLabel: tr('copy'),
          copiedLabel: tr('copied'),
          toolbarLabels: {
            codeLabel: tr('codeBlock.title'),
            wrapLabel: tr('codeBlock.wrap'),
            unwrapLabel: tr('codeBlock.unwrap'),
          },
        },
        footnotes: tr('markdown.footnotes'),
      };
    }

    /* ------------------------------------------------------------------ *
     * Summary fetching (local cache + request dedupe + sliding-window limit)
     * ------------------------------------------------------------------ */
    const SUMMARY_CACHE = new Map();      // fingerprint -> progress sentences
    const SUMMARY_PENDING = new Map();    // fingerprint -> { refs, controller, promise }
    const SUMMARY_FAILED = new Map();     // fingerprint -> timestamp (real failure, retry later)
    const SUMMARY_SUPPRESSED = new Map(); // fingerprint -> timestamp (host explicitly skipped it)
    const requestTimes = [];              // request timestamps in the sliding window
    const FAILURE_TTL = 10 * 60 * 1000;
    let active = 0;
    const waiters = [];
    let consecutiveFailures = 0;
    let circuitOpenUntil = 0;

    /** Sliding-window limit: when full, skip this request without queueing or counting a failure. */
    function takeRateSlot() {
      const now = Date.now();
      while (requestTimes.length > 0 && now - requestTimes[0] >= rateSettings.rateWindowMs) requestTimes.shift();
      if (requestTimes.length >= rateSettings.rateLimit) return false;
      requestTimes.push(now);
      return true;
    }

    /** Apply live browser concurrency settings and start queued requests if a slot opened. */
    function syncConcurrencySettings(value) {
      const source = value !== null && typeof value === 'object' ? value : {};
      concurrencySettings.maxConcurrentRequests = boundedInt(
        source.maxConcurrentRequests,
        DEFAULT_MAX_CONCURRENT_REQUESTS,
        1,
        64,
      );
      drainWaiters();
    }

    function drainWaiters() {
      while (active < concurrencySettings.maxConcurrentRequests && waiters.length > 0) {
        const next = waiters.shift();
        next();
      }
    }

    /** Concurrency gate: excess requests wait so the host is not flooded. */
    function schedule(task) {
      return new Promise((resolve, reject) => {
        const run = () => {
          active += 1;
          task().then(resolve, reject).finally(() => {
            active -= 1;
            drainWaiters();
          });
        };
        waiters.push(run);
        drainWaiters();
      });
    }

    function abortError() {
      try { return new DOMException('aborted', 'AbortError'); } catch { /* Older environments lack DOMException. */ }
      const error = new Error('aborted');
      error.name = 'AbortError';
      return error;
    }

    /**
     * Each watcher leaving decrements the refcount; only the last one aborts
     * the in-flight request. Rows sharing a fingerprint do not cancel each other.
     */
    function watchAbort(entry, signal) {
      if (signal === undefined || signal === null || typeof signal.addEventListener !== 'function') return () => {};
      const onAbort = () => {
        entry.refs -= 1;
        if (entry.refs <= 0 && !entry.controller.signal.aborted) entry.controller.abort();
      };
      if (signal.aborted) { onAbort(); return () => {}; }
      signal.addEventListener('abort', onAbort, { once: true });
      return () => { signal.removeEventListener('abort', onAbort); };
    }

    /** Create one in-flight request, shared by every caller with the same fingerprint. */
    function createEntry(key, text, sessionId) {
      const controller = new AbortController();
      const entry = { refs: 0, controller, promise: null };
      const url = new URL(`${ROUTE}/summarize`, document.baseURI).href;
      entry.promise = schedule(() => {
        if (controller.signal.aborted) return Promise.reject(abortError());
        return fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, sessionId }),
          signal: controller.signal,
        })
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((payload) => {
            const bullets = Array.isArray(payload && payload.bullets) ? payload.bullets : null;
            if (bullets === null || bullets.length === 0) {
              const reason = payload && typeof payload.skipped === 'string' ? payload.skipped : 'empty';
              if (reason === 'empty') throw new Error('The model returned no usable summary.');
              // The host explicitly skipped this step: remember it so remounts do not retry.
              SUMMARY_SUPPRESSED.set(key, Date.now());
              return { bullets: null, skipped: reason };
            }
            SUMMARY_CACHE.set(key, bullets);
            return { bullets, cached: false };
          })
          .then((result) => {
            consecutiveFailures = 0;
            return result;
          }, (error) => {
            const message = error && typeof error.message === 'string' ? error.message : '';
            // Abort, rate limit, suppression, cached failure, and open circuit are not real failures.
            const ignored = (error && error.name === 'AbortError')
              || message === 'suppressed'
              || message === 'rate-limited'
              || message === 'cached-failure'
              || message === 'circuit-open';
            if (!ignored) {
              SUMMARY_FAILED.set(key, Date.now());
              consecutiveFailures += 1;
              if (consecutiveFailures >= 5) circuitOpenUntil = Date.now() + 60 * 1000;
            }
            throw error;
          })
          .finally(() => { SUMMARY_PENDING.delete(key); });
      });
      return entry;
    }

    function summarize(text, sessionId, signal) {
      const key = fingerprint(text);
      const cached = SUMMARY_CACHE.get(key);
      if (cached !== undefined) return Promise.resolve({ bullets: cached, cached: true });

      const failedAt = SUMMARY_FAILED.get(key);
      if (failedAt !== undefined && Date.now() - failedAt < FAILURE_TTL) {
        return Promise.reject(new Error('cached-failure'));
      }

      const suppressedAt = SUMMARY_SUPPRESSED.get(key);
      if (suppressedAt !== undefined && Date.now() - suppressedAt < SUPPRESS_TTL) {
        return Promise.reject(new Error('suppressed'));
      }

      if (Date.now() < circuitOpenUntil) return Promise.reject(new Error('circuit-open'));

      let entry = SUMMARY_PENDING.get(key);
      if (entry === undefined) {
        if (!takeRateSlot()) return Promise.reject(new Error('rate-limited'));
        entry = createEntry(key, text, sessionId);
        SUMMARY_PENDING.set(key, entry);
      }
      entry.refs += 1;
      const detach = watchAbort(entry, signal);
      return entry.promise.then(
        (value) => { detach(); return value; },
        (error) => { detach(); throw error; },
      );
    }

    /* ------------------------------------------------------------------ *
     * Styles
     * ------------------------------------------------------------------ */
    const CSS = `
.ts-root{display:flex;flex-direction:column;gap:2px;margin:2px 0}
.ts-head{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;padding:4px 6px;
  border:0;border-radius:8px;background:transparent;cursor:pointer;text-align:left;
  color:var(--dsw-alias-label-secondary,#8b8f96);font-size:13px;line-height:20px}
.ts-head:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
.ts-head:focus-visible{outline:2px solid var(--dsw-alias-border-accent,#4d6bfe);outline-offset:1px}
.ts-chevron{flex:0 0 auto;width:12px;text-align:center;opacity:.75;font-size:10px}
.ts-title{flex:0 0 auto;font-weight:500}
.ts-meta{flex:0 0 auto;font-size:12px;opacity:.7}
.ts-body{padding:2px 6px 6px 26px;font-size:13px;line-height:21px;
  color:var(--dsw-alias-label-primary,#d6d6d6)}
.ts-lines{display:flex;flex-direction:column;gap:2px}
.ts-line{display:block}
.ts-summary{font-family:var(--ts-summary-font-family,inherit);font-size:var(--ts-summary-font-size,13px);
  font-weight:var(--ts-summary-font-weight,400);font-style:var(--ts-summary-font-style,normal);
  line-height:var(--ts-summary-line-height,21px);color:var(--ts-summary-color,var(--dsw-alias-label-primary,#d6d6d6))}
.ts-preview{opacity:.72;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ts-pending{opacity:.6;font-style:italic}
.ts-error{opacity:.5;font-size:12px}
.ts-raw{max-height:360px;overflow:auto;overscroll-behavior:contain}
.ts-images{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}
.ts-image{max-width:min(100%,320px);max-height:240px;border-radius:8px;object-fit:contain}
.ts-image-failed{font-size:12px;opacity:.6}
.ts-stopped{display:inline-block;margin-left:6px;font-size:12px;opacity:.55}
.ts-hidden{display:none}
.ts-settings{display:flex;flex-direction:column;gap:20px;min-width:0;padding:8px 0;color:var(--dsw-alias-label-primary,#d6d6d6);font-size:13px}
.ts-settings-header{display:flex;flex-direction:column;gap:6px}
.ts-settings-title{margin:0;font-size:18px;line-height:28px;font-weight:500;color:var(--dsw-alias-label-primary,#d6d6d6)}
.ts-settings-desc{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#8b8f96)}
.ts-settings-group{display:flex;flex-direction:column;gap:10px;min-width:0}
.ts-settings-group-title{margin:0;font-size:13px;line-height:22px;font-weight:500;color:var(--dsw-alias-label-primary,#d6d6d6)}
.ts-settings-card{min-width:0;padding:0 16px;border:0.5px solid var(--dsw-alias-settings-card-stroke,rgba(127,127,127,.22));border-radius:var(--dsw-radius-xl,12px);background:var(--dsw-alias-settings-card-fill,rgba(127,127,127,.04))}
.ts-settings-field{display:flex;flex-direction:column;gap:6px;padding:12px 0}
.ts-settings-field + .ts-settings-field,.ts-settings-check + .ts-settings-field,.ts-settings-field + .ts-settings-check{border-top:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}
.ts-settings-label{font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary,#d6d6d6)}
.ts-settings-input{height:34px;padding:0 12px;box-sizing:border-box;border:0.5px solid var(--dsw-alias-border-l4,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-3,#1b1b1b);font:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary,#d6d6d6)}
.ts-settings-input:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}
.ts-settings-input[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary,#e5484d)}
.ts-settings-input:disabled{color:var(--dsw-alias-label-tertiary,#6f737a);cursor:default}
.ts-settings-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#6f737a)}
.ts-settings-error{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#e5484d)}
.ts-settings-check{display:flex;align-items:flex-start;gap:10px;padding:12px 0}
.ts-settings-checkbox{flex:none;width:16px;height:16px;margin:2px 0 0;accent-color:var(--dsw-alias-state-business-primary,#4d6bfe)}
.ts-settings-check-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.ts-appearance-preview{display:flex;flex-direction:column;gap:6px;min-width:0;padding:12px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}
.ts-appearance-preview-card{min-width:0;padding:10px 12px;border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16));border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-3,#1b1b1b);overflow:hidden}
.ts-appearance-preview-text{display:block;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary,#d6d6d6)}
.ts-color-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ts-color-picker{flex:none;width:34px;height:34px;padding:2px;box-sizing:border-box;border:0.5px solid var(--dsw-alias-border-l4,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-3,#1b1b1b);cursor:pointer}
.ts-color-picker:disabled{opacity:.5;cursor:default}
.ts-color-input{flex:1;min-width:150px}
.ts-color-reset{flex:none;padding:5px 10px;font-size:12px}
.ts-settings-notice{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#6f737a)}
.ts-settings-footer{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:16px}
.ts-settings-status{flex:1;min-width:160px;margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#8b8f96)}
.ts-settings-status[data-kind="error"]{color:var(--dsw-alias-state-error-primary,#e5484d)}
.ts-settings-button{appearance:none;border:1px solid transparent;border-radius:var(--dsw-radius-md,8px);padding:5px 14px;font:inherit;font-size:13px;line-height:1.5;cursor:pointer;background:var(--dsw-alias-label-primary,#d6d6d6);color:var(--dsw-alias-bg-layer-3,#1b1b1b)}
.ts-settings-button:disabled{opacity:.4;cursor:default}
.ts-settings-button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:1px}
.ts-settings-button-secondary{background:transparent;color:var(--dsw-alias-label-primary,#d6d6d6);border-color:var(--dsw-alias-border-l4,rgba(127,127,127,.35))}
`;

    function ensureStyles() {
      const id = 'dsh-think-summary-en/style';
      if (typeof document === 'undefined') return;
      const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(id)}]`);
      if (existing !== null) {
        // Refresh the sheet when the plugin client is hot-reloaded in place.
        existing.textContent = CSS;
        return;
      }
      const tag = document.createElement('style');
      tag.dataset.plugin = 'dsh-think-summary-en';
      tag.dataset.pluginCss = id;
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }

    /* ------------------------------------------------------------------ *
     * Thinking row
     * ------------------------------------------------------------------ */
    /** Inline appearance shared with the settings preview; avoids relying on root CSS variables. */
    function summaryAppearanceStyle() {
      const style = {
        fontSize: `${appearanceSettings.summaryFontSize}px`,
        fontWeight: appearanceSettings.summaryFontWeight,
        fontStyle: appearanceSettings.summaryFontStyle,
        lineHeight: `${appearanceSettings.summaryLineHeight}px`,
      };
      if (appearanceSettings.summaryFontFamily !== '') style.fontFamily = appearanceSettings.summaryFontFamily;
      if (appearanceSettings.summaryColor !== '') style.color = appearanceSettings.summaryColor;
      return style;
    }

    /** Re-render a mounted row when saved appearance settings change. */
    function useSummaryAppearanceStyle() {
      const [, setVersion] = React.useState(0);
      React.useEffect(() => {
        const listener = () => setVersion((value) => value + 1);
        appearanceListeners.add(listener);
        return () => appearanceListeners.delete(listener);
      }, []);
      return summaryAppearanceStyle();
    }

    function RawReasoning(props) {
      const { text, running, t } = props;
      const labels = React.useMemo(() => {
        try { return markdownLabels(t); } catch { return undefined; }
      }, [t]);
      if (MarkdownText === null) return h('pre', { className: 'ts-raw' }, text);
      return h(MarkdownText, { text, streaming: running, variant: 'compact', labels });
    }

    /** Minimal image fallback when the shadowed assistant-step entry has no renderSlot. */
    function MessageImage(props) {
      const { attachment, loadImage } = props;
      const initial = typeof loadImage === 'function' && typeof loadImage.peek === 'function'
        ? loadImage.peek(attachment)
        : undefined;
      const [state, setState] = React.useState({ url: initial ?? null, failed: false });
      React.useEffect(() => {
        if (state.url !== null) return undefined;
        if (typeof loadImage !== 'function') { setState({ url: null, failed: true }); return undefined; }
        let alive = true;
        Promise.resolve(loadImage(attachment)).then(
          (url) => { if (alive) setState({ url: typeof url === 'string' ? url : null, failed: typeof url !== 'string' }); },
          () => { if (alive) setState({ url: null, failed: true }); },
        );
        return () => { alive = false; };
      }, [attachment, loadImage, state.url]);
      if (state.url === null) {
        return h('span', { className: 'ts-image-failed' }, state.failed ? 'Image unavailable' : 'Loading image…');
      }
      return h('img', { src: state.url, alt: '', className: 'ts-image' });
    }

    function SummaryRow(props) {
      const { text, running, sessionId, startedAt, t } = props;
      const [expanded, setExpanded] = React.useState(false);
      const [state, setState] = React.useState({ status: 'idle', bullets: null });
      /** When paused by the rate limiter, retry later; otherwise pause would last until remount. */
      const [attempt, setAttempt] = React.useState(0);
      const summaryStyle = useSummaryAppearanceStyle();

      React.useEffect(() => {
        if (LOCAL_DISABLED) return undefined;
        if (running) return undefined;
        if (text.trim().length < MIN_CHARS) return undefined;
        if (typeof startedAt === 'number' && startedAt > 0 && Date.now() - startedAt > RECENT_MS) return undefined;
        let alive = true;
        let retry = null;
        const controller = new AbortController();
        setState((current) => (current.status === 'ok' || current.status === 'paused'
          ? current
          : { status: 'loading', bullets: null }));
        summarize(text, sessionId, controller.signal).then(
          (result) => {
            if (!alive) return;
            if (result.bullets === null) setState({ status: 'paused', bullets: null, reason: result.skipped });
            else setState({ status: 'ok', bullets: result.bullets });
          },
          (error) => {
            if (!alive) return;
            const message = error && typeof error.message === 'string' ? error.message : '';
            // Rate limiting is a temporary pause, not a failure: mark it paused and retry later.
            if (message === 'rate-limited') {
              setState({ status: 'paused', bullets: null, reason: message });
              retry = setTimeout(() => { if (alive) setAttempt((value) => value + 1); }, rateSettings.rateRetryMs);
              // In Node test realms a pending retry timer would keep the process alive.
              if (retry !== null && typeof retry.unref === 'function') retry.unref();
            } else {
              setState({ status: 'error', bullets: null });
            }
          },
        );
        return () => {
          alive = false;
          controller.abort();
          if (retry !== null) clearTimeout(retry);
        };
      }, [text, running, sessionId, startedAt, attempt]);

      const preview = React.useMemo(
        () => (running ? latestCompletedParagraphFirstLine(text) : firstLine(text)).replaceAll('**', ''),
        [text, running],
      );

      const toggle = React.useCallback(() => setExpanded((value) => !value), []);

      const meta = running ? 'In progress'
        : state.status === 'ok' ? 'Progress'
        : state.status === 'loading' ? 'Summarizing'
        : state.status === 'paused' ? 'Summary paused'
        : '';

      // Attach the pause reason as a tooltip so the state is self-explanatory.
      const hint = state.status === 'paused'
        ? (PAUSED_HINTS[state.reason] ?? 'Summaries are temporarily unavailable and will recover automatically.')
        : '';

      const body = expanded
        ? h('div', { className: 'ts-raw' }, h(RawReasoning, { text, running, t }))
        : state.status === 'ok'
          ? h('div', { className: 'ts-lines ts-summary', style: summaryStyle }, state.bullets.map((line, index) => h('div', { key: index, className: 'ts-line' }, line)))
          : state.status === 'loading'
            ? h('div', { className: 'ts-pending' }, preview === '' ? 'Summarizing this step…' : preview)
            : h('div', { className: 'ts-preview ts-summary', style: summaryStyle }, preview);

      return h('div', { className: 'ts-root', 'data-think-summary': '' },
        h('button', {
          type: 'button',
          className: 'ts-head',
          'aria-expanded': expanded,
          title: hint === '' ? undefined : hint,
          onClick: toggle,
        },
        h('span', { className: 'ts-chevron', 'aria-hidden': true }, expanded ? '▾' : '▸'),
        h('span', { className: 'ts-title' }, 'Thinking'),
        meta === '' ? null : h('span', { className: 'ts-meta' }, meta),
        ),
        h('div', { className: 'ts-body' }, body));
    }

    /* ------------------------------------------------------------------ *
     * Searchable hiding (mirrors the shipped ProcessReasoning semantics)
     * ------------------------------------------------------------------ */
    function useSearchableHidden(hidden, reveal) {
      const ref = React.useRef(null);
      const revealRef = React.useRef(reveal);
      revealRef.current = reveal;
      React.useLayoutEffect(() => {
        const element = ref.current;
        if (element === null || typeof element.setAttribute !== 'function') return undefined;
        if (hidden) element.setAttribute('hidden', 'until-found');
        else element.removeAttribute('hidden');
        return undefined;
      }, [hidden]);
      React.useEffect(() => {
        const element = ref.current;
        if (element === null || typeof element.addEventListener !== 'function') return undefined;
        const onBeforeMatch = () => {
          if (typeof revealRef.current === 'function') revealRef.current();
        };
        element.addEventListener('beforematch', onBeforeMatch);
        return () => { element.removeEventListener('beforematch', onBeforeMatch); };
      }, []);
      return ref;
    }

    /**
     * DSH 0.3 hidable reasoning wrapper: the node slot injects `useGroupAction`, the
     * stable hook that registers this row with the enclosing Turn-process disclosure.
     */
    function ProcessReasoning(props) {
      const { hidden, reveal, useGroupAction, children } = props;
      const ref = useGroupAction(hidden, typeof reveal === 'function' ? reveal : () => {});
      return h('div', { ref, 'data-turn-process-inline': hidden || undefined }, children);
    }

    /** Pre-0.3 wrapper kept only as a defensive fallback. */
    function LegacyProcessReasoning(props) {
      const { hidden, reveal, children } = props;
      const ref = useSearchableHidden(hidden, reveal);
      return h('div', { ref, 'data-turn-process-inline': hidden || undefined }, children);
    }

    /** Localized "stopped" marker; falls back to English when `t` is absent. */
    function stoppedLabel(t) {
      try {
        const text = typeof t === 'function' ? t('message.stopped') : '';
        if (typeof text === 'string' && text !== '' && text !== 'message.stopped') return text;
      } catch { /* locale miss falls through */ }
      return 'Stopped';
    }

    /* ------------------------------------------------------------------ *
     * assistant-step renderer
     * ------------------------------------------------------------------ */
    function AssistantStep(props) {
      const {
        node, groupPart, renderMessageImages, renderSlot, loadImage, useGroupAction, usePresentation,
        turnProcess, t,
      } = props;
      const sessionId = props.thinkSummarySessionId;
      const data = (node && node.data) || {};
      const blocks = Array.isArray(data.blocks) ? data.blocks : [];
      const running = data.status === 'running';
      const interrupted = data.status === 'interrupted';
      const Hidable = typeof useGroupAction === 'function' ? ProcessReasoning : LegacyProcessReasoning;
      const keepReplies = typeof usePresentation === 'function'
        ? usePresentation((policy) => policy !== null && typeof policy === 'object' && policy.foldedReplies === 'all')
        : false;

      const reasoningHidden = turnProcess !== undefined && turnProcess !== null && turnProcess.foldable === true
        && (keepReplies
          ? groupPart !== 'reasoning'
          : turnProcess.spec !== undefined && turnProcess.spec !== null
            && turnProcess.spec.answerStep === data.step
            && turnProcess.spec.inlineReasoning === true)
        && !turnProcess.open;
      const reveal = React.useCallback(() => {
        if (turnProcess && typeof turnProcess.setOpen === 'function') turnProcess.setOpen(true);
      }, [turnProcess]);

      const labels = React.useMemo(() => {
        try { return markdownLabels(t); } catch { return undefined; }
      }, [t]);

      const out = [];
      for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i];
        if (block === undefined || block === null) continue;
        if (groupPart === 'reasoning' && block.kind !== 'reasoning') continue;
        if (groupPart === 'response' && block.kind === 'reasoning') continue;

        if (block.kind === 'text') {
          out.push(MarkdownText !== null
            ? h(MarkdownText, { key: i, text: block.text, streaming: running, labels })
            : h('div', { key: i, style: { whiteSpace: 'pre-wrap' } }, block.text));
          continue;
        }

        if (block.kind === 'reasoning') {
          const text = visibleReasoningText(block.text);
          if (text === null) continue;
          const isTail = !blocks.slice(i + 1).some((next) => next && (
            next.kind === 'text'
            || (next.kind === 'reasoning' && visibleReasoningText(next.text) !== null)
          ));
          out.push(h(Hidable, { key: i, hidden: reasoningHidden, reveal, useGroupAction },
            h(SummaryRow, {
              text,
              running: running && isTail,
              sessionId,
              startedAt: typeof data.time === 'number' ? data.time : null,
              t,
            })));
          continue;
        }

        if (block.kind === 'image') {
          const start = i;
          const group = [block];
          while (i + 1 < blocks.length && blocks[i + 1] && blocks[i + 1].kind === 'image') {
            group.push(blocks[i + 1]);
            i += 1;
          }
          const images = group.map((item) => ({ attachment: item.attachment }));
          if (typeof renderSlot === 'function') {
            try {
              out.push(h(React.Fragment, { key: start }, renderSlot('conversation.chat.message.images', {
                images, align: 'start', loadImage,
              })));
            } catch { /* Image failures must not break text rendering. */ }
          } else if (typeof renderMessageImages === 'function') {
            try {
              out.push(h(React.Fragment, { key: start }, renderMessageImages({ images, align: 'start' })));
            } catch { /* Image failures must not break text rendering. */ }
          } else {
            out.push(h('div', { key: start, className: 'ts-images' }, images.map((item, index) =>
              h(MessageImage, { key: index, attachment: item.attachment, loadImage }))));
          }
          continue;
        }

        if (block.kind === 'tool-call') continue; // Tool calls render in separate nodes.
        // Unknown block kinds are skipped rather than crashing the message.
      }

      if (interrupted) {
        out.push(h('span', { key: 'stopped', className: 'ts-stopped' }, stoppedLabel(t)));
      }
      if (out.length === 0) return null;
      return h(React.Fragment, null, out);
    }

    /* ------------------------------------------------------------------ *
     * Fallback: degrade to plain text if rendering throws so the message never goes blank.
     * ------------------------------------------------------------------ */
    function plainText(blocks, groupPart) {
      const list = Array.isArray(blocks) ? blocks : [];
      const out = [];
      for (let i = 0; i < list.length; i += 1) {
        const block = list[i];
        if (!block) continue;
        if (groupPart === 'reasoning' && block.kind !== 'reasoning') continue;
        if (groupPart === 'response' && block.kind === 'reasoning') continue;
        if (block.kind === 'text') out.push(h('div', { key: i, style: { whiteSpace: 'pre-wrap' } }, block.text));
        else if (block.kind === 'reasoning') out.push(h('div', { key: i, style: { whiteSpace: 'pre-wrap', opacity: 0.8 } }, block.text));
      }
      return out.length === 0 ? null : h('div', null, out);
    }

    const BoundaryBase = React.Component || React.PureComponent;

    /** Define the error boundary only when a base class exists. */
    const StepBoundary = BoundaryBase === undefined ? undefined : class StepBoundary extends BoundaryBase {
      constructor(props) {
        super(props);
        this.state = { failed: false };
      }

      static getDerivedStateFromError() {
        return { failed: true };
      }

      componentDidCatch(error) {
        try {
          console.warn('[dsh-think-summary-en] assistant-step rendering failed; fell back to plain text:', error);
        } catch { /* ignore */ }
      }

      render() {
        if (this.state.failed) return this.props.fallback === undefined ? null : this.props.fallback;
        return this.props.children;
      }
    };

    /* ------------------------------------------------------------------ *
     * Settings page (DSH Settings → Think Summary)
     * ------------------------------------------------------------------ */
    function toSettingsDraft(value) {
      const source = value !== null && typeof value === 'object' ? value : {};
      const draft = {};
      for (const [key, spec] of Object.entries(SETTINGS_FIELDS)) {
        const current = source[key];
        if (spec.kind === 'boolean') draft[key] = current !== false;
        else if (spec.kind === 'number') {
          draft[key] = typeof current === 'number' && Number.isFinite(current) ? String(current) : spec.default;
        } else {
          draft[key] = typeof current === 'string' ? current : spec.default;
        }
      }
      return draft;
    }

    function validateSettingsDraft(draft) {
      const values = {};
      const errors = {};
      for (const [key, spec] of Object.entries(SETTINGS_FIELDS)) {
        if (spec.kind === 'boolean') {
          values[key] = Boolean(draft[key]);
          continue;
        }
        const text = draft[key] === undefined || draft[key] === null ? '' : String(draft[key]).trim();
        if (spec.kind === 'color') {
          if (text === '') values[key] = '';
          else if (HEX_COLOR.test(text)) values[key] = text;
          else errors[key] = 'Enter a 6-digit hex color such as #d6d6d6, or leave empty to inherit the theme color.';
          continue;
        }
        if (spec.kind === 'select') {
          const allowed = spec.options.some((option) => option.value === text);
          if (allowed) values[key] = text;
          else errors[key] = `Choose ${spec.label.toLowerCase()}.`;
          continue;
        }
        if (spec.kind === 'text') {
          if (text === '' && spec.optional === true) values[key] = '';
          else if (text === '') errors[key] = `Enter ${spec.label.toLowerCase()}.`;
          else if (spec.maxLength !== undefined && text.length > spec.maxLength) {
            errors[key] = `Enter at most ${spec.maxLength} characters.`;
          }
          else values[key] = text;
          continue;
        }
        if (!/^\d+$/u.test(text)) {
          errors[key] = `Enter a whole number from ${spec.min} to ${spec.max}.`;
          continue;
        }
        const number = Number(text);
        if (number < spec.min || number > spec.max) {
          errors[key] = `Enter a whole number from ${spec.min} to ${spec.max}.`;
          continue;
        }
        values[key] = number;
      }
      return { values, errors, valid: Object.keys(errors).length === 0 };
    }

    const SUMMARY_PREVIEW_TEXT = 'I checked the settings form, found the summary styles update live, and will add a preview block before rerunning the tests.';

    /** Inline style for the appearance preview; invalid draft values fall back to their defaults. */
    function appearancePreviewStyle(draft) {
      const checked = validateSettingsDraft(draft);
      const pick = (key) => (checked.errors[key] === undefined ? checked.values[key] : APPEARANCE_DEFAULTS[key]);
      const family = pick('summaryFontFamily');
      const style = {
        fontSize: `${pick('summaryFontSize')}px`,
        fontWeight: pick('summaryFontWeight'),
        fontStyle: pick('summaryFontStyle'),
        lineHeight: `${pick('summaryLineHeight')}px`,
      };
      if (family !== '') style.fontFamily = family;
      const color = pick('summaryColor');
      if (color !== '') style.color = color;
      return style;
    }

    function ThinkSummarySettingsIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16;
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
      },
      h('path', {
        d: 'M2.5 3.5h11v7.2H8.3L5 13.2v-2.5H2.5V3.5Z',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinejoin: 'round',
      }),
      h('path', {
        d: 'M5 6h6M5 8h4',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
      }));
    }

    function ThinkSummarySettings(props) {
      const form = props.configForm;
      const formAvailable = form !== undefined && form !== null
        && typeof form.getSnapshot === 'function' && typeof form.subscribe === 'function'
        && typeof form.mutate === 'function';
      const [snapshot, setSnapshot] = React.useState(() => {
        if (!formAvailable) return { status: 'unavailable', value: undefined, writable: false, revision: undefined };
        try { return form.getSnapshot(); } catch { return { status: 'unavailable', value: undefined, writable: false, revision: undefined }; }
      });
      const accepted = snapshot !== null && snapshot.status === 'ready' ? snapshot.value : undefined;
      const acceptedDraft = toSettingsDraft(accepted);
      const acceptedSignature = JSON.stringify(acceptedDraft);
      const [draft, setDraft] = React.useState(() => acceptedDraft);
      const [dirty, setDirty] = React.useState(false);
      const [saving, setSaving] = React.useState(false);
      const [notice, setNotice] = React.useState(null);
      const dirtyRef = React.useRef(false);
      const baseRef = React.useRef(null);

      React.useEffect(() => {
        if (!formAvailable) return undefined;
        const sync = () => setSnapshot(form.getSnapshot());
        sync();
        return form.subscribe(sync);
      }, [form]);

      React.useEffect(() => {
        if (dirtyRef.current) return;
        const nextDraft = toSettingsDraft(accepted);
        setDraft(nextDraft);
        baseRef.current = {
          revision: snapshot === null ? undefined : snapshot.revision,
          values: validateSettingsDraft(nextDraft).values,
        };
      }, [acceptedSignature, snapshot === null ? undefined : snapshot.revision]);

      const edit = React.useCallback((key, value) => {
        if (!dirtyRef.current) {
          baseRef.current = {
            revision: snapshot === null ? undefined : snapshot.revision,
            values: validateSettingsDraft(toSettingsDraft(accepted)).values,
          };
          dirtyRef.current = true;
        }
        setDraft((current) => ({ ...current, [key]: value }));
        setDirty(true);
        setNotice(null);
      }, [acceptedSignature, snapshot === null ? undefined : snapshot.revision]);

      const discard = React.useCallback(() => {
        const nextDraft = toSettingsDraft(accepted);
        setDraft(nextDraft);
        setDirty(false);
        dirtyRef.current = false;
        baseRef.current = {
          revision: snapshot === null ? undefined : snapshot.revision,
          values: validateSettingsDraft(nextDraft).values,
        };
        setNotice(null);
      }, [acceptedSignature, snapshot === null ? undefined : snapshot.revision]);

      const save = React.useCallback(() => {
        if (!formAvailable || isSettingsSaveBlocked(snapshot, saving)) return;
        const checked = validateSettingsDraft(draft);
        if (!checked.valid) {
          setNotice({ kind: 'error', text: 'Fix the highlighted fields before saving.' });
          return;
        }
        const base = baseRef.current === null
          ? {
            revision: snapshot.revision,
            values: validateSettingsDraft(toSettingsDraft(accepted)).values,
          }
          : baseRef.current;
        const ops = [];
        for (const key of Object.keys(SETTINGS_FIELDS)) {
          if (!Object.is(checked.values[key], base.values[key])) {
            ops.push({ op: 'set', path: [key], value: checked.values[key] });
          }
        }
        if (ops.length === 0) {
          setNotice({ kind: 'ok', text: 'No changes to save.' });
          return;
        }
        setSaving(true);
        setNotice(null);
        Promise.resolve(form.mutate(ops, base.revision)).then(
          (acceptedWrite) => {
            setSaving(false);
            if (!acceptedWrite) {
              setNotice({
                kind: 'error',
                text: 'Could not save settings. Another change may have been saved first; Discard to load the latest values.',
              });
              return;
            }
            const savedDraft = toSettingsDraft(checked.values);
            setDraft(savedDraft);
            setDirty(false);
            dirtyRef.current = false;
            baseRef.current = {
              revision: typeof snapshot.revision === 'number' ? snapshot.revision + 1 : base.revision,
              values: checked.values,
            };
            setNotice({ kind: 'ok', text: 'Settings saved.' });
          },
          (error) => {
            setSaving(false);
            const message = error && typeof error.message === 'string' ? error.message : '';
            setNotice({
              kind: 'error',
              text: message === '' ? 'Could not save settings.' : `Could not save settings: ${message}`,
            });
          },
        );
      }, [form, snapshot, draft, saving, acceptedSignature]);

      const header = h('div', { className: 'ts-settings-header' },
        h('h3', { className: 'ts-settings-title' }, 'Think Summary'),
        h('p', { className: 'ts-settings-desc' },
          'Configure the English progress summaries shown in Thinking rows. Saved changes apply to this profile immediately.'));

      if (!formAvailable) {
        return h('div', { className: 'ts-settings', 'data-think-summary-settings': '' },
          header,
          h('p', { className: 'ts-settings-hint', role: 'status' },
            'Think Summary settings are unavailable. Make sure the plugin is enabled, then reload or reconnect.'));
      }
      if (snapshot === null || snapshot.status === 'loading') {
        return h('div', { className: 'ts-settings', 'data-think-summary-settings': '' },
          header,
          h('p', { className: 'ts-settings-hint', role: 'status' }, 'Loading Think Summary settings…'));
      }

      if (snapshot.status !== 'ready' || accepted === undefined || accepted === null) {
        return h('div', { className: 'ts-settings', 'data-think-summary-settings': '' },
          header,
          h('p', { className: 'ts-settings-hint', role: 'status' },
            'Think Summary settings are unavailable. Make sure the plugin is enabled, then reload or reconnect.'));
      }

      const checked = validateSettingsDraft(draft);
      const baseline = dirty && baseRef.current !== null
        ? baseRef.current.values
        : validateSettingsDraft(acceptedDraft).values;
      let hasChanges = false;
      if (checked.valid) {
        for (const key of Object.keys(SETTINGS_FIELDS)) {
          if (!Object.is(checked.values[key], baseline[key])) {
            hasChanges = true;
            break;
          }
        }
      }
      const disabled = !snapshot.writable || saving;

      function renderAppearancePreview() {
        return h('div', { className: 'ts-appearance-preview', 'data-think-summary-preview': '' },
          h('span', { className: 'ts-settings-label' }, 'Preview'),
          h('div', { className: 'ts-appearance-preview-card' },
            h('div', {
              className: 'ts-appearance-preview-text',
              style: appearancePreviewStyle(draft),
            }, SUMMARY_PREVIEW_TEXT)),
          h('p', { className: 'ts-settings-hint' },
            'Preview of the Thinking summary text using the current draft. Save changes to apply them in chat.'));
      }

      function renderField(key) {
        const spec = SETTINGS_FIELDS[key];
        const id = `ts-setting-${key}`;
        const error = checked.errors[key];
        if (spec.kind === 'boolean') {
          return h('div', { key, className: 'ts-settings-check' },
            h('input', {
              id,
              className: 'ts-settings-checkbox',
              type: 'checkbox',
              checked: Boolean(draft[key]),
              disabled,
              onChange: (event) => edit(key, event.target.checked),
            }),
            h('div', { className: 'ts-settings-check-copy' },
              h('label', { className: 'ts-settings-label', htmlFor: id }, spec.label),
              h('p', { className: 'ts-settings-hint' }, spec.hint)));
        }
        const messageId = `${id}-message`;
        if (spec.kind === 'color') {
          const color = draft[key] === undefined || draft[key] === null ? '' : String(draft[key]).trim();
          const swatch = HEX_COLOR.test(color) ? color.toLowerCase() : THEME_COLOR_SWATCH;
          return h('div', { key, className: 'ts-settings-field' },
            h('label', { className: 'ts-settings-label', htmlFor: id }, spec.label),
            h('div', { className: 'ts-color-row' },
              h('input', {
                type: 'color',
                className: 'ts-color-picker',
                value: swatch,
                disabled,
                'aria-label': 'Pick summary text color',
                'aria-describedby': messageId,
                onChange: (event) => edit(key, event.target.value),
              }),
              h('input', {
                id,
                className: 'ts-settings-input ts-color-input',
                type: 'text',
                value: draft[key],
                placeholder: spec.placeholder === undefined ? '' : spec.placeholder,
                maxLength: 7,
                disabled,
                'aria-invalid': error === undefined ? undefined : true,
                'aria-describedby': messageId,
                onChange: (event) => edit(key, event.target.value),
              }),
              h('button', {
                type: 'button',
                className: 'ts-settings-button ts-settings-button-secondary ts-color-reset',
                disabled: disabled || color === '',
                onClick: () => edit(key, ''),
              }, 'Use theme color')),
            error === undefined
              ? h('p', { id: messageId, className: 'ts-settings-hint' }, spec.hint)
              : h('p', { id: messageId, className: 'ts-settings-error' }, error));
        }
        if (spec.kind === 'select') {
          return h('div', { key, className: 'ts-settings-field' },
            h('label', { className: 'ts-settings-label', htmlFor: id }, spec.label),
            h('select', {
              id,
              className: 'ts-settings-input',
              value: draft[key],
              disabled,
              'aria-describedby': messageId,
              onChange: (event) => edit(key, event.target.value),
            }, spec.options.map((option) => h('option', { key: option.value, value: option.value }, option.label))),
            h('p', { id: messageId, className: 'ts-settings-hint' }, spec.hint));
        }
        return h('div', { key, className: 'ts-settings-field' },
          h('label', { className: 'ts-settings-label', htmlFor: id }, spec.label),
          h('input', {
            id,
            className: 'ts-settings-input',
            type: 'text',
            ...(spec.kind === 'number' ? { inputMode: 'numeric' } : {}),
            value: draft[key],
            placeholder: spec.placeholder === undefined ? '' : spec.placeholder,
            maxLength: spec.maxLength,
            disabled,
            'aria-invalid': error === undefined ? undefined : true,
            'aria-describedby': messageId,
            onChange: (event) => edit(key, event.target.value),
          }),
          error === undefined
            ? h('p', { id: messageId, className: 'ts-settings-hint' }, spec.hint)
            : h('p', { id: messageId, className: 'ts-settings-error' }, error));
      }

      return h('div', { className: 'ts-settings', 'data-think-summary-settings': '' },
        header,
        snapshot.writable ? null : h('p', { className: 'ts-settings-notice', role: 'status' },
          'This profile configuration is read-only.'),
        ...SETTINGS_GROUPS.map((group) =>
          h('section', { key: group.title, className: 'ts-settings-group' },
            h('h4', { className: 'ts-settings-group-title' }, group.title),
            h('div', { className: 'ts-settings-card' },
              group.preview === 'appearance' ? renderAppearancePreview() : null,
              group.fields.map(renderField)))),
        h('div', { className: 'ts-settings-footer' },
          notice === null
            ? h('span', { className: 'ts-settings-status' })
            : h('p', { className: 'ts-settings-status', 'data-kind': notice.kind, role: 'status' }, notice.text),
          h('button', {
            type: 'button',
            className: 'ts-settings-button ts-settings-button-secondary',
            disabled: !dirty || saving,
            onClick: discard,
          }, 'Discard'),
          h('button', {
            type: 'button',
            className: 'ts-settings-button',
            disabled: !hasChanges || saving || disabled || !checked.valid,
            onClick: save,
          }, saving ? 'Saving…' : 'Save changes')));
    }

    /** Save is blocked unless the entry is ready, writable, and idle. */
    function isSettingsSaveBlocked(snapshot, saving) {
      return saving === true || snapshot === null || snapshot === undefined
        || snapshot.status !== 'ready' || snapshot.writable === false;
    }

    /* ------------------------------------------------------------------ *
     * Plugin registration
     * ------------------------------------------------------------------ */
    return {
      inject: ['slots', 'configForms'],

      apply(ctx) {
        if (typeof ctx.slots?.inject !== 'function' || typeof ctx.slots?.register !== 'function') {
          console.warn('[dsh-think-summary-en] Missing the slots service; plugin inactive.');
          return;
        }
        ensureStyles();

        try {
          ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
            name: 'conversation.chat.node',
            key: 'assistant-step',
            // Obtain the Chat locale seat (localized markdown chrome and the
            // stopped marker) from DSH 0.4's slot renderer.
            locale: 'chat',
            // The shipped renderer uses priority 0; a lower value shadows it.
            priority: -1,
            inject: (sessionId) => ({ thinkSummarySessionId: sessionId }),
          }, (slotProps) => (StepBoundary === undefined
            ? h(AssistantStep, slotProps)
            : h(StepBoundary, {
              fallback: plainText(slotProps && slotProps.node && slotProps.node.data && slotProps.node.data.blocks,
                slotProps && slotProps.groupPart),
            }, h(AssistantStep, slotProps)))));
        } catch (error) {
          console.warn('[dsh-think-summary-en] Failed to shadow assistant-step; the shipped renderer stays in place:',
            error && error.message ? error.message : String(error));
        }

        const configForm = ctx.configForms !== undefined && ctx.configForms !== null
          && typeof ctx.configForms.get === 'function'
          ? ctx.configForms.get(SETTINGS_ID)
          : undefined;
        if (configForm !== undefined && configForm !== null
          && typeof configForm.getSnapshot === 'function') {
          const syncFromSnapshot = () => {
            try {
              const snapshot = configForm.getSnapshot();
              if (snapshot !== null && snapshot !== undefined && snapshot.status === 'ready') {
                syncConcurrencySettings(snapshot.value);
                syncRateSettings(snapshot.value);
                syncAppearanceSettings(snapshot.value);
              }
            } catch { /* Keep the defaults when the settings form is unavailable. */ }
          };
          syncFromSnapshot();
          if (typeof configForm.subscribe === 'function') {
            try {
              const unsubscribe = configForm.subscribe(syncFromSnapshot);
              if (typeof unsubscribe === 'function' && typeof ctx.effect === 'function') {
                ctx.effect(() => unsubscribe);
              }
            } catch { /* Live sync is optional. */ }
          }
        }
        try {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: SETTINGS_ID,
            order: 35,
            label: () => 'Think Summary',
            inject: () => ({ configForm }),
          }, ThinkSummarySettings));
          ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
            name: 'settings.section.icon',
            id: SETTINGS_ID,
          }, ThinkSummarySettingsIcon));
        } catch (error) {
          console.warn('[dsh-think-summary-en] Failed to register the settings page:',
            error && error.message ? error.message : String(error));
        }
      },
    };
  },
});
