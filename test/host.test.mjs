import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../index.js';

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
        webServer: {
          register(route) {
            routes.push(route);
            return () => {};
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
  return {
    handler: routes[0].handler,
    calls: fake.calls,
    cachePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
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

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, 'dsh-think-summary-en');
  assert.match(pkg.repository.url, /Sicaduj\/dsh-think-summary-EN/);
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
