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
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives'); } catch { /* Fall back to plain text. */ }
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
     * Sliding-window rate limit: at most RATE_LIMIT requests per window.
     * A lifetime page cap would eventually exhaust a desktop window that stays
     * open all day; a sliding window recovers automatically.
     */
    const RATE_WINDOW_MS = 10 * 60 * 1000;
    const RATE_LIMIT = 60;
    /** How long to wait before retrying after the rate limiter pauses a row. */
    const RATE_RETRY_MS = 60 * 1000;
    /** After the host explicitly skips a step (budget/disabled), do not retry it for this long. */
    const SUPPRESS_TTL = 10 * 60 * 1000;
    /** Maximum simultaneous requests. */
    const MAX_PARALLEL = 3;
    /** Tooltips for the "Summary paused" state. */
    const PAUSED_HINTS = {
      'rate-limited': 'Requests are too frequent; this resumes automatically when the rate window slides.',
      budget: 'This session has reached its summary call limit.',
      'budget-total': 'This process has reached its total summary call limit.',
      disabled: 'Summaries are disabled in the host configuration.',
    };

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
      while (requestTimes.length > 0 && now - requestTimes[0] >= RATE_WINDOW_MS) requestTimes.shift();
      if (requestTimes.length >= RATE_LIMIT) return false;
      requestTimes.push(now);
      return true;
    }

    /** Concurrency gate: excess requests wait so the host is not flooded. */
    function schedule(task) {
      return new Promise((resolve, reject) => {
        const run = () => {
          active += 1;
          task().then(resolve, reject).finally(() => {
            active -= 1;
            const next = waiters.shift();
            if (next !== undefined) next();
          });
        };
        if (active < MAX_PARALLEL) run();
        else waiters.push(run);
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
.ts-preview{opacity:.72;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ts-pending{opacity:.6;font-style:italic}
.ts-error{opacity:.5;font-size:12px}
.ts-raw{max-height:360px;overflow:auto;overscroll-behavior:contain}
.ts-stopped{display:inline-block;margin-left:6px;font-size:12px;opacity:.55}
.ts-hidden{display:none}
`;

    function ensureStyles() {
      const id = 'dsh-think-summary-en/style';
      if (typeof document === 'undefined') return;
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(id)}]`) !== null) return;
      const tag = document.createElement('style');
      tag.dataset.plugin = 'dsh-think-summary-en';
      tag.dataset.pluginCss = id;
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }

    /* ------------------------------------------------------------------ *
     * Thinking row
     * ------------------------------------------------------------------ */
    function RawReasoning(props) {
      const { text, running, t } = props;
      const labels = React.useMemo(() => {
        try { return markdownLabels(t); } catch { return undefined; }
      }, [t]);
      if (MarkdownText === null) return h('pre', { className: 'ts-raw' }, text);
      return h(MarkdownText, { text, streaming: running, variant: 'compact', labels });
    }

    function SummaryRow(props) {
      const { text, running, sessionId, startedAt, t } = props;
      const [expanded, setExpanded] = React.useState(false);
      const [state, setState] = React.useState({ status: 'idle', bullets: null });
      /** When paused by the rate limiter, retry later; otherwise pause would last until remount. */
      const [attempt, setAttempt] = React.useState(0);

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
              retry = setTimeout(() => { if (alive) setAttempt((value) => value + 1); }, RATE_RETRY_MS);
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
          ? h('div', { className: 'ts-lines' }, state.bullets.map((line, index) => h('div', { key: index, className: 'ts-line' }, line)))
          : state.status === 'loading'
            ? h('div', { className: 'ts-pending' }, preview === '' ? 'Summarizing this step…' : preview)
            : h('div', { className: 'ts-preview' }, preview);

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
        node, groupPart, renderMessageImages, renderSlot, loadImage, useGroupAction, turnProcess, t,
      } = props;
      const sessionId = props.thinkSummarySessionId;
      const data = (node && node.data) || {};
      const blocks = Array.isArray(data.blocks) ? data.blocks : [];
      const running = data.status === 'running';
      const interrupted = data.status === 'interrupted';
      const Hidable = typeof useGroupAction === 'function' ? ProcessReasoning : LegacyProcessReasoning;

      const reasoningHidden = turnProcess !== undefined && turnProcess !== null && turnProcess.foldable === true
        && turnProcess.spec !== undefined && turnProcess.spec !== null
        && turnProcess.spec.answerStep === data.step
        && turnProcess.spec.inlineReasoning === true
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

        if (block.kind === 'image' && (typeof renderSlot === 'function' || typeof renderMessageImages === 'function')) {
          const start = i;
          const group = [block];
          while (i + 1 < blocks.length && blocks[i + 1] && blocks[i + 1].kind === 'image') {
            group.push(blocks[i + 1]);
            i += 1;
          }
          try {
            const images = group.map((item) => ({ attachment: item.attachment }));
            out.push(h(React.Fragment, { key: start }, typeof renderSlot === 'function'
              ? renderSlot('conversation.chat.message.images', { images, align: 'start', loadImage })
              : renderMessageImages({ images, align: 'start' })));
      } catch { /* Image failures must not break text rendering. */ }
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
     * Plugin registration
     * ------------------------------------------------------------------ */
    return {
      inject: ['slots'],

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
      },
    };
  },
});
