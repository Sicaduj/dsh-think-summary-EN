/**
 * dsh-think-summary-en · Host half
 *
 * Condenses one step of raw reasoning into 1–2 plain English progress
 * sentences for the client's collapsed row.
 *
 * Why the host: the browser cannot reach `ctx.llm`, so model calls live here.
 * This half only does three things:
 *   1. exposes one loopback HTTP endpoint for the client;
 *   2. calls `ctx.llm.stream` with a lightweight configured model;
 *   3. caches results and enforces call budgets.
 *
 * Design choices:
 *   - Summarize only after a step settles; never mid-stream.
 *   - Identical text is billed once (SHA-1 key + in-process and disk cache).
 *   - Every failure degrades gracefully to the raw first-line preview.
 *   - Services are acquired with runtime `inject` rather than static `inject`:
 *     Cordis treats static inject as a hard gate, so one missing optional
 *     service would silently deactivate the whole plugin.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import Schema from '@deepseek-ai/schemastery';

export const name = 'dsh-think-summary-en';

const ROUTE = '/dsh-think-summary';

/** Accept requests only from loopback: this endpoint is for the local browser. */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** Request body cap so a local process cannot exhaust memory with one huge JSON body. */
const MAX_BODY_BYTES = 512 * 1024;
/** Default maximum simultaneous model calls, to avoid exhausting quota. */
const DEFAULT_MAX_CONCURRENT_CALLS = 2;
/** Default maximum simultaneous browser summary requests. */
const DEFAULT_MAX_CONCURRENT_REQUESTS = 3;
/** Maximum length of the progress sentence(s) returned to the client. */
const MAX_PROGRESS_CHARS = 240;

const DEFAULTS = {
  // Master switch: when off the endpoint remains, but makes no model calls.
  enabled: true,
  // Official DeepSeek API route; DeepSeek-V4.1-Flash is model id `deepseek-flash`.
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  // Maximum input characters per summary (longer traces are clamped head+tail).
  maxInputChars: 12000,
  maxOutputTokens: 2000,
  timeoutMs: 25000,
  // Maximum summary calls per session, to prevent runaway billing.
  maxCallsPerSession: 300,
  // Process-wide ceiling, to avoid a burst of backfill calls on old sessions.
  maxCallsTotal: 600,
  // Traces shorter than this are not worth summarizing.
  minChars: 160,
  // Maximum characters of progress text returned to the client.
  maxProgressChars: MAX_PROGRESS_CHARS,
  // Client-side sliding-window rate limit (per browser page).
  rateLimit: 60,
  rateWindowMs: 10 * 60 * 1000,
  rateRetryMs: 60 * 1000,
  // Concurrency gates: browser requests and host model calls.
  maxConcurrentRequests: DEFAULT_MAX_CONCURRENT_REQUESTS,
  maxConcurrentCalls: DEFAULT_MAX_CONCURRENT_CALLS,
  // Typography for the Thinking summary block (client-side presentation only).
  summaryFontFamily: '',
  summaryFontSize: 13,
  summaryFontWeight: '400',
  summaryFontStyle: 'normal',
  summaryLineHeight: 21,
  summaryColor: '',
  // Disk cache location (empty string means memory only).
  cacheFile: '',
};

/**
 * Validated plugin configuration. Every runtime preference is volatile so the
 * DSH Settings form can edit it live through the shared config form service.
 * `cacheFile` is a boot-time path and stays out of the live settings form.
 */
export const Config = Schema.object({
  enabled: Schema.boolean()
    .default(DEFAULTS.enabled)
    .description('Master switch for summary generation. When off, the UI falls back to raw previews and no model calls are made.')
    .volatile(),
  provider: Schema.string()
    .min(1)
    .default(DEFAULTS.provider)
    .description('Registered LLM provider route used for summaries. Defaults to the official DeepSeek API provider.')
    .volatile(),
  model: Schema.string()
    .min(1)
    .default(DEFAULTS.model)
    .description('Model ID used for summaries. deepseek-flash is DeepSeek-V4.1-Flash on the official DeepSeek API.')
    .volatile(),
  maxInputChars: Schema.number()
    .min(100)
    .max(200000)
    .step(1)
    .default(DEFAULTS.maxInputChars)
    .description('Maximum reasoning-trace characters sent to the model per summary; longer traces are clamped head and tail.')
    .volatile(),
  maxOutputTokens: Schema.number()
    .min(50)
    .max(32768)
    .step(1)
    .default(DEFAULTS.maxOutputTokens)
    .description('Maximum completion tokens allowed for a summary call, including any model reasoning tokens.')
    .volatile(),
  timeoutMs: Schema.number()
    .min(1000)
    .max(300000)
    .step(1)
    .default(DEFAULTS.timeoutMs)
    .description('Per-call timeout in milliseconds.')
    .volatile(),
  maxCallsPerSession: Schema.number()
    .min(0)
    .max(10000)
    .step(1)
    .default(DEFAULTS.maxCallsPerSession)
    .description('Maximum summary calls per session. Set to 0 to disable calls for every session.')
    .volatile(),
  maxCallsTotal: Schema.number()
    .min(0)
    .max(100000)
    .step(1)
    .default(DEFAULTS.maxCallsTotal)
    .description('Maximum summary calls per process until restart. Set to 0 to disable all calls.')
    .volatile(),
  minChars: Schema.number()
    .min(160)
    .max(100000)
    .step(1)
    .default(DEFAULTS.minChars)
    .description('Reasoning traces shorter than this are not summarized. Minimum and default: 160.')
    .volatile(),
  maxProgressChars: Schema.number()
    .min(40)
    .max(4000)
    .step(1)
    .default(DEFAULTS.maxProgressChars)
    .description('Maximum characters in a returned progress summary; longer output is trimmed at a word boundary with an ellipsis.')
    .volatile(),
  rateLimit: Schema.number()
    .min(1)
    .max(10000)
    .step(1)
    .default(DEFAULTS.rateLimit)
    .description('Maximum summary requests the browser may send in one sliding rate window. Default: 60.')
    .volatile(),
  rateWindowMs: Schema.number()
    .min(1000)
    .max(3600000)
    .step(1)
    .default(DEFAULTS.rateWindowMs)
    .description('Length of the client-side sliding rate window in milliseconds. Default: 600000 (10 minutes).')
    .volatile(),
  rateRetryMs: Schema.number()
    .min(1000)
    .max(600000)
    .step(1)
    .default(DEFAULTS.rateRetryMs)
    .description('How long a rate-limited row waits before retrying, in milliseconds. Default: 60000 (1 minute).')
    .volatile(),
  maxConcurrentRequests: Schema.number()
    .min(1)
    .max(64)
    .step(1)
    .default(DEFAULTS.maxConcurrentRequests)
    .description('Maximum simultaneous summary requests the browser may have in flight. Default: 3.')
    .volatile(),
  maxConcurrentCalls: Schema.number()
    .min(1)
    .max(64)
    .step(1)
    .default(DEFAULTS.maxConcurrentCalls)
    .description('Maximum simultaneous summary calls to the configured model. Default: 2.')
    .volatile(),
  summaryFontFamily: Schema.string()
    .max(200)
    .default(DEFAULTS.summaryFontFamily)
    .description('CSS font-family for the Thinking summary text, for example "Georgia, serif". Leave empty to inherit the UI font.')
    .volatile(),
  summaryFontSize: Schema.number()
    .min(9)
    .max(48)
    .step(1)
    .default(DEFAULTS.summaryFontSize)
    .description('Font size in pixels for the Thinking summary text. Default: 13.')
    .volatile(),
  summaryFontWeight: Schema.union(['300', '400', '500', '600', '700', '800'])
    .default(DEFAULTS.summaryFontWeight)
    .description('Font weight for the Thinking summary text. Default: 400 (regular).')
    .volatile(),
  summaryFontStyle: Schema.union(['normal', 'italic'])
    .default(DEFAULTS.summaryFontStyle)
    .description('Font style for the Thinking summary text. Default: normal.')
    .volatile(),
  summaryLineHeight: Schema.number()
    .min(12)
    .max(72)
    .step(1)
    .default(DEFAULTS.summaryLineHeight)
    .description('Line height in pixels for the Thinking summary text. Default: 21.')
    .volatile(),
  summaryColor: Schema.string()
    .pattern(/^(?:#[0-9a-fA-F]{6})?$/u)
    .default(DEFAULTS.summaryColor)
    .description('Text color for the Thinking summary as a six-digit hex value, for example #d6d6d6. Leave empty to inherit the theme text color.')
    .volatile(),
  cacheFile: Schema.string()
    .default(DEFAULTS.cacheFile)
    .description('Optional boot-time cache file path. Empty uses ~/.dsh/storages/think-summary-en/cache.json.'),
});

/** Bound a configured progress length to a safe positive integer. */
function progressLimit(value) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : MAX_PROGRESS_CHARS;
}

function systemPrompt(maxChars) {
  return [
    'You are the progress narrator for a coding-assistant conversation.',
    'The input is one step of the assistant\'s internal reasoning trace, written in English and possibly containing code snippets.',
    'Task: write 1-2 natural English sentences of progress, as a colleague would speak: first say what you finished or saw, then what you found and what you will do next.',
    'Requirements:',
    `- Use at most two sentences and keep the summary within ${maxChars} characters.`,
    '- Report progress, not a checklist of conclusions. Connect the thoughts naturally, for example: "I checked the event order and found the stall is in memory extraction, so I will add a timeout next."',
    '- Do not repeat tool names, paste code, use bullet points, Markdown, or headings.',
    '- Output only the progress sentence(s), with no explanation, preamble, or label.',
    '- Example: I finished reading both halves of the plugin, confirmed summaries use the local endpoint, and will update the client quota logic next.',
    '- Example: The tests pass, but the failure fallback is not covered yet, so I plan to add a case that skips the budget check.',
  ].join('\n');
}

/** Prompt/cache schema version: bump whenever the prompt or output format changes. */
const PROMPT_VERSION = 'progress-en-v1';

/** Clamp text to at most `max` characters, keeping the head and tail. */
function clampText(text, max) {
  if (!Number.isFinite(max) || max <= 0) return '';
  if (text.length <= max) return text;

  // The marker's omitted-character count has a stable digit length after one
  // or two iterations; then kept + marker.length equals max exactly.
  let marker = `\n… (${text.length - max} characters omitted in the middle) …\n`;
  for (let i = 0; i < 4; i += 1) {
    const kept = max - marker.length;
    if (kept <= 0) return text.slice(0, max);
    const next = `\n… (${text.length - kept} characters omitted in the middle) …\n`;
    if (next.length === marker.length) {
      marker = next;
      break;
    }
    marker = next;
  }

  const kept = max - marker.length;
  if (kept <= 0) return text.slice(0, max);
  const head = Math.floor(kept * 0.6);
  const tail = kept - head;
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

/**
 * Cache key: mixes in the prompt version so old formats never collide. A
 * non-default progress cap is part of the key so changing it invalidates the
 * previously trimmed summary for the same text without discarding default ones.
 */
function cacheKey(text, maxChars = MAX_PROGRESS_CHARS) {
  const hash = createHash('sha1').update(PROMPT_VERSION).update('\n');
  if (maxChars !== MAX_PROGRESS_CHARS) hash.update(`max-progress-chars:${maxChars}\n`);
  return hash.update(text).digest('hex');
}

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'fig', 'no', 'inc', 'ltd', 'e.g', 'i.e',
]);

/** Whether the terminator at `index` ends an English sentence. */
function isSentenceEnd(text, index) {
  const ch = text[index];
  if (ch !== '!' && ch !== '?' && ch !== '.') return false;
  let next = index + 1;
  while (next < text.length && /["'”’)\]]/u.test(text[next])) next += 1;
  if (next === text.length) return true;
  if (!/\s/u.test(text[next])) return false;
  if (ch !== '.') return true;
  // Decimals, domains, and ellipses have no whitespace after the period.
  const before = text.slice(0, index);
  const tokenMatch = before.match(/([A-Za-z][A-Za-z.]*)$/u);
  const token = tokenMatch === null ? '' : tokenMatch[1].toLowerCase();
  if (ABBREVIATIONS.has(token)) return false;
  // Protect initials such as "U.S." and "A. Smith" from splitting.
  if (/^(?:[a-z]\.)+[a-z]?$/u.test(token)) return false;
  return true;
}

/** Split a paragraph into sentences, preserving decimals and common abbreviations. */
function splitSentences(text) {
  const sentences = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (!isSentenceEnd(text, i)) continue;
    let end = i + 1;
    while (end < text.length && /["'”’)\]]/u.test(text[end])) end += 1;
    const sentence = text.slice(start, end).trim();
    if (sentence !== '') sentences.push(sentence);
    start = end;
    i = end - 1;
  }
  if (start < text.length) {
    const sentence = text.slice(start).trim();
    if (sentence !== '') sentences.push(sentence);
  }
  return sentences;
}

/** Trim to a word boundary and append an ellipsis, never exceeding `max`. */
function trimToWordBoundary(text, max) {
  if (text.length <= max) return text;
  const slice = text.slice(0, Math.max(0, max - 1));
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(max * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[\s,;:.!?-]+$/u, '')}…`;
}

/**
 * Normalize model output into a progress paragraph. Tolerates lists, headings,
 * bold markers, code fences, and a leading "Progress:" label. Returns an array
 * to stay compatible with the client's bullet list rendering.
 */
function parseProgress(output, maxChars = MAX_PROGRESS_CHARS) {
  const lines = String(output)
    .replace(/```[^\n]*\n?/gu, '')
    .replace(/```/gu, '')
    .split(/\r?\n/u)
    .map((line) => line.replace(/\*\*/gu, '').trim())
    .filter((line) => line !== '')
    .map((line) => line.replace(/^(?:[-*•]|\d+[.)])\s*/u, ''))
    .map((line) => line.replace(/^#{1,6}\s*/u, ''))
    .map((line) => line.replace(/^(?:progress|summary|update|status|thinking)\s*:\s*/iu, ''))
    .filter((line) => line !== '')
    .filter((line) => !/^(?:progress|summary|update|status|thinking):?$/iu.test(line));

  const joined = lines.join(' ').replace(/\*\*/gu, '').replace(/\s+/gu, ' ').trim();
  if (joined === '') return [];

  const sentences = splitSentences(joined);
  if (sentences.length === 0) return [];
  const firstTwo = sentences.slice(0, 2);
  const picked = trimToWordBoundary(firstTwo.join(' ').trim(), progressLimit(maxChars));
  return picked === '' ? [] : [picked];
}

/**
 * Terminal finish chunk -> human-readable error; undefined means normal stop.
 * The chunk shape is `{ type: 'finish', reason: { kind, failure } }`.
 */
function finishError(finish) {
  if (finish === undefined || finish === null) return 'The model returned no finish chunk';
  if (finish.kind === 'stop') return undefined;
  if (finish.kind === 'max-tokens') return 'Summary output exceeded the maximum token limit';
  if (finish.kind === 'aborted') return 'Summary request was cancelled or timed out';
  const failure = finish.failure;
  const code = failure && typeof failure.code === 'string' ? failure.code : finish.kind;
  const message = failure && typeof failure.message === 'string' ? failure.message : '';
  return message === '' ? String(code) : `${code}: ${message}`;
}

/**
 * Register the summary endpoint.
 * @param ctx - Host context; `llm` and `webServer` are acquired through runtime inject.
 * @param config - Plugin configuration.
 */
/** Whether the request comes from loopback (unit tests without a socket pass). */
function isLoopbackRequest(req) {
  const address = req !== null && req !== undefined && req.socket ? req.socket.remoteAddress : undefined;
  if (address === undefined || address === null) return true;
  return LOOPBACK.has(address);
}

/** Default cache file: ~/.dsh/storages/think-summary-en/cache.json */
function defaultCacheFile() {
  const home = typeof process !== 'undefined' && process.env && process.env.DSH_HOME
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh');
  return join(home, 'storages', 'think-summary-en', 'cache.json');
}

/** Read a plain test value or a live Cordis Volatile config field. */
function readConfigValue(source, key) {
  const raw = source[key];
  const value = raw !== null && typeof raw === 'object' && typeof raw.get === 'function'
    ? raw.get()
    : raw;
  return value === undefined || value === null ? DEFAULTS[key] : value;
}

export function apply(ctx, config = {}) {
  const source = config !== null && typeof config === 'object' ? config : {};
  /** Current value of a config field, including live Settings edits. */
  const option = (key) => readConfigValue(source, key);
  /** @type {Map<string, string[]>} text fingerprint -> progress sentences */
  const cache = new Map();

  // Disk cache so restarts do not re-bill the same steps. Failures are ignored.
  const configuredCacheFile = option('cacheFile');
  const cacheFile = configuredCacheFile === '' ? defaultCacheFile() : configuredCacheFile;
  if (typeof cacheFile === 'string' && cacheFile !== '') {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (parsed !== null && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed)) {
          if (Array.isArray(value) && value.length > 0) cache.set(key, value.slice(0, 3));
        }
      }
    } catch { /* Missing or corrupt cache: start empty. */ }
  }

  let saveTimer = null;
  function persist() {
    if (typeof cacheFile !== 'string' || cacheFile === '') return undefined;
    if (saveTimer !== null) return undefined;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        // Keep only the newest 2000 entries so the file cannot grow forever.
        const entries = [...cache.entries()].slice(-2000);
        mkdirSync(dirname(cacheFile), { recursive: true });
        const temp = `${cacheFile}.tmp`;
        writeFileSync(temp, JSON.stringify(Object.fromEntries(entries)), 'utf8');
        renameSync(temp, cacheFile);
      } catch { /* Disk failures never break a summary. */ }
    }, 2000);
    if (typeof saveTimer.unref === 'function') saveTimer.unref();
    return undefined;
  }
  /** @type {Map<string, Promise<string[]>>} Concurrent requests sharing one fingerprint */
  const inflight = new Map();
  /** @type {Map<string, number>} Session -> calls already counted */
  const calls = new Map();
  let totalCalls = 0;

  const log = (message) => {
    try { console.log(`[dsh-think-summary-en] ${message}`); } catch { /* ignore */ }
  };

  /** Build a summarizer around the given llm service (with concurrency dedupe). */
  function makeSummarizer(llm) {
    let running = 0;
    const waiting = [];
    /** Read the live concurrency gate so Settings edits apply without a restart. */
    function concurrencyLimit() {
      const number = Number(option('maxConcurrentCalls'));
      return Number.isFinite(number) && number >= 1
        ? Math.min(64, Math.floor(number))
        : DEFAULT_MAX_CONCURRENT_CALLS;
    }
    function drain() {
      while (running < concurrencyLimit() && waiting.length > 0) {
        const next = waiting.shift();
        next();
      }
    }
    /** Concurrency gate: excess calls wait instead of hitting the quota at once. */
    function withSlot(task) {
      return new Promise((resolve, reject) => {
        const run = () => {
          running += 1;
          task().then(resolve, reject).finally(() => {
            running -= 1;
            drain();
          });
        };
        waiting.push(run);
        drain();
      });
    }

    return async function summarize(text, sessionId) {
      const maxChars = progressLimit(option('maxProgressChars'));
      const fingerprint = cacheKey(text, maxChars);
      const cached = cache.get(fingerprint);
      if (cached !== undefined) return { bullets: cached, cached: true };

      const pending = inflight.get(fingerprint);
      if (pending !== undefined) return { bullets: await pending, cached: true };

      const task = withSlot(async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), option('timeoutMs'));
        try {
          let output = '';
          let finish;
          const base = {
            provider: option('provider'),
            model: option('model'),
            maxTokens: option('maxOutputTokens'),
          };
          // Summaries do not need deep reasoning. Pick the model's lowest
          // reasoning effort so maxTokens is not spent thinking instead of
          // answering. DeepSeek's official model exposes "off" first.
          const call = typeof llm.prepareCall === 'function'
            ? await llm.prepareCall(base, controller.signal, (controls, model) => {
              const effort = model?.reasoning?.efforts?.[0]?.id;
              return effort === undefined ? controls : { ...controls, reasoningEffort: effort };
            })
            : { config: base, stream: llm.stream.bind(llm) };

          const stream = call.stream({
            ...call.config,
            // Some routed providers require a session identifier on the request.
            ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
            system: systemPrompt(maxChars),
            messages: [{
              role: 'user',
              content: [{ type: 'text', text: `Reasoning trace:\n\n${text}` }],
            }],
            signal: controller.signal,
          });
          for await (const chunk of stream) {
            if (chunk === null || chunk === undefined) continue;
            if (chunk.type === 'text-delta' && typeof chunk.text === 'string') output += chunk.text;
            else if (chunk.type === 'finish') finish = chunk.reason;
          }
          const failure = finishError(finish);
          if (failure !== undefined) throw new Error(failure);
          const bullets = parseProgress(output, maxChars);
          if (bullets.length === 0) throw new Error('The model returned no usable progress sentence');
          cache.set(fingerprint, bullets);
          persist();
          return bullets;
        } finally {
          clearTimeout(timer);
          inflight.delete(fingerprint);
        }
      });

      inflight.set(fingerprint, task);
      return { bullets: await task, cached: false };
    };
  }

  ctx.inject(['llm', 'webServer'], (scoped) => {
    /**
     * Cordis service proxies check the current fiber's injects on every
     * property access. HTTP callbacks run outside the registration fiber, so
     * capture and bind the service methods while the fiber is still active.
     */
    const llmService = (() => {
      try {
        if (typeof scoped.get === 'function') {
          const direct = scoped.get('llm');
          if (direct !== undefined) return direct;
        }
      } catch { /* Fall back to the proxy. */ }
      return scoped.llm;
    })();
    const streamLlm = llmService.stream.bind(llmService);
    const prepareCall = typeof llmService.prepareCall === 'function'
      ? llmService.prepareCall.bind(llmService)
      : undefined;
    const summarize = makeSummarizer({ stream: streamLlm, prepareCall });

    const routes = {
      /** Diagnostic route: effort levels exposed by the model and the chosen one. */
      async debug() {
        if (typeof llmService.prepareCall !== 'function') return { prepareCall: false };
        let seen = null;
        const call = await llmService.prepareCall(
          { provider: option('provider'), model: option('model'), maxTokens: option('maxOutputTokens') },
          new AbortController().signal,
          (controls, model) => {
            seen = model;
            const effort = model?.reasoning?.efforts?.[0]?.id;
            return effort === undefined ? controls : { ...controls, reasoningEffort: effort };
          },
        );
        return {
          reasoning: seen && seen.reasoning ? seen.reasoning : null,
          contextWindow: seen ? seen.contextWindow : null,
          output: seen ? seen.maxOutputTokens ?? null : null,
          chosen: call.config.reasoningEffort ?? null,
        };
      },
      async status() {
        return {
          ok: true,
          enabled: option('enabled'),
          provider: option('provider'),
          model: option('model'),
          maxInputChars: option('maxInputChars'),
          maxProgressChars: option('maxProgressChars'),
          rateLimit: option('rateLimit'),
          rateWindowMs: option('rateWindowMs'),
          rateRetryMs: option('rateRetryMs'),
          maxConcurrentRequests: option('maxConcurrentRequests'),
          maxConcurrentCalls: option('maxConcurrentCalls'),
          cached: cache.size,
          calls: [...calls.values()].reduce((a, b) => a + b, 0),
        };
      },
      async summarize(args) {
        if (option('enabled') === false) return { skipped: 'disabled' };
        const text = typeof args.text === 'string' ? args.text : '';
        const sessionId = typeof args.sessionId === 'string' ? args.sessionId : 'unknown';
        if (text.trim().length < option('minChars')) return { skipped: 'too-short' };

        const used = calls.get(sessionId) ?? 0;
        if (used >= option('maxCallsPerSession')) return { skipped: 'budget' };
        if (totalCalls >= option('maxCallsTotal')) return { skipped: 'budget-total' };

        const clamped = clampText(text, option('maxInputChars'));
        const maxChars = progressLimit(option('maxProgressChars'));
        const fingerprint = cacheKey(clamped, maxChars);
        if (!cache.has(fingerprint)) {
          calls.set(sessionId, used + 1);
          totalCalls += 1;
        }

        const result = await summarize(clamped, sessionId);
        return { bullets: result.bullets, cached: result.cached, model: option('model') };
      },
    };

    const handler = async (req, res) => {
      const send = (status, payload) => {
        let body = '';
        try { body = JSON.stringify(payload); } catch { body = '{"error":"serialize failed"}'; }
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(body);
      };
      try {
        if (!isLoopbackRequest(req)) { send(403, { error: 'loopback only' }); return; }

        const url = new URL(req.url || '/', 'http://localhost');
        if (!url.pathname.startsWith(`${ROUTE}/`)) { send(404, { error: 'not found' }); return; }
        const method = decodeURIComponent(url.pathname.slice(ROUTE.length + 1));
        const fn = Object.hasOwn(routes, method) ? routes[method] : null;
        if (fn === null) { send(404, { error: `unknown method: ${method}` }); return; }

        if (method === 'summarize' && req.method !== 'POST') {
          send(405, { error: 'summarize requires POST' });
          return;
        }

        let args = {};
        if (req.method === 'POST') {
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) { send(413, { error: 'body too large' }); return; }
            chunks.push(chunk);
          }
          const raw = Buffer.concat(chunks).toString('utf8');
          if (raw.length > 0) {
            try { args = JSON.parse(raw); } catch { send(400, { error: 'invalid JSON body' }); return; }
          }
        }
        send(200, await fn(args));
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        log(`request failed: ${message}`);
        send(500, { error: message });
      }
    };

    const registerRoute = () => {
      try {
        // DSH 0.4 authenticates WebServer routes through the `auth` rule before
        // invoking the handler. `required` matches the browser session cookie
        // used by DSH's own `/api` transport and replaces the removed
        // connection.requestRejection hook.
        const dispose = scoped.webServer.register({
          kind: 'prefix',
          path: ROUTE,
          auth: 'required',
          handler,
        });
        log(`route registered at ${ROUTE} (${option('provider')}/${option('model')})`);
        return dispose;
      } catch (error) {
        log(`route registration failed: ${error && error.message ? error.message : String(error)}`);
        return undefined;
      }
    };
    // Register through an effect so plugin reload/HMR disposes the route before
    // the next apply registers the same prefix (0.4 rejects duplicates).
    if (typeof scoped.effect === 'function') {
      scoped.effect(() => registerRoute(), 'dsh-think-summary-en: summary route');
    } else {
      registerRoute();
    }
  });
}
