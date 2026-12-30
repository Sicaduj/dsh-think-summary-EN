import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply, Config } from '../index.js';

const REASONING_PREFIX = 'Reasoning trace:\n\n';

/**
 * Create a fake llm service that records requests. `response` can be a string
 * (sent as one text-delta followed by stop) or a function returning chunks.
 */
function makeLlm(response = '- I checked the failing test.\n- I will update the cache key next.\n') {
  const calls = { llm: 0, requests: [], bases: [], efforts: [] };

  function makeStream(request) {
    return (async function* stream() {
      calls.llm += 1;
      calls.requests.push(request);
      if (typeof response === 'function') {
        yield* response(request);
        return;
      }
      yield { type: 'text-delta', text: response };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  }

  return {
    calls,
    llm: {
      async prepareCall(base, _signal, configure) {
        calls.bases.push(base);
        let config = { ...base };
        if (typeof configure === 'function') {
          config = configure(config, {
            reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] },
          });
        }
        calls.efforts.push(config.reasoningEffort);
        return { config, stream: makeStream };
      },
      stream: makeStream,
    },
  };
}

/** Build an app with a fake llm + webServer and return the route handler. */
function createApp({ config = {}, response, seedCache, llm: providedLlm, calls: providedCalls } = {}) {
  const routes = [];
  const fake = providedLlm === undefined ? makeLlm(response) : { llm: providedLlm, calls: providedCalls ?? makeLlm().calls };
  const dir = mkdtempSync(join(tmpdir(), 'think-summary-en-'));
  const cachePath = join(dir, 'cache.json');
  if (seedCache !== undefined) writeFileSync(cachePath, JSON.stringify(seedCache), 'utf8');
  const ctx = {
    llm: fake.llm,
    get: (name) => (name === 'llm' ? fake.llm : undefined),
    inject: (services, callback) => {
      callback({
        llm: fake.llm,
        get: (name) => (name === 'llm' ? fake.llm : undefined),
        effect(callbackEffect) {
          return callbackEffect();
        },
        webServer: {
          register(route) {
            routes.push(route);
            return () => {
              const index = routes.indexOf(route);
              if (index !== -1) routes.splice(index, 1);
            };
          },
        },
      });
    },
  };
  apply(ctx, {
    cacheFile: cachePath,
    minChars: 10,
    ...config,
  });
  assert.equal(routes.length, 1, 'expected exactly one route registration');
  assert.equal(routes[0].auth, 'required', 'route should use the DSH 0.4.1 WebServer auth rule');
  return {
    handler: routes[0].handler,
    calls: fake.calls,
    cachePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Poll a synchronous predicate until it holds or the timeout expires. */
async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** Invoke the handler with a fake request and capture the response. */
async function request(handler, { method = 'POST', path = '/dsh-think-summary/summarize', body, address = '127.0.0.1' } = {}) {
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = {
    method,
    url: path,
    socket: address === undefined ? undefined : { remoteAddress: address },
    async *[Symbol.asyncIterator]() {
      if (payload !== '') yield Buffer.from(payload);
    },
  };
  let status = 0;
  let text = '';
  const res = {
    writeHead(code) {
      status = code;
    },
    end(chunk) {
      text = chunk;
    },
  };
  await handler(req, res);
  return { status, json: text === '' ? null : JSON.parse(text) };
}

test('uses the official DeepSeek Flash defaults and an English progress prompt', async () => {
  const app = createApp({
    response: '- I checked the failing fixture.\n- I will update the cache key next.\n',
  });
  try {
    const { status, json } = await request(app.handler, {
      body: { sessionId: 's1', text: 'I inspected the failing test and found the fixture still uses the old cache key, so I will update it and rerun the suite.' },
    });
    assert.equal(status, 200);
    assert.deepEqual(json.bullets, ['I checked the failing fixture. I will update the cache key next.']);
    assert.equal(json.cached, false);
    assert.equal(json.model, 'deepseek-flash');
    assert.equal(app.calls.llm, 1);

    // Default route and lowest reasoning effort.
    assert.equal(app.calls.bases.length, 1);
    assert.equal(app.calls.bases[0].provider, 'deepseek-official');
    assert.equal(app.calls.bases[0].model, 'deepseek-flash');
    assert.deepEqual(app.calls.efforts, ['off']);

    // Prompt and input are English and refer to an English reasoning trace.
    const sent = app.calls.requests[0];
    assert.match(sent.system, /English/);
    assert.match(sent.system, /reasoning trace/i);
    assert.match(sent.system, /progress/i);
    assert.equal(sent.messages[0].content[0].text.startsWith(REASONING_PREFIX), true);

    const statusResponse = await request(app.handler, { method: 'GET', path: '/dsh-think-summary/status' });
    assert.equal(statusResponse.status, 200);
    assert.equal(statusResponse.json.provider, 'deepseek-official');
    assert.equal(statusResponse.json.model, 'deepseek-flash');
    assert.equal(statusResponse.json.maxInputChars, 12000);
    assert.equal(statusResponse.json.maxProgressChars, 240);
    assert.equal(statusResponse.json.rateLimit, 60);
    assert.equal(statusResponse.json.rateWindowMs, 600000);
    assert.equal(statusResponse.json.rateRetryMs, 60000);
    assert.equal(statusResponse.json.maxConcurrentRequests, 3);
    assert.equal(statusResponse.json.maxConcurrentCalls, 2);
  } finally {
    app.cleanup();
  }
});

test('bundle configuration declares the English plugin, DeepSeek Flash route, and 12000-char cap', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.match(patch, /id:\s*think-summary-en/);
  assert.match(patch, /name:\s*['"]?dsh-think-summary-en['"]?/);
  assert.match(patch, /provider:\s*deepseek-official/);
  assert.match(patch, /model:\s*deepseek-flash/);
  assert.match(patch, /maxInputChars:\s*12000/);
  assert.match(patch, /maxProgressChars:\s*240/);
  assert.match(patch, /rateLimit:\s*60/);
  assert.match(patch, /rateWindowMs:\s*600000/);
  assert.match(patch, /rateRetryMs:\s*60000/);
  assert.match(patch, /maxConcurrentRequests:\s*3/);
  assert.match(patch, /maxConcurrentCalls:\s*2/);
  assert.match(patch, /summaryFontFamily:\s*''/);
  assert.match(patch, /summaryFontSize:\s*13/);
  assert.match(patch, /summaryFontWeight:\s*'400'/);
  assert.match(patch, /summaryFontStyle:\s*normal/);
  assert.match(patch, /summaryLineHeight:\s*21/);
  assert.match(patch, /summaryColor:\s*''/);

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, 'dsh-think-summary-en');
  assert.equal(pkg.version, '0.6.0');
  assert.match(pkg.repository.url, /Sicaduj\/dsh-think-summary-EN/);
  assert.equal(pkg.engines.dsh, '^0.4.1-alpha.1');
  assert.equal(pkg.dsh.compatibility.dsh, '^0.4.1-alpha.1');
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'), true);
  assert.equal(pkg.dsh.client.external.includes('@deepseek-ai/dsh-client-ui-primitives/client'), true);
  assert.equal(pkg.dependencies['@deepseek-ai/schemastery'], '^3.21.1-alpha.1');
});

test('host route registration is released through the Cordis effect lifecycle', () => {
  const routes = [];
  const disposers = [];
  const llm = makeLlm().llm;
  const ctx = {
    llm,
    get: (name) => (name === 'llm' ? llm : undefined),
    inject: (_services, callback) => {
      callback({
        llm,
        get: (name) => (name === 'llm' ? llm : undefined),
        effect(callbackEffect) {
          const dispose = callbackEffect();
          disposers.push(dispose);
          return dispose;
        },
        webServer: {
          register(route) {
            routes.push(route);
            return () => {
              const index = routes.indexOf(route);
              if (index !== -1) routes.splice(index, 1);
            };
          },
        },
      });
    },
  };
  apply(ctx, { cacheFile: '', minChars: 10 });
  assert.equal(routes.length, 1);
  assert.equal(disposers.length, 1);
  assert.equal(typeof disposers[0], 'function');
  disposers[0]();
  assert.equal(routes.length, 0, 'the effect disposer should remove the registered route');
});

test('Config schema exposes the defaults as volatile fields and rejects invalid values', () => {
  const parsed = Config({});
  assert.equal(parsed.enabled.get(), true);
  assert.equal(parsed.provider.get(), 'deepseek-official');
  assert.equal(parsed.model.get(), 'deepseek-flash');
  assert.equal(parsed.maxInputChars.get(), 12000);
  assert.equal(parsed.maxOutputTokens.get(), 2000);
  assert.equal(parsed.timeoutMs.get(), 25000);
  assert.equal(parsed.maxCallsPerSession.get(), 300);
  assert.equal(parsed.maxCallsTotal.get(), 600);
  assert.equal(parsed.minChars.get(), 160);
  assert.equal(parsed.maxProgressChars.get(), 240);
  assert.equal(parsed.rateLimit.get(), 60);
  assert.equal(parsed.rateWindowMs.get(), 600000);
  assert.equal(parsed.rateRetryMs.get(), 60000);
  assert.equal(parsed.maxConcurrentRequests.get(), 3);
  assert.equal(parsed.maxConcurrentCalls.get(), 2);
  assert.equal(parsed.summaryFontFamily.get(), '');
  assert.equal(parsed.summaryFontSize.get(), 13);
  assert.equal(parsed.summaryFontWeight.get(), '400');
  assert.equal(parsed.summaryFontStyle.get(), 'normal');
  assert.equal(parsed.summaryLineHeight.get(), 21);
  assert.equal(parsed.summaryColor.get(), '');
  // cacheFile stays a plain boot-time value and is not an editable volatile field.
  assert.equal(parsed.cacheFile, '');
  assert.throws(() => Config({ maxInputChars: 5 }), /maxInputChars/);
  assert.throws(() => Config({ timeoutMs: 10 }), /timeoutMs/);
  assert.throws(() => Config({ provider: '' }), /provider/);
  assert.throws(() => Config({ minChars: 100 }), /minChars/);
  assert.throws(() => Config({ maxProgressChars: 10 }), /maxProgressChars/);
  assert.throws(() => Config({ maxProgressChars: 5000 }), /maxProgressChars/);
  assert.throws(() => Config({ rateLimit: 0 }), /rateLimit/);
  assert.throws(() => Config({ rateWindowMs: 500 }), /rateWindowMs/);
  assert.throws(() => Config({ rateRetryMs: 5000000 }), /rateRetryMs/);
  assert.throws(() => Config({ maxConcurrentRequests: 0 }), /maxConcurrentRequests/);
  assert.throws(() => Config({ maxConcurrentRequests: 65 }), /maxConcurrentRequests/);
  assert.throws(() => Config({ maxConcurrentCalls: 0 }), /maxConcurrentCalls/);
  assert.throws(() => Config({ maxConcurrentCalls: 65 }), /maxConcurrentCalls/);
  assert.throws(() => Config({ summaryFontFamily: 'x'.repeat(201) }), /summaryFontFamily/);
  assert.throws(() => Config({ summaryFontSize: 8 }), /summaryFontSize/);
  assert.throws(() => Config({ summaryFontSize: 49 }), /summaryFontSize/);
  assert.throws(() => Config({ summaryFontWeight: 'bold' }), /summaryFontWeight/);
  assert.throws(() => Config({ summaryFontStyle: 'oblique' }), /summaryFontStyle/);
  assert.throws(() => Config({ summaryLineHeight: 11 }), /summaryLineHeight/);
  assert.throws(() => Config({ summaryLineHeight: 73 }), /summaryLineHeight/);
  assert.throws(() => Config({ summaryColor: 'red' }), /summaryColor/);
  assert.throws(() => Config({ summaryColor: '#fff' }), /summaryColor/);
  assert.throws(() => Config({ summaryColor: '#12345g' }), /summaryColor/);
  assert.equal(Config({ minChars: 300 }).minChars.get(), 300);
  assert.equal(Config({ maxProgressChars: 600 }).maxProgressChars.get(), 600);
  assert.equal(Config({ rateLimit: 120 }).rateLimit.get(), 120);
  assert.equal(Config({ rateWindowMs: 300000 }).rateWindowMs.get(), 300000);
  assert.equal(Config({ rateRetryMs: 30000 }).rateRetryMs.get(), 30000);
  assert.equal(Config({ maxConcurrentRequests: 6 }).maxConcurrentRequests.get(), 6);
  assert.equal(Config({ maxConcurrentCalls: 4 }).maxConcurrentCalls.get(), 4);
  const styled = Config({
    summaryFontFamily: 'Georgia, serif',
    summaryFontSize: 18,
    summaryFontWeight: '700',
    summaryFontStyle: 'italic',
    summaryLineHeight: 26,
    summaryColor: '#ffcc00',
  });
  assert.equal(styled.summaryFontFamily.get(), 'Georgia, serif');
  assert.equal(styled.summaryFontSize.get(), 18);
  assert.equal(styled.summaryFontWeight.get(), '700');
  assert.equal(styled.summaryFontStyle.get(), 'italic');
  assert.equal(styled.summaryLineHeight.get(), 26);
  assert.equal(styled.summaryColor.get(), '#ffcc00');
  const custom = Config({ provider: 'custom-route', model: 'custom-model', maxInputChars: 8000 });
  assert.equal(custom.provider.get(), 'custom-route');
  assert.equal(custom.model.get(), 'custom-model');
  assert.equal(custom.maxInputChars.get(), 8000);
});

test('volatile config changes take effect live without reapplying the plugin', async () => {
  const state = {
    enabled: true,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    maxInputChars: 300,
    maxOutputTokens: 1000,
    timeoutMs: 25000,
    maxCallsPerSession: 300,
    maxCallsTotal: 600,
    minChars: 10,
  };
  const live = {};
  for (const key of Object.keys(state)) live[key] = { get: () => state[key] };
  const app = createApp({
    config: live,
    response: 'I checked the live settings. I will save the updated values next.',
  });
  try {
    const initial = await request(app.handler, { method: 'GET', path: '/dsh-think-summary/status' });
    assert.equal(initial.json.provider, 'deepseek-official');
    assert.equal(initial.json.maxInputChars, 300);

    state.provider = 'custom-route';
    state.model = 'custom-model';
    state.maxInputChars = 500;
    state.maxOutputTokens = 1500;
    const updated = await request(app.handler, { method: 'GET', path: '/dsh-think-summary/status' });
    assert.equal(updated.json.provider, 'custom-route');
    assert.equal(updated.json.model, 'custom-model');
    assert.equal(updated.json.maxInputChars, 500);

    const longText = 'Live configuration changes must affect the next summary call immediately. '.repeat(20);
    const summary = await request(app.handler, { body: { sessionId: 'live', text: longText } });
    assert.equal(summary.status, 200);
    assert.equal(app.calls.bases.at(-1).provider, 'custom-route');
    assert.equal(app.calls.bases.at(-1).model, 'custom-model');
    assert.equal(app.calls.bases.at(-1).maxTokens, 1500);
    const sent = app.calls.requests.at(-1).messages[0].content[0].text.slice(REASONING_PREFIX.length);
    assert.equal(sent.length, 500);

    state.enabled = false;
    const disabled = await request(app.handler, { body: { sessionId: 'live', text: longText } });
    assert.equal(disabled.json.skipped, 'disabled');
  } finally {
    app.cleanup();
  }
});

test('maxConcurrentCalls gates simultaneous model calls, reads live changes, and drains queued calls', async () => {
  const state = { maxConcurrentCalls: 2 };
  const live = { maxConcurrentCalls: { get: () => state.maxConcurrentCalls } };
  const gates = [];
  let active = 0;
  let peak = 0;
  const response = async function* response() {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => gates.push(resolve));
    active -= 1;
    yield { type: 'text-delta', text: 'I checked the concurrent calls. I will drain the queue next.' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const app = createApp({ config: live, response });
  try {
    const text = (index) => `Reasoning step ${index}: I inspected the queue and verified that each distinct trace reaches the model only when a slot is free.`;
    const pending = [1, 2, 3, 4].map((index) => request(app.handler, {
      body: { sessionId: `s${index}`, text: text(index) },
    }));
    await waitFor(() => gates.length === 2);
    assert.equal(app.calls.llm, 2);
    assert.equal(peak, 2);

    // Raising the live limit opens two new model slots as the running call settles.
    state.maxConcurrentCalls = 3;
    gates.shift()();
    await waitFor(() => gates.length === 3);
    assert.equal(peak, 3);

    while (gates.length > 0) {
      gates.shift()();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const results = await Promise.all(pending);
    assert.equal(results.every((result) => result.status === 200), true);
    assert.equal(app.calls.llm, 4);
    assert.equal(peak, 3);
  } finally {
    app.cleanup();
  }
});

test('an English answer is trimmed to two sentences and keeps decimals and abbreviations intact', async () => {
  const app = createApp({
    response: [
      '```text',
      'I checked values 3.5 and 4.2 at example.com, and the "retry" step still fails. Dr. Smith confirmed the fallback works. I will add a regression test next.',
      '```',
    ].join('\n'),
  });
  try {
    const { json } = await request(app.handler, {
      body: { sessionId: 's1', text: 'I reviewed the retry path and its numeric timing values in the failing test fixture before changing anything.' },
    });
    assert.deepEqual(json.bullets, [
      'I checked values 3.5 and 4.2 at example.com, and the "retry" step still fails. Dr. Smith confirmed the fallback works.',
    ]);
  } finally {
    app.cleanup();
  }
});

test('progress labels, markdown headings, bold markers, and list markers are removed', async () => {
  const app = createApp({
    response: '## Progress\n**Progress:** I checked the failing test. I will patch the retry loop next.\n',
  });
  try {
    const { json } = await request(app.handler, {
      body: { sessionId: 's1', text: 'The retry loop exits too early in this case, so I will inspect the test expectations and patch the loop.' },
    });
    assert.deepEqual(json.bullets, ['I checked the failing test. I will patch the retry loop next.']);
  } finally {
    app.cleanup();
  }
});

test('overlong progress text is capped at 240 characters on a word boundary', async () => {
  const longAnswer = 'I reviewed the cache and quota logic, and confirmed the retry path needs a wider sliding window so a long-running desktop session can recover without getting stuck. I will adjust that window now, update the documentation, and rerun the complete unit suite before I open the pull request for review.';
  const app = createApp({ response: longAnswer });
  try {
    const { json } = await request(app.handler, {
      body: { sessionId: 's1', text: 'I reviewed the cache and quota logic and found that the retry path needs a wider sliding window.' },
    });
    assert.equal(json.bullets.length, 1);
    assert.ok(json.bullets[0].length <= 240, `expected <= 240 chars, got ${json.bullets[0].length}`);
    assert.ok(json.bullets[0].endsWith('…'));
    const finalWord = json.bullets[0].slice(0, -1).trimEnd().split(/\s+/).at(-1);
    const sourceWords = longAnswer.replace(/[.,]/g, ' ').split(/\s+/);
    assert.ok(sourceWords.includes(finalWord), `expected whole word before ellipsis, got "${finalWord}"`);
  } finally {
    app.cleanup();
  }
});

test('maxProgressChars controls the cap and takes effect live without dropping cached shorter summaries', async () => {
  const longAnswer = 'I reviewed the cache and quota logic, and confirmed the retry path needs a wider sliding window so a long-running desktop session can recover without getting stuck. I will adjust that window now, update the documentation, and rerun the complete unit suite before I open the pull request for review.';
  assert.ok(longAnswer.length > 240 && longAnswer.length <= 300);
  const state = { maxProgressChars: 240, minChars: 10 };
  const live = {};
  for (const key of Object.keys(state)) live[key] = { get: () => state[key] };
  const app = createApp({ config: live, response: longAnswer });
  try {
    const body = { sessionId: 'live-cap', text: 'I reviewed the cache and quota logic and found that the retry path needs a wider sliding window.' };
    const capped = await request(app.handler, { body });
    assert.ok(capped.json.bullets[0].length <= 240);
    assert.ok(capped.json.bullets[0].endsWith('…'));
    assert.match(app.calls.requests[0].system, /within 240 characters/);

    state.maxProgressChars = 300;
    const widened = await request(app.handler, { body });
    assert.equal(widened.json.cached, false, 'a changed cap skips the default-length cache entry');
    assert.equal(widened.json.bullets[0], longAnswer);
    assert.match(app.calls.requests.at(-1).system, /within 300 characters/);

    const status = await request(app.handler, { method: 'GET', path: '/dsh-think-summary/status' });
    assert.equal(status.json.maxProgressChars, 300);
  } finally {
    app.cleanup();
  }
});

test('default maxInputChars clamps a long English trace strictly to 12000 characters', async () => {
  const app = createApp({ response: 'I reviewed the long trace. I will shorten it next.' });
  try {
    const longText = 'The plugin should summarize this English reasoning sentence accurately. '.repeat(220);
    assert.ok(longText.length > 12000);
    const { status } = await request(app.handler, {
      body: { sessionId: 's1', text: longText },
    });
    assert.equal(status, 200);
    const sent = app.calls.requests[0].messages[0].content[0].text;
    const clamped = sent.slice(REASONING_PREFIX.length);
    assert.equal(clamped.length, 12000);
    assert.match(clamped, /characters omitted in the middle/);
    assert.equal(clamped.startsWith(longText.slice(0, 40)), true);
    assert.equal(clamped.endsWith(longText.slice(-40)), true);
  } finally {
    app.cleanup();
  }
});

test('old bullet-format and old prompt-version cache entries are ignored', async () => {
  const text = 'I read the plugin code and confirmed the summary is requested from the local endpoint. Next I will adjust the client quota logic.';
  const legacyKey = createHash('sha1').update(text).digest('hex');
  const oldPromptKey = createHash('sha1').update('progress-v2').update('\n').update(text).digest('hex');
  const app = createApp({
    response: 'I reviewed the plugin code. I will adjust the client quota logic next.',
    seedCache: { [legacyKey]: ['Old bullet'], [oldPromptKey]: ['Old Chinese-era summary'] },
  });
  try {
    const { json } = await request(app.handler, { body: { sessionId: 's1', text } });
    assert.equal(json.cached, false);
    assert.equal(app.calls.llm, 1);
  } finally {
    app.cleanup();
  }
});

test('identical reasoning is served from cache without a second call', async () => {
  const app = createApp();
  try {
    const body = { sessionId: 's1', text: 'I checked the worker loop and confirmed it waits for the next event before retrying the failed request.' };
    const first = await request(app.handler, { body });
    const second = await request(app.handler, { body });
    assert.equal(first.json.cached, false);
    assert.equal(second.json.cached, true);
    assert.equal(app.calls.llm, 1);
  } finally {
    app.cleanup();
  }
});

test('short reasoning is skipped', async () => {
  const app = createApp({ config: { minChars: 50 } });
  try {
    const { json } = await request(app.handler, { body: { sessionId: 's1', text: 'short' } });
    assert.equal(json.skipped, 'too-short');
    assert.equal(app.calls.llm, 0);
  } finally {
    app.cleanup();
  }
});

test('the master switch disables model calls', async () => {
  const app = createApp({ config: { enabled: false } });
  try {
    const { json } = await request(app.handler, { body: { sessionId: 's1', text: 'z'.repeat(200) } });
    assert.equal(json.skipped, 'disabled');
    assert.equal(app.calls.llm, 0);
  } finally {
    app.cleanup();
  }
});

test('summarize requires POST', async () => {
  const app = createApp();
  try {
    const { status } = await request(app.handler, { method: 'GET' });
    assert.equal(status, 405);
  } finally {
    app.cleanup();
  }
});

test('non-loopback callers are rejected', async () => {
  const app = createApp();
  try {
    const { status } = await request(app.handler, { address: '10.1.2.3', body: { text: 'x' } });
    assert.equal(status, 403);
    assert.equal(app.calls.llm, 0);
  } finally {
    app.cleanup();
  }
});

test('oversized bodies are rejected', async () => {
  const app = createApp();
  try {
    const { status } = await request(app.handler, { body: 'x'.repeat(600 * 1024) });
    assert.equal(status, 413);
    assert.equal(app.calls.llm, 0);
  } finally {
    app.cleanup();
  }
});

test('a truncated model answer returns an English error and is not cached', async () => {
  const app = createApp({
    response: () => [{ type: 'finish', reason: { kind: 'max-tokens' } }],
  });
  try {
    const body = { sessionId: 's1', text: 'w'.repeat(200) };
    const first = await request(app.handler, { body });
    assert.equal(first.status, 500);
    assert.match(first.json.error, /maximum token limit/);
    const second = await request(app.handler, { body });
    assert.equal(second.status, 500);
    assert.equal(app.calls.llm, 2);
  } finally {
    app.cleanup();
  }
});

test('missing finish, aborted calls, and empty output produce English errors', async () => {
  const cases = [
    {
      name: 'missing finish',
      response: () => [{ type: 'text-delta', text: 'I checked the build.' }],
      pattern: /no finish chunk/,
    },
    {
      name: 'aborted',
      response: () => [{ type: 'finish', reason: { kind: 'aborted' } }],
      pattern: /cancelled or timed out/,
    },
    {
      name: 'empty output',
      response: () => [{ type: 'finish', reason: { kind: 'stop' } }],
      pattern: /no usable progress sentence/,
    },
  ];

  for (const item of cases) {
    const app = createApp({ response: item.response });
    try {
      const { status, json } = await request(app.handler, {
        body: { sessionId: 's1', text: 'I inspected the failing build output and traced it to the summary response parser.' },
      });
      assert.equal(status, 500, item.name);
      assert.match(json.error, item.pattern, item.name);
    } finally {
      app.cleanup();
    }
  }
});
