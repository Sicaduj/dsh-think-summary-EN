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

function loadClient({ fetchImpl, language = 'en-US' } = {}) {
  let registration = null;
  const styleTags = [];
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

  let registered = null;
  plugin.apply({
    slots: {
      inject(name, callback) {
        assert.equal(name, 'conversation.chat.node');
        return callback();
      },
      register(options, render) {
        registered = { options, render };
        return () => {};
      },
    },
  });
  assert.ok(registered, 'client should register the assistant-step renderer');
  assert.equal(registered.options.name, 'conversation.chat.node');
  assert.equal(registered.options.key, 'assistant-step');
  assert.equal(registered.options.priority, -1);

  function mount(slotProps) {
    const renderer = createRenderer(registered.render(slotProps));
    return renderer;
  }

  return { registration, registered, styleTags, fetchCalls, mount };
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
