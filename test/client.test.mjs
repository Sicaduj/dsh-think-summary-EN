import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

/** Small React-compatible hook runtime sufficient to render the client module in Node. */
function createMiniReact() {
  let current = null;
  let requestRender = () => {};

  const depsChanged = (previous, next) => previous === undefined || next === undefined
    || previous.length !== next.length
    || previous.some((value, index) => !Object.is(value, next[index]));

  const React = {
    Fragment: Symbol('Fragment'),
    Component: class Component {
      constructor(props) {
        this.props = props;
        this.state = {};
      }
    },
    createElement(type, props, ...children) {
      const value = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
      return { type, props: { ...(props ?? {}), children: value } };
    },
    useState(initial) {
      const instance = current;
      const index = instance.hookIndex++;
      if (!(index in instance.hooks)) {
        instance.hooks[index] = typeof initial === 'function' ? initial() : initial;
      }
      return [instance.hooks[index], (next) => {
        const value = typeof next === 'function' ? next(instance.hooks[index]) : next;
        if (!Object.is(value, instance.hooks[index])) {
          instance.hooks[index] = value;
          requestRender();
        }
      }];
    },
    useMemo(factory, deps) {
      const instance = current;
      const index = instance.hookIndex++;
      if (!(index in instance.hooks) || depsChanged(instance.deps[index], deps)) {
        instance.deps[index] = deps;
        instance.hooks[index] = factory();
      }
      return instance.hooks[index];
    },
    useCallback(callback, deps) {
      return React.useMemo(() => callback, deps);
    },
    useRef(initial) {
      const instance = current;
      const index = instance.hookIndex++;
      if (!(index in instance.hooks)) instance.hooks[index] = { current: initial };
      return instance.hooks[index];
    },
    useEffect(effect, deps) {
      React.useLayoutEffect(effect, deps);
    },
    useLayoutEffect(effect, deps) {
      const instance = current;
      const index = instance.hookIndex++;
      if (!(index in instance.deps) || depsChanged(instance.deps[index], deps)) {
        instance.deps[index] = deps;
        instance.pendingEffects.push({ index, effect });
      }
    },
  };
  React.Component.prototype.isReactComponent = true;

  function createRenderer(element) {
    const instances = new Map();
    let scheduled = false;

    function renderNode(node, path) {
      if (node === null || node === undefined || typeof node === 'boolean') return null;
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) {
        return node.map((child, index) => renderNode(child, `${path}[${index}]`)).filter((child) => child !== null);
      }
      if (typeof node !== 'object') return null;
      const { type, props = {} } = node;
      const children = props.children;

      if (type === React.Fragment) return renderNode(children, `${path}.fragment`);

      if (typeof type === 'string') {
        return { tag: type, props, children: renderNode(children, `${path}.${type}`) };
      }

      if (typeof type === 'function') {
        let record = instances.get(path);
        const isClass = type.prototype !== undefined && type.prototype.isReactComponent === true;
        if (isClass) {
          if (record === undefined) {
            record = { instance: new type(props) };
            instances.set(path, record);
          }
          record.instance.props = props;
          return renderNode(record.instance.render(), `${path}.class`);
        }
        if (record === undefined) {
          record = { hooks: [], deps: [], cleanups: {}, pendingEffects: [] };
          instances.set(path, record);
        }
        record.hookIndex = 0;
        record.pendingEffects = [];
        const previous = current;
        current = record;
        let output;
        try {
          output = type(props);
        } finally {
          current = previous;
        }
        const rendered = renderNode(output, `${path}.${type.name || 'component'}`);
        for (const pending of record.pendingEffects) {
          if (typeof record.cleanups[pending.index] === 'function') {
            record.cleanups[pending.index]();
          }
          const cleanup = pending.effect();
          record.cleanups[pending.index] = typeof cleanup === 'function' ? cleanup : undefined;
        }
        return rendered;
      }
      return null;
    }

    function render() {
      return renderNode(element, 'root');
    }

    requestRender = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        render();
      });
    };

    return { render };
  }

  return { React, createRenderer };
}

function collectText(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  return collectText(node.children);
}

function findNode(node, predicate) {
  if (node === null || node === undefined || typeof node === 'string') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate);
      if (found !== null) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  return findNode(node.children, predicate);
}

const DEFAULT_SETTINGS_VALUE = {
  enabled: true,
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  maxInputChars: 12000,
  maxOutputTokens: 2000,
  timeoutMs: 25000,
  maxCallsPerSession: 300,
  maxCallsTotal: 600,
  minChars: 160,
  maxProgressChars: 240,
  rateLimit: 60,
  rateWindowMs: 600000,
  rateRetryMs: 60000,
  maxConcurrentRequests: 3,
  maxConcurrentCalls: 2,
  summaryFontFamily: '',
  summaryFontSize: 13,
  summaryFontWeight: '400',
  summaryFontStyle: 'normal',
  summaryLineHeight: 21,
  summaryColor: '',
  cacheFile: '',
};

function createFakeConfigForm(initialValue = DEFAULT_SETTINGS_VALUE, options = {}) {
  let snapshot = {
    status: options.status ?? 'ready',
    value: initialValue,
    writable: options.writable ?? true,
    revision: options.revision ?? 1,
  };
  const listeners = new Set();
  const mutateCalls = [];
  return {
    mutateCalls,
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async mutate(ops, expectedRevision) {
      mutateCalls.push({ ops, expectedRevision });
      if (options.reject === true) return false;
      if (typeof expectedRevision === 'number' && expectedRevision !== snapshot.revision) return false;
      const next = { ...snapshot.value };
      for (const op of ops) {
        if (op.op === 'set') next[op.path[0]] = op.value;
      }
      snapshot = { ...snapshot, value: next, revision: snapshot.revision + 1 };
      for (const listener of [...listeners]) listener();
      return true;
    },
    setSnapshot(next) {
      snapshot = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

function loadClient({ fetchImpl, language = 'en-US', configForm = createFakeConfigForm() } = {}) {
  let registration = null;
  const styleTags = [];
  const rootStyleValues = new Map();
  const windowObject = {
    __ModuleLoader__: {
      load(value) {
        registration = value;
      },
    },
    localStorage: { getItem: () => null },
  };
  const documentObject = {
    baseURI: 'http://127.0.0.1:3080/',
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: (tag) => styleTags.push(tag) },
    documentElement: {
      style: {
        setProperty: (name, value) => rootStyleValues.set(name, String(value)),
        removeProperty: (name) => rootStyleValues.delete(name),
        getPropertyValue: (name) => rootStyleValues.get(name) ?? '',
      },
    },
  };
  const fetchCalls = [];
  const fetch = fetchImpl ?? (async (url, options) => {
    fetchCalls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return { bullets: ['I checked the failing fixture and will update the cache key next.'] };
      },
    };
  });
  const { React, createRenderer } = createMiniReact();
  const sandbox = {
    window: windowObject,
    document: documentObject,
    navigator: { language },
    console,
    URL,
    AbortController,
    DOMException,
    fetch,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(SOURCE, sandbox, { filename: 'client.js' });

  assert.ok(registration, 'client module should register through __ModuleLoader__.load');
  assert.equal(registration.id, 'dsh-think-summary-en');

  const factory = registration.factory;
  const plugin = factory((name) => {
    if (name === 'react') return React;
    throw new Error(`Unexpected client require: ${name}`);
  });
  assert.equal(plugin.inject[0], 'slots');

  const registrations = new Map();
  let registered = null;
  plugin.apply({
    slots: {
      inject(name, callback) {
        return callback();
      },
      register(options, render) {
        const record = { options, render };
        if (options.name === 'conversation.chat.node') registered = record;
        else registrations.set(`${options.name}:${options.id ?? options.key ?? ''}`, record);
        return () => {};
      },
    },
    configForms: {
      get(id) {
        assert.equal(id, 'think-summary-en');
        return configForm;
      },
    },
  });
  assert.ok(registered, 'client should register the assistant-step renderer');
  assert.equal(registered.options.name, 'conversation.chat.node');
  assert.equal(registered.options.key, 'assistant-step');
  assert.equal(registered.options.priority, -1);
  assert.equal(registered.options.locale, 'chat');
  assert.equal(plugin.inject.includes('configForms'), true);

  function mount(slotProps) {
    const renderer = createRenderer(registered.render(slotProps));
    return renderer;
  }

  function mountSettings() {
    const record = registrations.get('settings.section:think-summary-en');
    assert.ok(record, 'client should register the Think Summary settings section');
    const injected = typeof record.options.inject === 'function' ? record.options.inject() : {};
    return createRenderer({ type: record.render, props: { ...injected, close: () => {} } });
  }

  return {
    registration,
    registered,
    registrations,
    settings: registrations.get('settings.section:think-summary-en'),
    settingsIcon: registrations.get('settings.section.icon:think-summary-en'),
    configForm,
    styleTags,
    rootStyleValues,
    fetchCalls,
    mount,
    mountSettings,
  };
}

const LONG_REASONING = [
  'I inspected the failing English fixture and found that the cached summary uses the old key format, so I am checking the parser next.',
  '',
  'I will update the fixture, verify the progress sentence, and rerun the tests.',
].join('\n');

function stepProps({ status = 'done', blocks, groupPart = 'reasoning', t } = {}) {
  return {
    node: {
      data: {
        step: 1,
        status,
        time: Date.now(),
        blocks: blocks ?? [{ kind: 'reasoning', text: LONG_REASONING }],
      },
    },
    groupPart,
    t,
  };
}

test('client source is English-only and registers its styles and slots', () => {
  assert.equal(/[\u3400-\u9fff]/u.test(SOURCE), false, 'client.js should not contain CJK characters');
  assert.match(SOURCE, /@deepseek-ai\/dsh-client-ui-primitives\/client/);
  const client = loadClient();
  assert.equal(client.styleTags.length, 1);
  assert.equal(client.styleTags[0].dataset.plugin, 'dsh-think-summary-en');
  assert.equal(client.styleTags[0].dataset.pluginCss, 'dsh-think-summary-en/style');
});

test('collapsed row shows English Thinking/In progress labels and expands to raw reasoning', async () => {
  const client = loadClient();
  const renderer = client.mount(stepProps({ status: 'running' }));
  let tree = renderer.render();
  assert.match(collectText(tree), /Thinking/);
  assert.match(collectText(tree), /In progress/);
  const button = findNode(tree, (node) => node.tag === 'button' && node.props.className === 'ts-head');
  assert.ok(button, 'summary header button should render');
  assert.equal(button.props['aria-expanded'], false);
  assert.equal(client.fetchCalls.length, 0, 'no summary request while the step is running');

  // Toggle expanded: original raw reasoning appears.
  button.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.match(collectText(tree), /I inspected the failing English fixture/);
});

test('settled English reasoning fetches a summary and shows the Progress state', async () => {
  const client = loadClient();
  const renderer = client.mount(stepProps({ status: 'done' }));
  let tree = renderer.render();
  assert.match(collectText(tree), /Thinking/);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.equal(client.fetchCalls.length, 1);
  assert.match(client.fetchCalls[0].url, /\/dsh-think-summary\/summarize$/);
  assert.equal(client.fetchCalls[0].options.method, 'POST');
  const sent = JSON.parse(client.fetchCalls[0].options.body);
  assert.equal(sent.text, LONG_REASONING);
  assert.match(collectText(tree), /Progress/);
  assert.match(collectText(tree), /I checked the failing fixture and will update the cache key next\./);
});

test('host budget skip renders English Summary paused state with a tooltip', async () => {
  const client = loadClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { bullets: null, skipped: 'budget' };
      },
    }),
  });
  const renderer = client.mount(stepProps({ status: 'done' }));
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const tree = renderer.render();
  const text = collectText(tree);
  assert.match(text, /Summary paused/);
  const button = findNode(tree, (node) => node.tag === 'button' && node.props.className === 'ts-head');
  assert.equal(button.props.title, 'This session has reached its summary call limit.');
});

test('interrupted steps show the English Stopped marker', () => {
  const client = loadClient();
  const renderer = client.mount(stepProps({
    status: 'interrupted',
    blocks: [{ kind: 'text', text: 'The step was interrupted before it finished.' }],
    groupPart: 'response',
  }));
  const text = collectText(renderer.render());
  assert.match(text, /The step was interrupted before it finished\./);
  assert.match(text, /Stopped/);
});

test('registers a Think Summary settings section with English fields and defaults', async () => {
  const client = loadClient();
  assert.ok(client.settings, 'settings.section registration should exist');
  assert.equal(client.settings.options.id, 'think-summary-en');
  assert.equal(client.settings.options.order, 35);
  assert.equal(client.settings.options.label(), 'Think Summary');
  assert.ok(client.settingsIcon, 'settings.section.icon registration should exist');
  assert.equal(client.settingsIcon.options.id, 'think-summary-en');
  assert.equal(client.settings.options.inject().configForm, client.configForm);

  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const tree = renderer.render();
  const text = collectText(tree);
  for (const expected of ['Think Summary', 'Summary generation', 'Provider', 'Model', 'Input and output', 'Costs and reliability', 'Rate limiting', 'Concurrency', 'Maximum summary characters', 'Requests per rate window', 'Rate window (ms)', 'Paused retry interval (ms)', 'Simultaneous browser requests', 'Simultaneous model calls', 'Save changes', 'Discard']) {
    assert.match(text, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  const provider = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-provider');
  const model = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-model');
  const maxInput = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxInputChars');
  const maxProgress = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxProgressChars');
  const rateLimit = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-rateLimit');
  const rateWindow = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-rateWindowMs');
  const rateRetry = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-rateRetryMs');
  const maxConcurrentRequests = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxConcurrentRequests');
  const maxConcurrentCalls = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxConcurrentCalls');
  assert.equal(provider.props.value, 'deepseek-official');
  assert.equal(model.props.value, 'deepseek-flash');
  assert.equal(maxInput.props.value, '12000');
  assert.equal(maxProgress.props.value, '240');
  assert.equal(rateLimit.props.value, '60');
  assert.equal(rateWindow.props.value, '600000');
  assert.equal(rateRetry.props.value, '60000');
  assert.equal(maxConcurrentRequests.props.value, '3');
  assert.equal(maxConcurrentCalls.props.value, '2');
  const saveButton = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes');
  assert.equal(saveButton.props.disabled, true, 'save is disabled until a field changes');
});

test('edits settings, saves only changed fields with the current revision, and confirms success', async () => {
  const client = loadClient();
  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  let maxInput = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxInputChars');
  maxInput.props.onChange({ target: { value: '9000' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  maxInput = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxInputChars');
  assert.equal(maxInput.props.value, '9000');
  const saveButton = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes');
  assert.equal(saveButton.props.disabled, false);
  saveButton.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.equal(client.configForm.mutateCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(client.configForm.mutateCalls[0])), {
    ops: [{ op: 'set', path: ['maxInputChars'], value: 9000 }],
    expectedRevision: 1,
  });
  assert.equal(client.configForm.getSnapshot().revision, 2);
  assert.match(collectText(tree), /Settings saved\./);
  assert.equal(findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxInputChars').props.value, '9000');
});

test('summary appearance fields render with defaults, validate ranges, and allow an inherited font family', async () => {
  const client = loadClient();
  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  assert.match(collectText(tree), /Summary appearance/);
  assert.equal(findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontFamily').props.value, '');
  assert.equal(findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontSize').props.value, '13');
  assert.equal(findNode(tree, (node) => node.tag === 'select' && node.props.id === 'ts-setting-summaryFontWeight').props.value, '400');
  assert.equal(findNode(tree, (node) => node.tag === 'select' && node.props.id === 'ts-setting-summaryFontStyle').props.value, 'normal');
  assert.equal(findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryLineHeight').props.value, '21');

  const family = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontFamily');
  family.props.onChange({ target: { value: 'Georgia, serif' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  const size = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontSize');
  size.props.onChange({ target: { value: '5' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.match(collectText(tree), /Enter a whole number from 9 to 48\./);
  assert.equal(findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, true);
  assert.equal(client.configForm.mutateCalls.length, 0);

  // Clearing the family is valid and means inherit the UI font.
  const clearedFamily = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontFamily');
  clearedFamily.props.onChange({ target: { value: '' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  const validSize = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontSize');
  validSize.props.onChange({ target: { value: '18' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.equal(client.configForm.mutateCalls.length, 0);
  assert.doesNotMatch(collectText(tree), /Enter a whole number from 9 to 48\./);

  const longFamily = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontFamily');
  longFamily.props.onChange({ target: { value: 'x'.repeat(201) } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.match(collectText(tree), /Enter at most 200 characters\./);
  assert.equal(findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, true);
});

test('summary appearance preview reflects unsaved draft typography and Discard restores it', async () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const client = loadClient();
  const renderer = client.mountSettings();
  renderer.render();
  await tick();
  let tree = renderer.render();
  const appearanceSection = findNode(tree, (node) => node.tag === 'section' && collectText(node).includes('Summary appearance'));
  assert.ok(appearanceSection, 'Summary appearance section should exist');
  let preview = findNode(appearanceSection, (node) => node.props.className === 'ts-appearance-preview-text');
  assert.ok(preview, 'appearance section should contain a preview text block');
  assert.match(collectText(preview), /I checked the settings form/);
  assert.deepEqual(JSON.parse(JSON.stringify(preview.props.style)), {
    fontSize: '13px',
    fontWeight: '400',
    fontStyle: 'normal',
    lineHeight: '21px',
  });
  assert.equal(findNode(appearanceSection, (node) => node.props.className === 'ts-appearance-preview-card') !== null, true);

  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontFamily')
    .props.onChange({ target: { value: 'Georgia, serif' } });
  await tick();
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontSize')
    .props.onChange({ target: { value: '18' } });
  await tick();
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'select' && node.props.id === 'ts-setting-summaryFontWeight')
    .props.onChange({ target: { value: '700' } });
  await tick();
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'select' && node.props.id === 'ts-setting-summaryFontStyle')
    .props.onChange({ target: { value: 'italic' } });
  await tick();
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryLineHeight')
    .props.onChange({ target: { value: '26' } });
  await tick();
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryColor')
    .props.onChange({ target: { value: '#ffcc00' } });
  await tick();
  tree = renderer.render();
  preview = findNode(tree, (node) => node.props.className === 'ts-appearance-preview-text');
  assert.deepEqual(JSON.parse(JSON.stringify(preview.props.style)), {
    fontFamily: 'Georgia, serif',
    fontSize: '18px',
    fontWeight: '700',
    fontStyle: 'italic',
    lineHeight: '26px',
    color: '#ffcc00',
  });
  assert.equal(client.configForm.mutateCalls.length, 0, 'preview updates before anything is saved');

  // Invalid draft values fall back to defaults in the preview rather than breaking its styling.
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontSize')
    .props.onChange({ target: { value: '5' } });
  await tick();
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryColor')
    .props.onChange({ target: { value: '#12' } });
  await tick();
  tree = renderer.render();
  preview = findNode(tree, (node) => node.props.className === 'ts-appearance-preview-text');
  assert.equal(preview.props.style.fontSize, '13px');
  assert.equal(preview.props.style.color, undefined, 'invalid color falls back to inheriting the theme color');
  assert.equal(findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, true);

  // A valid draft saves, then a new unsaved draft can be discarded back to the saved preview.
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontSize')
    .props.onChange({ target: { value: '18' } });
  await tick();
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryColor')
    .props.onChange({ target: { value: '#ffcc00' } });
  await tick();
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.onClick();
  await tick();
  await tick();
  tree = renderer.render();
  assert.equal(client.configForm.mutateCalls.length, 1);
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontFamily')
    .props.onChange({ target: { value: 'Courier New, monospace' } });
  await tick();
  tree = renderer.render();
  preview = findNode(tree, (node) => node.props.className === 'ts-appearance-preview-text');
  assert.equal(preview.props.style.fontFamily, 'Courier New, monospace');
  findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Discard').props.onClick();
  await tick();
  tree = renderer.render();
  preview = findNode(tree, (node) => node.props.className === 'ts-appearance-preview-text');
  assert.equal(preview.props.style.fontFamily, 'Georgia, serif');
  assert.equal(preview.props.style.fontSize, '18px');
  assert.equal(preview.props.style.color, '#ffcc00');
});

test('summary color control supports the picker, hex text, validation, and theme reset', async () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const client = loadClient();
  const renderer = client.mountSettings();
  renderer.render();
  await tick();
  let tree = renderer.render();
  let text = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryColor');
  let picker = findNode(tree, (node) => node.tag === 'input' && node.props.type === 'color');
  let reset = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Use theme color');
  assert.equal(text.props.value, '');
  assert.equal(picker.props.value, '#d6d6d6');
  assert.equal(reset.props.disabled, true);

  picker.props.onChange({ target: { value: '#ffcc00' } });
  await tick();
  tree = renderer.render();
  text = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryColor');
  picker = findNode(tree, (node) => node.tag === 'input' && node.props.type === 'color');
  reset = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Use theme color');
  assert.equal(text.props.value, '#ffcc00');
  assert.equal(picker.props.value, '#ffcc00');
  assert.equal(reset.props.disabled, false);
  assert.equal(findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, false);

  text.props.onChange({ target: { value: '#12' } });
  await tick();
  tree = renderer.render();
  picker = findNode(tree, (node) => node.tag === 'input' && node.props.type === 'color');
  assert.equal(picker.props.value, '#d6d6d6', 'invalid hex falls back to the theme swatch');
  assert.match(collectText(tree), /Enter a 6-digit hex color such as #d6d6d6, or leave empty to inherit the theme color\./);
  assert.equal(findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, true);

  findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Use theme color').props.onClick();
  await tick();
  tree = renderer.render();
  text = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryColor');
  picker = findNode(tree, (node) => node.tag === 'input' && node.props.type === 'color');
  reset = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Use theme color');
  assert.equal(text.props.value, '');
  assert.equal(picker.props.value, '#d6d6d6');
  assert.equal(reset.props.disabled, true);
  assert.equal(findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, true);
});

test('summary appearance settings save together and update only summary CSS variables live', async () => {
  const configForm = createFakeConfigForm(DEFAULT_SETTINGS_VALUE);
  const client = loadClient({ configForm });
  assert.equal(client.rootStyleValues.get('--ts-summary-font-size'), '13px');
  assert.equal(client.rootStyleValues.get('--ts-summary-font-weight'), '400');
  assert.equal(client.rootStyleValues.get('--ts-summary-font-style'), 'normal');
  assert.equal(client.rootStyleValues.get('--ts-summary-line-height'), '21px');
  assert.equal(client.rootStyleValues.has('--ts-summary-font-family'), false);
  assert.equal(client.rootStyleValues.has('--ts-summary-color'), false);

  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontFamily')
    .props.onChange({ target: { value: 'Georgia, serif' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryFontSize')
    .props.onChange({ target: { value: '18' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'select' && node.props.id === 'ts-setting-summaryFontWeight')
    .props.onChange({ target: { value: '700' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'select' && node.props.id === 'ts-setting-summaryFontStyle')
    .props.onChange({ target: { value: 'italic' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryLineHeight')
    .props.onChange({ target: { value: '26' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-summaryColor')
    .props.onChange({ target: { value: '#ffcc00' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.equal(configForm.mutateCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(configForm.mutateCalls[0])), {
    ops: [
      { op: 'set', path: ['summaryFontFamily'], value: 'Georgia, serif' },
      { op: 'set', path: ['summaryFontSize'], value: 18 },
      { op: 'set', path: ['summaryFontWeight'], value: '700' },
      { op: 'set', path: ['summaryFontStyle'], value: 'italic' },
      { op: 'set', path: ['summaryLineHeight'], value: 26 },
      { op: 'set', path: ['summaryColor'], value: '#ffcc00' },
    ],
    expectedRevision: 1,
  });
  assert.equal(client.rootStyleValues.get('--ts-summary-font-family'), 'Georgia, serif');
  assert.equal(client.rootStyleValues.get('--ts-summary-font-size'), '18px');
  assert.equal(client.rootStyleValues.get('--ts-summary-font-weight'), '700');
  assert.equal(client.rootStyleValues.get('--ts-summary-font-style'), 'italic');
  assert.equal(client.rootStyleValues.get('--ts-summary-line-height'), '26px');
  assert.equal(client.rootStyleValues.get('--ts-summary-color'), '#ffcc00');
  assert.match(collectText(tree), /Settings saved\./);

  // External live updates reuse the same CSS variables and clear the family when empty.
  configForm.setSnapshot({
    ...configForm.getSnapshot(),
    value: {
      ...configForm.getSnapshot().value,
      summaryFontFamily: '',
      summaryFontSize: 16,
      summaryFontWeight: '500',
      summaryFontStyle: 'normal',
      summaryLineHeight: 24,
      summaryColor: '',
    },
    revision: configForm.getSnapshot().revision + 1,
  });
  assert.equal(client.rootStyleValues.has('--ts-summary-font-family'), false);
  assert.equal(client.rootStyleValues.get('--ts-summary-font-size'), '16px');
  assert.equal(client.rootStyleValues.get('--ts-summary-font-weight'), '500');
  assert.equal(client.rootStyleValues.get('--ts-summary-font-style'), 'normal');
  assert.equal(client.rootStyleValues.get('--ts-summary-line-height'), '24px');
  assert.equal(client.rootStyleValues.has('--ts-summary-color'), false);
});

test('summary typography class is scoped to summary text, not the heading or expanded raw reasoning', async () => {
  const client = loadClient();
  const renderer = client.mount(stepProps({ status: 'done' }));
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  const summary = findNode(tree, (node) => node.props.className === 'ts-lines ts-summary');
  assert.ok(summary, 'settled summary text should carry the summary typography class');
  assert.ok(findNode(summary, (node) => node.props.className === 'ts-line'), 'summary lines should be inside the styled container');
  assert.equal(findNode(tree, (node) => node.props.className === 'ts-head ts-summary'), null);

  const head = findNode(tree, (node) => node.tag === 'button' && node.props.className === 'ts-head');
  head.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.ok(findNode(tree, (node) => node.props.className === 'ts-raw'), 'expanded raw reasoning should render');
  assert.equal(findNode(tree, (node) => typeof node.props.className === 'string' && node.props.className.includes('ts-summary')), null,
    'expanded raw reasoning must not carry the summary typography class');

  const fallbackClient = loadClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() { return { bullets: null, skipped: 'budget' }; },
    }),
  });
  const fallbackRenderer = fallbackClient.mount(stepProps({ status: 'done' }));
  fallbackRenderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const fallbackTree = fallbackRenderer.render();
  assert.ok(findNode(fallbackTree, (node) => node.props.className === 'ts-preview ts-summary'),
    'the collapsed raw preview should use the summary typography class');
});

test('saved summary appearance is applied inline to rendered summaries and updates live', async () => {
  const configForm = createFakeConfigForm({
    ...DEFAULT_SETTINGS_VALUE,
    summaryFontFamily: 'Georgia, serif',
    summaryFontSize: 18,
    summaryFontWeight: '700',
    summaryFontStyle: 'italic',
    summaryLineHeight: 26,
    summaryColor: '#cc0f0f',
  });
  const client = loadClient({ configForm });
  const renderer = client.mount(stepProps({ status: 'done' }));
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  let summary = findNode(tree, (node) => node.props.className === 'ts-lines ts-summary');
  assert.ok(summary, 'settled summary should render');
  assert.deepEqual(JSON.parse(JSON.stringify(summary.props.style)), {
    fontSize: '18px',
    fontWeight: '700',
    fontStyle: 'italic',
    lineHeight: '26px',
    fontFamily: 'Georgia, serif',
    color: '#cc0f0f',
  });

  configForm.setSnapshot({
    ...configForm.getSnapshot(),
    value: {
      ...configForm.getSnapshot().value,
      summaryFontSize: 20,
      summaryColor: '#11aa22',
      summaryFontStyle: 'normal',
    },
    revision: configForm.getSnapshot().revision + 1,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  summary = findNode(tree, (node) => node.props.className === 'ts-lines ts-summary');
  assert.equal(summary.props.style.color, '#11aa22');
  assert.equal(summary.props.style.fontSize, '20px');
  assert.equal(summary.props.style.fontStyle, 'normal');
});

test('maxConcurrentRequests gates browser summary requests and follows live settings', async () => {
  const gates = [];
  const started = [];
  const fetchImpl = async (_url, options) => {
    started.push(options.body);
    return new Promise((resolve) => {
      gates.push(() => resolve({
        ok: true,
        status: 200,
        async json() { return { bullets: ['I checked the queued request and will continue.'] }; },
      }));
    });
  };
  const configForm = createFakeConfigForm({ ...DEFAULT_SETTINGS_VALUE, maxConcurrentRequests: 2 });
  const client = loadClient({ configForm, fetchImpl });
  const texts = [0, 1, 2].map((index) => `${LONG_REASONING} Step ${index}.`);
  const renderers = texts.map((text) => {
    const renderer = client.mount(stepProps({ status: 'done', blocks: [{ kind: 'reasoning', text }] }));
    renderer.render();
    return renderer;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(started.length, 2, 'only two browser requests should start under the saved limit');

  configForm.setSnapshot({
    ...configForm.getSnapshot(),
    value: { ...configForm.getSnapshot().value, maxConcurrentRequests: 3 },
    revision: configForm.getSnapshot().revision + 1,
  });
  assert.equal(started.length, 3, 'raising the live limit should drain the queued request');
  while (gates.length > 0) {
    gates.shift()();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const renderer of renderers) renderer.render();
  assert.equal(started.length, 3);
});

test('invalid settings show a field error and disable save; Discard restores the accepted value', async () => {
  const client = loadClient();
  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  let maxInput = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxInputChars');
  maxInput.props.onChange({ target: { value: '50' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.match(collectText(tree), /Enter a whole number from 100 to 200000\./);
  let saveButton = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes');
  assert.equal(saveButton.props.disabled, true);
  assert.equal(client.configForm.mutateCalls.length, 0);
  const discardButton = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Discard');
  discardButton.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  maxInput = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxInputChars');
  assert.equal(maxInput.props.value, '12000');
  saveButton = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes');
  assert.equal(saveButton.props.disabled, true);
});

test('minChars below the enforced 160-character floor is rejected in the form and schema', async () => {
  const client = loadClient();
  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  const minChars = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-minChars');
  minChars.props.onChange({ target: { value: '100' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.match(collectText(tree), /Enter a whole number from 160 to 100000\./);
  assert.equal(findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, true);
  assert.equal(client.configForm.mutateCalls.length, 0);
});

test('maxProgressChars is editable, saved as a number, and validated', async () => {
  const client = loadClient();
  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  let field = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxProgressChars');
  field.props.onChange({ target: { value: '10' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.match(collectText(tree), /Enter a whole number from 40 to 4000\./);
  assert.equal(findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, true);
  assert.equal(client.configForm.mutateCalls.length, 0);

  field = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxProgressChars');
  field.props.onChange({ target: { value: '600' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  const saveButton = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes');
  assert.equal(saveButton.props.disabled, false);
  saveButton.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.equal(client.configForm.mutateCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(client.configForm.mutateCalls[0])), {
    ops: [{ op: 'set', path: ['maxProgressChars'], value: 600 }],
    expectedRevision: 1,
  });
  assert.match(collectText(tree), /Settings saved\./);
});

test('rate-limit settings validate, save as numbers, and drive the client sliding window live', async () => {
  const configForm = createFakeConfigForm({ ...DEFAULT_SETTINGS_VALUE, rateLimit: 1 });
  const client = loadClient({ configForm });
  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  let field = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-rateWindowMs');
  field.props.onChange({ target: { value: '500' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.match(collectText(tree), /Enter a whole number from 1000 to 3600000\./);
  assert.equal(findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, true);

  field = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-rateWindowMs');
  field.props.onChange({ target: { value: '300000' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(JSON.parse(JSON.stringify(configForm.mutateCalls[0])), {
    ops: [{ op: 'set', path: ['rateWindowMs'], value: 300000 }],
    expectedRevision: 1,
  });

  // Two distinct settled steps with a one-request window: the second is rate-limited.
  const pump = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const first = client.mount(stepProps({ status: 'done' }));
  first.render();
  await pump();
  assert.match(collectText(first.render()), /Progress/);
  const secondProps = stepProps({ status: 'done' });
  secondProps.node.data.blocks = [{ kind: 'reasoning', text: `${LONG_REASONING} Another distinct settled step for the rate check.` }];
  const second = client.mount(secondProps);
  second.render();
  await pump();
  const paused = second.render();
  assert.match(collectText(paused), /Summary paused/);
  const pausedHead = findNode(paused, (node) => node.tag === 'button' && node.props.className === 'ts-head');
  assert.equal(pausedHead.props.title, 'Requests are too frequent; this resumes automatically when the rate window slides.');

  // Raising the live rate limit through the settings snapshot admits the next distinct step.
  configForm.setSnapshot({
    ...configForm.getSnapshot(),
    value: { ...configForm.getSnapshot().value, rateLimit: 2, rateWindowMs: 300000 },
    revision: configForm.getSnapshot().revision + 1,
  });
  await pump();
  const thirdProps = stepProps({ status: 'done' });
  thirdProps.node.data.blocks = [{ kind: 'reasoning', text: `${LONG_REASONING} A third distinct settled step above the raised limit.` }];
  const third = client.mount(thirdProps);
  third.render();
  await pump();
  assert.match(collectText(third.render()), /Progress/);
});

test('concurrent external settings update is reported as a conflict and does not revert it', async () => {
  const configForm = createFakeConfigForm(DEFAULT_SETTINGS_VALUE);
  const client = loadClient({ configForm });
  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  const model = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-model');
  model.props.onChange({ target: { value: 'deepseek-v4-pro' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();

  // Another editor saves a different field while this draft is dirty.
  configForm.setSnapshot({
    status: 'ready',
    value: { ...DEFAULT_SETTINGS_VALUE, maxInputChars: 9000 },
    writable: true,
    revision: 2,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.equal(findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-model').props.value, 'deepseek-v4-pro');
  assert.equal(findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-maxInputChars').props.value, '12000');

  const saveButton = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes');
  assert.equal(saveButton.props.disabled, false);
  saveButton.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.equal(configForm.mutateCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(configForm.mutateCalls[0])), {
    ops: [{ op: 'set', path: ['model'], value: 'deepseek-v4-pro' }],
    expectedRevision: 1,
  });
  assert.equal(configForm.getSnapshot().value.maxInputChars, 9000, 'external update must remain intact');
  assert.equal(configForm.getSnapshot().value.model, 'deepseek-flash', 'conflicting write must not be applied');
  assert.match(collectText(tree), /Another change may have been saved first; Discard to load the latest values\./);
  assert.equal(findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-model').props.value, 'deepseek-v4-pro');
});

test('rejected saves keep the user draft and show an English error', async () => {
  const configForm = createFakeConfigForm(DEFAULT_SETTINGS_VALUE, { reject: true });
  const client = loadClient({ configForm });
  const renderer = client.mountSettings();
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let tree = renderer.render();
  const model = findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-model');
  model.props.onChange({ target: { value: 'deepseek-v4-pro' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  const saveButton = findNode(tree, (node) => node.tag === 'button' && collectText(node) === 'Save changes');
  saveButton.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = renderer.render();
  assert.equal(configForm.mutateCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(configForm.mutateCalls[0])), {
    ops: [{ op: 'set', path: ['model'], value: 'deepseek-v4-pro' }],
    expectedRevision: 1,
  });
  assert.match(collectText(tree), /Could not save settings\. Another change may have been saved first; Discard to load the latest values\./);
  assert.equal(findNode(tree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-model').props.value, 'deepseek-v4-pro');
});

test('read-only and unavailable settings states explain themselves', async () => {
  const readOnlyClient = loadClient({ configForm: createFakeConfigForm(DEFAULT_SETTINGS_VALUE, { writable: false }) });
  const readOnlyRenderer = readOnlyClient.mountSettings();
  readOnlyRenderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const readOnlyTree = readOnlyRenderer.render();
  assert.match(collectText(readOnlyTree), /This profile configuration is read-only\./);
  assert.equal(findNode(readOnlyTree, (node) => node.tag === 'input' && node.props.id === 'ts-setting-provider').props.disabled, true);
  assert.equal(findNode(readOnlyTree, (node) => node.tag === 'button' && collectText(node) === 'Save changes').props.disabled, true);

  const unavailableClient = loadClient({
    configForm: createFakeConfigForm(undefined, { status: 'unavailable', writable: false }),
  });
  const unavailableRenderer = unavailableClient.mountSettings();
  unavailableRenderer.render();
  const unavailableTree = unavailableRenderer.render();
  assert.match(collectText(unavailableTree), /Think Summary settings are unavailable\./);

  const missingFormClient = loadClient({ configForm: null });
  const missingFormRenderer = missingFormClient.mountSettings();
  const missingFormTree = missingFormRenderer.render();
  assert.match(collectText(missingFormTree), /Think Summary settings are unavailable\./);
  assert.doesNotMatch(collectText(missingFormTree), /Loading Think Summary settings/);
});

test('too-short host skip names the configured minimum in its tooltip', async () => {
  const client = loadClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { bullets: null, skipped: 'too-short' };
      },
    }),
  });
  const renderer = client.mount(stepProps({ status: 'done' }));
  renderer.render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const tree = renderer.render();
  assert.match(collectText(tree), /Summary paused/);
  const button = findNode(tree, (node) => node.tag === 'button' && node.props.className === 'ts-head');
  assert.equal(button.props.title, 'This step is shorter than the configured minimum input length.');
});
