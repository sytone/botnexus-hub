'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const staticDir = path.resolve(__dirname, '../hub/static');
const source = (name) => fs.readFileSync(path.join(staticDir, name), 'utf8');

function helpers() {
  const sandbox = {
    document: { getElementById() { return null; } },
    URL,
    URLSearchParams,
    crypto: { randomUUID: () => 'unique-test-command-key' },
    console,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source('app.js'), sandbox, { filename: 'app.js' });
  assert.ok(sandbox.__hub?.helpers, 'Tests must exercise helpers used by the real UI.');
  return sandbox.__hub.helpers;
}

const verifiedSession = { authenticated: true, authMode: 'external-preauth', connectorUrl: 'https://hub-connect.example.test' };
const syntheticWorld = {
  id: 'test-a', name: 'Private world', baseUrl: 'https://world.example.test', connected: true,
  snapshot: { agents: [{ id: 'helper', name: 'Helper' }], conversations: [], questions: [] },
};

function reply(data, { status = 200, contentType = 'application/json', redirected = false, type = 'basic' } = {}) {
  return {
    status, ok: status >= 200 && status < 300, redirected, type,
    headers: { get(name) { return name.toLowerCase() === 'content-type' ? contentType : null; } },
    async text() { return typeof data === 'string' ? data : JSON.stringify(data); },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

// A small DOM double runs the real app and its event handlers, without a server or credentials.
async function appHarness({ me = verifiedSession, worlds = [], respond, metrics } = {}) {
  const nodes = new Map();
  let focused = null;
  class Node {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.value = '';
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this._text = '';
    }
    set textContent(value) { this.replaceChildren(); this._text = String(value); }
    get textContent() { return this._text + this.children.map((node) => node.textContent).join(''); }
    append(...children) {
      for (const child of children) { child.remove(); child.parent = this; this.children.push(child); }
    }
    replaceChildren(...children) {
      for (const child of [...this.children]) child.remove();
      this.children = [];
      this._text = '';
      this.append(...children);
      if (this.tagName === 'SELECT') this.value = this.children[0]?.value || '';
    }
    contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
    remove() {
      if (this.parent) {
        if (this.contains(focused)) focused = null;
        this.parent.children.splice(this.parent.children.indexOf(this), 1);
      }
      this.parent = null;
    }
    insertBefore(child, before) {
      child.remove();
      child.parent = this;
      const index = this.children.indexOf(before);
      this.children.splice(index < 0 ? this.children.length : index, 0, child);
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    querySelector(selector) {
      for (const child of this.children) {
        if (selector === '.empty-state' && child.className.split(/\s+/).includes('empty-state')) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }
    addEventListener(type, callback) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(callback);
    }
    async fire(type, details = {}) {
      const event = { preventDefault() {}, ...details };
      await Promise.all((this.listeners.get(type) || []).map((callback) => callback(event)));
      await settle();
    }
    focus() { focused = this; }
    showModal() { this.open = true; }
    close() { this.open = false; for (const callback of this.listeners.get('close') || []) callback({}); }
    reset() {
      const ids = this.id === 'world-form' ? ['world-id', 'world-name', 'world-base-url'] : ['conversation-title', 'conversation-message'];
      for (const id of ids) nodes.get(id).value = '';
    }
  }
  const html = source('index.html');
  for (const match of html.matchAll(/<([a-z][\w-]*)\b([^>]*\bid="([^"]+)"[^>]*)>/gi)) {
    const node = new Node(match[1]);
    node.id = match[3];
    node.hidden = /\shidden(?:\s|$)/.test(match[2]);
    node.disabled = /\sdisabled(?:\s|$)/.test(match[2]);
    node.type = match[2].match(/\btype="([^"]+)"/)?.[1] || '';
    nodes.set(node.id, node);
  }
  const closers = [...html.matchAll(/<button\b([^>]*\bdata-close="([^"]+)"[^>]*)>/g)].map((match) => {
    const id = match[1].match(/\bid="([^"]+)"/)?.[1];
    const node = id ? nodes.get(id) : new Node('button');
    node.setAttribute('data-close', match[2]);
    return node;
  });
  const intervals = new Map();
  const timeouts = new Map();
  const fetches = [];
  const navigations = [];
  const clipboard = [];
  const events = new Map();
  let sequence = 0;
  function normalResponse(path) {
    if (path === '/api/me') return reply(me);
    if (path === '/health') return reply({ version: 'test' });
    if (path === '/api/worlds') return reply({ items: worlds });
    if (path.startsWith('/api/activity?')) return reply({ items: [] });
    throw new Error(`Unexpected test request: ${path}`);
  }
  let responder = respond;
  const document = {
    visibilityState: 'visible',
    get activeElement() { return focused; },
    getElementById(id) {
      if (nodes.has(id)) return nodes.get(id);
      for (const root of nodes.values()) {
        const found = descendants(root, (node) => node.id === id)[0];
        if (found) return found;
      }
      return null;
    },
    createElement(tag) { return new Node(tag); },
    createTextNode(value) { const node = new Node('#text'); node.textContent = value; return node; },
    querySelectorAll(selector) { assert.equal(selector, '[data-close]'); return closers; },
    addEventListener(type, callback) { events.set(type, callback); },
  };
  const sandbox = {
    document, URL, URLSearchParams, AbortController, console,
    crypto: { randomUUID: () => `synthetic-command-${++sequence}` },
    location: { origin: 'https://operator.example.test', protocol: 'https:', assign(url) { navigations.push(url); } },
    navigator: { clipboard: { async writeText(value) { clipboard.push(value); } } },
    setInterval(callback, ms) { const id = ++sequence; intervals.set(id, { callback, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(callback, ms) { const id = ++sequence; timeouts.set(id, { callback, ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    addEventListener(type, callback) { events.set(type, callback); },
    async fetch(path, options) {
      fetches.push({ path, options });
      return responder ? responder(path, options, normalResponse) : normalResponse(path);
    },
  };
  sandbox.window = sandbox;
  if (metrics) sandbox.__hub = { metrics: metrics(document) };
  vm.createContext(sandbox);
  vm.runInContext(source('app.js'), sandbox, { filename: 'app.js' });
  await settle();
  return {
    window: sandbox, id: (id) => nodes.get(id), fetches, navigations, clipboard, intervals, timeouts,
    normalResponse, setResponder(value) { responder = value; },
    async event(type, details = {}) { events.get(type)(details); await settle(); },
    get focused() { return focused; },
  };
}

function themeTokens(css, name) {
  const block = css.match(new RegExp('\\[data-theme="' + name + '"\\]\\s*\\{([^}]+)\\}'));
  assert.ok(block, `Missing ${name} theme token block`);
  return Object.fromEntries([...block[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]));
}

function luminance(hex) {
  assert.match(hex, /^#[\da-f]{6}$/i, `Contrast measurements need an opaque color: ${hex}`);
  const channels = hex.slice(1).match(/../g).map((part) => {
    const s = parseInt(part, 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(a, b) {
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

test('No-flash script precedes CSS; deferred theme code precedes the app; no third-party assets', () => {
  const html = source('index.html');
  assert.ok(html.indexOf('id="theme-init"') < html.indexOf('<link'));
  assert.match(html, /<script\b[^>]*src="\/static\/theme\.js"[^>]*defer/);
  assert.match(html, /<script\b[^>]*src="\/static\/app\.js"[^>]*defer/);
  assert.ok(html.indexOf('/static/theme.js') < html.indexOf('/static/app.js'));
  assert.doesNotMatch(html, /(?:src|href)="https?:\/\//i);
  assert.doesNotMatch(html, /\bon(?:click|load|submit|error)=/i);
});

test('Light and dark have identical semantic tokens, color schemes and reduced-motion support', () => {
  const css = source('styles.css');
  const light = themeTokens(css, 'light');
  const dark = themeTokens(css, 'dark');
  assert.deepEqual(Object.keys(light).sort(), Object.keys(dark).sort());
  for (const name of ['--bg', '--surface', '--surface-raised', '--surface-soft', '--text', '--muted', '--border', '--focus', '--accent', '--on-accent']) {
    assert.ok(light[name] && dark[name], `Missing semantic token ${name}`);
  }
  assert.match(css, /color-scheme:\s*light\s*;/);
  assert.match(css, /color-scheme:\s*dark\s*;/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /@media[^{}]*max-width/);
});

test('Both palettes meet measured WCAG text, control-border and focus contrast', () => {
  const css = source('styles.css');
  for (const name of ['light', 'dark']) {
    const tokens = themeTokens(css, name);
    const expectRatio = (foreground, background, minimum) => {
      const ratio = contrast(tokens[foreground], tokens[background]);
      assert.ok(ratio >= minimum, `${name}: ${foreground} on ${background} is ${ratio.toFixed(2)}:1; need ${minimum}:1`);
    };
    for (const surface of ['--bg', '--surface', '--surface-raised', '--surface-soft']) {
      expectRatio('--text', surface, 4.5);
      expectRatio('--muted', surface, 4.5);
      expectRatio('--border', surface, 3);
      expectRatio('--focus', surface, 3);
    }
    expectRatio('--on-accent', '--accent', 4.5);
    expectRatio('--on-accent', '--accent-hover', 4.5);
    for (const status of ['accent', 'positive', 'warning', 'danger', 'info']) {
      expectRatio(`--${status}`, `--${status}-soft`, 4.5);
    }
  }
});

test('Components use semantic color tokens rather than raw component colors', () => {
  const css = source('styles.css');
  const components = css.replace(/:root,\s*\[data-theme="light"\]\s*\{[^}]+\}/, '').replace(/\[data-theme="dark"\]\s*\{[^}]+\}/, '').replace(/:root:not\(\[data-theme\]\)\s*\{[^}]+\}/, '');
  assert.doesNotMatch(components, /#[\da-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\s*\(/i);
  assert.doesNotMatch(components, /(?:color|background(?:-color)?|border-color):\s*(?:white|black|gray|grey|red|blue|transparent)\b/i);
  assert.match(components, /:focus-visible/);
});

test('Network text has no HTML execution sinks; the enrollment secret field is protected and cleared', () => {
  const app = source('app.js');
  const html = source('index.html');
  assert.doesNotMatch(app, /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\beval\s*\(/);
  assert.doesNotMatch(app, /localStorage|sessionStorage|console\.(?:log|debug|info)/);
  assert.match(app, /\.textContent\s*=/);
  const input = html.match(/<input[^>]*id="connector-token"[^>]*>/)?.[0];
  assert.ok(input, 'Missing connector-token');
  assert.match(input, /type="password"/);
  assert.match(input, /autocomplete="off"/);
  assert.match(input, /readonly/);
  assert.match(app, /connectorToken\.value\s*=\s*''/);
  assert.match(app, /state\.enrollment\s*=\s*null/);
  assert.match(app, /worldDialog\.addEventListener\('close', clearEnrollment\)/);
});

test('Safe world and conversation links reject unsafe schemes, credentials and relative URLs', () => {
  const h = helpers();
  for (const invalid of ['javascript:alert(1)', 'data:text/html,test', 'file:///secret', 'https://user:pass@example.com', '//example.com', '/agent/helper', 'not a url']) {
    assert.equal(h.safeWorldUrl(invalid), null, invalid);
    assert.equal(h.conversationUrl(invalid, 'helper', 'c_1'), null, invalid);
  }
  assert.equal(h.safeWorldUrl('https://world.example/portal/'), 'https://world.example/portal/');
  assert.equal(h.safeWorldUrl('http://localhost:8786'), 'http://localhost:8786/');
  const link = new URL(h.conversationUrl('https://world.example/portal/?old=1#fragment', 'a/b', 'c_1&escape=true'));
  assert.equal(link.pathname, '/portal/agent/a%2Fb/conversation/c_1%26escape%3Dtrue');
  assert.equal(link.search, '');
  assert.equal(link.searchParams.has('escape'), false);
  assert.equal(link.searchParams.has('old'), false);
  assert.equal(link.hash, '');
});

test('World rows consume per-world snapshots and retain offline freshness and routing data', () => {
  const h = helpers();
  const worlds = h.normalizeWorlds([
    { id: 'alpha', name: '<img src=x>', baseUrl: 'https://alpha.example', connected: true, lastSeen: '2026-01-01T10:00:00Z', snapshot: {
      observedAt: '2026-01-01T09:59:50Z', agents: [{ id: 'helper', name: 'Helper' }],
      conversations: [{ id: 'c_1', agentId: 'helper', title: '<script>unsafe</script>', updatedAt: '2026-01-01T09:58:00Z' }],
      questions: [{ conversationId: 'c_1', agentId: 'helper', requestId: 'r_1', prompt: 'Choose', inputType: 'free_form', choices: [] }],
    } },
    { id: 'beta', name: 'Beta', connected: false, lastSeen: '2026-01-01T09:00:00Z', snapshot: { agents: [], conversations: [], questions: [] } },
    { id: 'empty', snapshot: null },
  ]);
  assert.equal(worlds.length, 3);
  assert.equal(worlds[0].name, '<img src=x>');
  assert.equal(worlds[0].observedAt, '2026-01-01T09:59:50Z');
  assert.equal(worlds[1].connected, false);
  assert.equal(worlds[1].lastSeen, '2026-01-01T09:00:00Z');
  assert.equal(h.collectConversations(worlds)[0].world.id, 'alpha');
  assert.equal(h.collectConversations(worlds)[0].conversation.title, '<script>unsafe</script>');
  assert.equal(h.collectQuestions(worlds)[0].question.requestId, 'r_1');
  assert.equal(h.normalizeWorlds(null).length, 0);
});

test('Question helpers handle free text, single choices and multiple choices without losing values', () => {
  const h = helpers();
  assert.equal(h.questionMode({ inputType: 'free_form', choices: [] }), 'free_form');
  assert.equal(h.questionMode({ inputType: 'single_choice', choices: ['Yes', 'No'] }), 'single');
  assert.equal(h.questionMode({ inputType: 'multiple_choice', choices: ['A', 'B'] }), 'multiple');
  assert.equal(h.questionMode({ inputType: 'choice_or_free_form', choices: ['A', 'B'] }), 'mixed');
  assert.equal(h.questionMode({ inputType: 'single_choice', allowFreeForm: true, choices: ['A'] }), 'mixed');
  assert.equal(h.questionMode({ inputType: 'choice', allowMultiple: true, choices: ['A', 'B'] }), 'multiple');
  assert.equal(h.normalizeChoices(['Yes', { label: 'No', value: 'no' }])[1].value, 'no');
  assert.equal(h.normalizeChoices(['<img onerror=alert(1)>'])[0].label, '<img onerror=alert(1)>');
});

test('Requests stay same-origin, refuse redirects, keep the CSRF header and use fresh idempotency keys', () => {
  const h = helpers();
  const get = h.buildRequestOptions('GET');
  assert.equal(get.credentials, 'same-origin');
  assert.equal(get.headers['X-Hub-Request'], '1');
  assert.equal(get.cache, 'no-store');
  assert.equal(get.redirect, 'error');
  assert.equal(get.headers.Authorization, undefined);
  const post = h.buildRequestOptions('POST', { action: 'send_message', payload: { message: 'Hello' } });
  assert.equal(post.headers['Idempotency-Key'], 'unique-test-command-key');
  assert.equal(post.headers['Content-Type'], 'application/json');
  assert.equal(JSON.parse(post.body).action, 'send_message');
  assert.equal(h.buildRequestOptions('POST', {}, 'explicit-key').headers['Idempotency-Key'], 'explicit-key');
});

test('Command presentation calls success acceptance, keeps uncertain outcomes visible and never claims completion', () => {
  const h = helpers();
  assert.equal(h.commandPresentation('succeeded').label, 'Accepted');
  assert.match(h.commandPresentation('succeeded').detail, /not.*complet|still.*work|queue/i);
  assert.match(h.commandPresentation('uncertain').label, /unknown|uncertain/i);
  assert.match(h.commandPresentation('uncertain').detail, /not.*retr|never.*retr/i);
  assert.match(h.commandPresentation('failed').label, /not accepted|failed/i);
  assert.doesNotMatch(h.commandPresentation('succeeded').label, /complete|finished|succeeded/i);
});

test('The app polls read APIs while visible and has explicit command-status and visibility handling', () => {
  const app = source('app.js');
  assert.match(app, /POLL_INTERVAL_MS\s*=\s*[1-5]000\s*;/);
  assert.match(app, /visibilitychange/);
  assert.match(app, /visibilityState/);
  assert.match(app, /clearInterval\s*\(/);
  assert.match(app, /\/api\/worlds/);
  assert.match(app, /\/api\/activity/);
  assert.match(app, /\/api\/commands\//);
  assert.match(app, /202/);
  assert.match(app, /uncertain/);
  assert.match(app, /cancelled/);
  assert.match(app, /selectedValues/);
});

test('Dashboard exposes labelled tabs, forms, live feedback and stable browser-test hooks', () => {
  const html = source('index.html');
  for (const id of ['hub-app', 'access-panel', 'access-message', 'secure-access-button', 'dashboard', 'theme-toggle', 'world-filter', 'world-grid', 'new-conversation-button', 'conversation-dialog', 'conversation-form', 'add-world-button', 'world-dialog', 'world-form', 'connector-snippet', 'conversation-list', 'question-list', 'activity-list', 'command-list']) {
    assert.ok(html.includes(`id="${id}"`), `Missing stable selector #${id}`);
  }
  assert.match(html, /role="tablist"/);
  assert.match(html, /role="tab"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /<dialog[^>]*aria-labelledby/);
});


test('Native operator sign-in, credentials, cookies and fake sign-out are absent from the UI', () => {
  const html = source('index.html');
  const app = source('app.js');
  for (const content of [html, app]) {
    assert.doesNotMatch(content, /operator[ -](?:token|key)|HUB_ADMIN_TOKEN|HUB_SESSION_SECRET|\/api\/(?:login|logout)|login-form|login-button|logout-button|login-panel|tokenInput|document\.cookie/i);
    assert.doesNotMatch(content, /httpOnly|signed out|session expired|one-time(?:-use)? (?:connector )?token/i);
  }
  assert.match(html, /id="secure-access-button"[^>]*type="button"[^>]*>Reload secure access/);
  assert.match(html, /id="access-message"[^>]*role="alert"/);
  assert.match(html, /remains valid until rotated/);
  assert.match(html, /shown only once/);
});

test('Session admission requires external-preauth and an explicit, safe connector address', () => {
  const h = helpers();
  assert.equal(h.externalSession(verifiedSession).connectorUrl, verifiedSession.connectorUrl);
  for (const data of [null, [], {}, true, { ...verifiedSession, authenticated: false }, { ...verifiedSession, authenticated: 'true' }, { ...verifiedSession, authMode: undefined }, { ...verifiedSession, authMode: 'cookie' }, { ...verifiedSession, authMode: 'bearer' }, { ...verifiedSession, authMode: 'EXTERNAL-PREAUTH' }]) {
    assert.equal(h.externalSession(data), null);
  }
  for (const connectorUrl of [undefined, '', '/api/connect', '//connect.example.test', 'javascript:alert(1)', 'wss://connect.example.test', 'https://user:pass@connect.example.test', 'https://connect.example.test/?secret=1', 'https://connect.example.test/#fragment', 'https://connect.example.test/\n']) {
    assert.equal(h.externalSession({ ...verifiedSession, connectorUrl }), null, String(connectorUrl));
  }
  assert.equal(h.safeConnectorUrl('http://127.0.0.1:18885/'), 'http://127.0.0.1:18885');
});

test('Connector configurations use the separate connectorUrl, never the operator page origin', () => {
  const h = helpers();
  const enrollment = { worldId: 'test-a', name: 'Test A', baseUrl: 'https://world.example.test', connectorUrl: 'https://hub-connect.example.test/connector/' };
  const masked = h.connectorConfiguration(enrollment).gateway.extensions['botnexus-hub-connector'];
  assert.equal(masked.url, 'https://hub-connect.example.test/connector');
  assert.equal(masked.worldId, 'test-a');
  assert.equal(masked.worldName, 'Test A');
  assert.equal(masked.worldBaseUrl, enrollment.baseUrl);
  assert.equal(masked.worldToken, '<CONNECTOR_TOKEN>');
  assert.equal(masked.allowedAgents[0], 'REPLACE_WITH_AGENT_ID');
  assert.equal(h.connectorConfiguration(enrollment, 'synthetic-world-secret').gateway.extensions['botnexus-hub-connector'].worldToken, 'synthetic-world-secret');
  assert.throws(() => h.connectorConfiguration({ ...enrollment, connectorUrl: undefined }), /connector address/);
  assert.doesNotMatch(source('app.js'), /window\.location\.(?:origin|protocol|host|href)|new URL\(endpoint\)/);
  assert.match(source('app.js'), /connectorConfiguration\(state\.enrollment, displayToken\)/);
  assert.match(source('app.js'), /connectorConfiguration\(state\.enrollment, state\.enrollment\.token\)/);
});

test('Verified external access opens the dashboard directly and starts only read polling', async () => {
  const h = await appHarness({ worlds: [syntheticWorld] });
  assert.equal(h.id('dashboard').hidden, false);
  assert.equal(h.id('access-panel').hidden, true);
  assert.equal(h.id('session-status').hidden, true);
  assert.match(h.id('world-grid').textContent, /Private world/);
  assert.equal(h.intervals.size, 2);
  assert.equal(h.fetches.filter(({ path }) => path === '/api/me').length, 1);
  assert.equal(h.navigations.length, 0);
  for (const { options } of h.fetches) {
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.headers['X-Hub-Request'], '1');
    assert.equal(options.headers.Authorization, undefined);
  }
});

test('The dashboard stays closed for legacy auth modes and missing connector settings', async () => {
  for (const me of [{ authenticated: true }, { ...verifiedSession, authMode: 'cookie' }, { ...verifiedSession, authMode: 'bearer' }, { ...verifiedSession, connectorUrl: undefined }]) {
    const h = await appHarness({ me });
    assert.equal(h.id('dashboard').hidden, true);
    assert.equal(h.id('access-panel').hidden, false);
    assert.equal(h.intervals.size, 0);
    assert.deepEqual(h.fetches.map(({ path }) => path), ['/api/me']);
    assert.deepEqual(h.navigations, []);
  }
});

const deniedResponses = [
  ['401', () => reply({ detail: 'private denial details' }, { status: 401 })],
  ['403', () => reply({ detail: 'private denial details' }, { status: 403 })],
  ['302', () => reply('', { status: 302 })],
  ['already redirected', () => reply(verifiedSession, { redirected: true })],
  ['opaque redirect', () => reply('', { type: 'opaqueredirect' })],
  ['HTML page', () => reply('<html>private denial details</html>', { contentType: 'text/html; charset=utf-8' })],
  ['XHTML page', () => reply('<html>private denial details</html>', { contentType: 'application/xhtml+xml' })],
  ['mislabeled HTML', () => reply('  <!doctype html><html>private denial details</html>')],
  ['blocked redirect or network failure', () => { throw new TypeError('Failed to fetch'); }],
];

test('Access denials and blocked redirects need an explicit reload; no token fallback or redirect retry', async () => {
  for (const [label, deny] of deniedResponses) {
    const h = await appHarness({ respond(path, options, normal) { return path === '/api/me' ? deny() : normal(path); } });
    assert.equal(h.id('dashboard').hidden, true, label);
    assert.equal(h.id('access-panel').hidden, false, label);
    assert.match(h.id('access-message').textContent, /external access|secure access/);
    assert.doesNotMatch(h.id('access-message').textContent, /private denial details|expired|signed out|SSO ended/i);
    if (label === 'blocked redirect or network failure') assert.match(h.id('access-message').textContent, /connection/);
    assert.equal(h.intervals.size, 0, label);
    assert.equal(h.timeouts.size, 0, label);
    assert.deepEqual(h.fetches.map(({ path }) => path), ['/api/me'], label);
    assert.deepEqual(h.navigations, [], label);
    await h.event('visibilitychange');
    await h.event('pageshow', { persisted: true });
    await h.window.__hub.refresh();
    assert.equal(h.fetches.length, 1, label);
    await h.id('secure-access-button').fire('click');
    assert.deepEqual(h.navigations, ['/'], label);
    assert.equal(h.fetches.length, 1, label);
  }
});

async function enrollSyntheticWorld(h) {
  await h.id('add-world-button').fire('click');
  h.id('world-id').value = 'synthetic-enrollment';
  h.id('world-name').value = 'Private enrollment';
  h.id('world-base-url').value = 'https://private-world.example.test';
  await h.id('world-form').fire('submit');
}

function enrollmentResponse(path, options, normal) {
  if (path === '/api/worlds' && options.method === 'POST') return reply({ id: 'synthetic-enrollment', connectorToken: 'synthetic-world-secret' }, { status: 201 });
  return normal(path);
}

test('Enrollment display and explicit copy share connectorUrl, mask secrets, and clear them on close', async () => {
  const h = await appHarness({ respond: enrollmentResponse });
  assert.equal(h.fetches.some(({ options }) => options.method !== 'GET'), false);
  await enrollSyntheticWorld(h);
  assert.equal(h.id('world-enrollment').hidden, false);
  assert.equal(h.id('connector-token').value, 'synthetic-world-secret');
  assert.equal(h.id('connector-token').type, 'password');
  const config = () => JSON.parse(h.id('connector-snippet').textContent).gateway.extensions['botnexus-hub-connector'];
  assert.equal(config().url, verifiedSession.connectorUrl);
  assert.equal(config().worldId, 'synthetic-enrollment');
  assert.equal(config().worldToken, '<CONNECTOR_TOKEN>');
  assert.doesNotMatch(h.id('connector-snippet').textContent, /operator\.example|synthetic-world-secret/);
  assert.equal(h.id('connector-header-snippet').textContent, 'Authorization: Bearer <CONNECTOR_TOKEN>');
  assert.equal(h.clipboard.length, 0);
  await h.id('copy-connector-snippet').fire('click');
  const copied = JSON.parse(h.clipboard[0]).gateway.extensions['botnexus-hub-connector'];
  assert.equal(copied.url, verifiedSession.connectorUrl);
  assert.equal(copied.worldToken, 'synthetic-world-secret');
  await h.id('reveal-connector-token').fire('click');
  assert.equal(config().worldToken, 'synthetic-world-secret');
  assert.equal(h.id('connector-token').type, 'text');
  assert.equal(h.id('connector-header-snippet').textContent, 'Authorization: Bearer synthetic-world-secret');
  await h.id('enrollment-done').fire('click');
  assert.equal(h.id('world-dialog').open, false);
  assert.equal(h.id('connector-token').value, '');
  assert.equal(h.id('connector-token').type, 'password');
  assert.equal(h.id('connector-snippet').textContent, '');
  assert.equal(h.id('connector-header-snippet').textContent, '');
  const writes = h.fetches.filter(({ options }) => options.method !== 'GET');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].options.headers['X-Hub-Request'], '1');
});

test('Protected denials clear worlds, drafts and enrollment secrets and stop background access checks', async () => {
  for (const [label, deny] of deniedResponses) {
    const h = await appHarness({ worlds: [syntheticWorld], respond: enrollmentResponse });
    await enrollSyntheticWorld(h);
    await h.id('reveal-connector-token').fire('click');
    h.id('conversation-title').value = 'Private draft';
    h.id('conversation-message').value = 'Private message';
    h.id('conversation-dialog').open = true;
    h.setResponder((path, options, normal) => path === '/api/worlds' ? deny() : normal(path));
    await h.window.__hub.refresh();
    assert.equal(h.id('access-panel').hidden, false, label);
    assert.equal(h.id('dashboard').hidden, true, label);
    assert.equal(h.intervals.size, 0, label);
    assert.equal(h.navigations.length, 0, label);
    for (const id of ['world-grid', 'conversation-list', 'question-list', 'activity-list', 'command-list', 'connector-snippet', 'connector-header-snippet', 'enrollment-feedback']) assert.equal(h.id(id).textContent, '', `${label}: ${id}`);
    for (const id of ['connector-token', 'conversation-title', 'conversation-message', 'world-id', 'world-name', 'world-base-url']) assert.equal(h.id(id).value, '', `${label}: ${id}`);
    for (const id of ['conversation-world', 'conversation-agent', 'world-filter']) assert.equal(h.id(id).children.length, 0, `${label}: ${id}`);
    assert.equal(h.id('world-dialog').open, false, label);
    assert.equal(h.id('conversation-dialog').open, false, label);
    assert.equal(h.id('connector-token').type, 'password', label);
    assert.equal(h.id('reveal-connector-token').getAttribute('aria-pressed'), 'false', label);
    assert.equal(h.id('commands-panel').hidden, true, label);
    assert.doesNotMatch(h.id('access-message').textContent, /private|expired|signed out|SSO ended/i);
    const requests = h.fetches.length;
    await h.event('visibilitychange');
    await h.event('pageshow', { persisted: true });
    await h.window.__hub.refresh();
    await h.id('add-world-button').fire('click');
    await h.id('world-form').fire('submit');
    assert.equal(h.fetches.length, requests, label);
    assert.equal(h.id('world-dialog').open, false, label);
  }
});

test('Late enrollment and command responses cannot restore private data after an access epoch changes', async () => {
  for (const action of ['enrollment', 'command']) {
    const h = await appHarness({ worlds: [syntheticWorld] });
    let complete;
    h.setResponder((path, options, normal) => {
      if (options.method === 'POST') return new Promise((resolve) => { complete = resolve; });
      return normal(path);
    });
    let submitting;
    if (action === 'enrollment') {
      await h.id('add-world-button').fire('click');
      h.id('world-id').value = 'synthetic-enrollment';
      h.id('world-name').value = 'Private enrollment';
      h.id('world-base-url').value = 'https://private-world.example.test';
      submitting = h.id('world-form').fire('submit');
    } else {
      await h.id('new-conversation-button').fire('click');
      h.id('conversation-title').value = 'Private draft';
      h.id('conversation-message').value = 'Private message';
      submitting = h.id('conversation-form').fire('submit');
    }
    await settle();
    assert.equal(typeof complete, 'function', action);
    assert.equal(h.fetches.filter(({ options }) => options.method === 'POST').length, 1, action);
    h.setResponder((path, options, normal) => path === '/api/worlds' ? reply({}, { status: 403 }) : normal(path));
    await h.window.__hub.refresh();
    complete(action === 'enrollment' ? reply({ connectorToken: 'late-private-secret' }, { status: 201 }) : reply({ id: 'late-receipt', worldId: 'test-a', status: 'queued' }, { status: 202 }));
    await submitting;
    assert.equal(h.id('access-panel').hidden, false, action);
    assert.equal(h.id('dashboard').hidden, true, action);
    assert.equal(h.id('world-enrollment').hidden, true, action);
    assert.equal(h.id('connector-token').value, '', action);
    assert.equal(h.id('connector-snippet').textContent, '', action);
    assert.equal(h.id('command-list').textContent, '', action);
    assert.equal(h.fetches.filter(({ options }) => options.method === 'POST').length, 1, action);
    assert.equal(h.intervals.size, 0, action);
  }
});

test('Read-only server errors keep stale data and polling without claiming external sign-out', async () => {
  const h = await appHarness({ worlds: [syntheticWorld] });
  h.setResponder(() => reply({ detail: 'Service unavailable' }, { status: 503 }));
  await h.window.__hub.refresh();
  assert.equal(h.id('dashboard').hidden, false);
  assert.equal(h.id('access-panel').hidden, true);
  assert.match(h.id('world-grid').textContent, /Private world/);
  assert.match(h.id('dashboard-error').textContent, /last received data/);
  assert.equal(h.intervals.size, 2);
  assert.equal(h.navigations.length, 0);
  assert.equal(h.fetches.some(({ options }) => options.method !== 'GET'), false);
});

test('Browser E2E uses explicit disposable ingress and a proxy secret file, never native credentials', () => {
  const browser = fs.readFileSync(path.resolve(__dirname, 'browser_e2e.py'), 'utf8');
  assert.match(browser, /--base-url/);
  assert.match(browser, /--proxy-secret-file/);
  assert.match(browser, /--allow-disposable/);
  assert.match(browser, /--output/);
  assert.match(browser, /extra_http_headers\s*=\s*\{['"]X-Hub-Proxy-Secret['"]:\s*proxy_secret\}/);
  assert.match(browser, /headers\s*=\s*\{['"]X-Hub-Proxy-Secret['"]:\s*proxy_secret\}/);
  assert.match(browser, /\{'test-a',\s*'test-b'\}/);
  assert.doesNotMatch(browser, /--env-file|HUB_ADMIN_TOKEN|HUB_SESSION_SECRET|Authorization|Bearer|\/api\/(?:login|logout)/);
  assert.doesNotMatch(browser, /locator\(['"]#(?:operator-token|login-button)[^\n]+\.(?:fill|click)\(/);
});


test('Command denials or blocked redirects clear private receipts without following or replaying the action', async () => {
  for (const [label, deny] of deniedResponses) {
    const h = await appHarness({ worlds: [syntheticWorld] });
    h.setResponder((path, options, normal) => options.method === 'POST' ? deny() : normal(path));
    await h.id('new-conversation-button').fire('click');
    h.id('conversation-title').value = 'Private command';
    h.id('conversation-message').value = 'Private message';
    await h.id('conversation-form').fire('submit');
    assert.equal(h.id('access-panel').hidden, false, label);
    assert.equal(h.id('dashboard').hidden, true, label);
    assert.equal(h.id('conversation-dialog').open, false, label);
    assert.equal(h.id('conversation-message').value, '', label);
    assert.equal(h.id('command-list').textContent, '', label);
    assert.equal(h.intervals.size, 0, label);
    assert.equal(h.navigations.length, 0, label);
    const writes = h.fetches.filter(({ options }) => options.method === 'POST');
    assert.equal(writes.length, 1, label);
    assert.equal(writes[0].path, '/api/worlds/test-a/commands', label);
    assert.equal(writes[0].options.redirect, 'error', label);
    assert.equal(writes[0].options.headers['X-Hub-Request'], '1', label);
    const count = h.fetches.length;
    await h.event('visibilitychange');
    await h.id('secure-access-button').fire('click');
    assert.equal(h.fetches.length, count, label);
    assert.deepEqual(h.navigations, ['/'], label);
  }
});

test('A protected receipt-status denial stops polling and clears private receipts', async () => {
  const h = await appHarness({ worlds: [syntheticWorld] });
  h.setResponder((path, options, normal) => {
    if (options.method === 'POST') return reply({ id: 'private-receipt', worldId: 'test-a', status: 'queued' }, { status: 202 });
    if (path === '/api/commands/private-receipt') return reply({ detail: 'Authentication required' }, { status: 403 });
    return normal(path);
  });
  await h.id('new-conversation-button').fire('click');
  h.id('conversation-title').value = 'Private command';
  h.id('conversation-message').value = 'Private message';
  await h.id('conversation-form').fire('submit');
  assert.equal(h.id('access-panel').hidden, false);
  assert.equal(h.id('command-list').textContent, '');
  assert.equal(h.id('commands-panel').hidden, true);
  assert.equal(h.intervals.size, 0);
  assert.equal(h.fetches.filter(({ options }) => options.method === 'POST').length, 1);
  assert.equal(h.fetches.filter(({ path }) => path === '/api/commands/private-receipt').length, 1);
});

test('Uncertain command receipts remain visible and are never retried automatically', async () => {
  for (const response of [() => reply({ detail: 'Service unavailable' }, { status: 503 }), () => reply('invalid receipt'), () => reply({ id: 'wrong-world-receipt', worldId: 'other-world', status: 'queued' }, { status: 202 })]) {
    const h = await appHarness({ worlds: [syntheticWorld] });
    h.setResponder((path, options, normal) => options.method === 'POST' ? response() : normal(path));
    await h.id('new-conversation-button').fire('click');
    h.id('conversation-title').value = 'Synthetic uncertain command';
    h.id('conversation-message').value = 'Send once';
    await h.id('conversation-form').fire('submit');
    assert.equal(h.id('dashboard').hidden, false);
    assert.equal(h.id('access-panel').hidden, true);
    assert.equal(h.id('commands-panel').hidden, false);
    assert.match(h.id('command-list').textContent, /Outcome unknown/);
    assert.equal(h.id('conversation-submit').disabled, true);
    assert.equal(h.intervals.size, 2);
    for (const { callback } of [...h.intervals.values()]) await callback();
    await settle();
    assert.equal(h.fetches.filter(({ options }) => options.method === 'POST').length, 1);
    assert.equal(h.navigations.length, 0);
  }
});


test('Protected request timeouts clear private state while intentional hidden-tab cancellation does not fake sign-out', async () => {
  const h = await appHarness({ worlds: [syntheticWorld] });
  h.setResponder((path, options, normal) => path === '/api/worlds' ? new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('Synthetic abort')));
  }) : normal(path));
  const pending = h.window.__hub.refresh();
  await settle();
  const timeout = [...h.timeouts.values()].find((timer) => timer.ms === 12000);
  assert.ok(timeout, 'The actual production timeout must be registered');
  timeout.callback();
  await pending;
  assert.equal(h.id('dashboard').hidden, true);
  assert.equal(h.id('access-panel').hidden, false);
  assert.equal(h.id('world-grid').textContent, '');
  assert.equal(h.id('connector-token').value, '');
  assert.equal(h.intervals.size, 0);
  assert.equal(h.fetches.some(({ options }) => options.method !== 'GET'), false);

  const hidden = await appHarness({ worlds: [syntheticWorld] });
  hidden.setResponder((path, options, normal) => path === '/api/worlds' ? new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('Synthetic intentional abort')));
  }) : normal(path));
  const hiddenPending = hidden.window.__hub.refresh();
  await settle();
  hidden.window.document.visibilityState = 'hidden';
  await hidden.event('visibilitychange');
  await hiddenPending;
  assert.equal(hidden.id('dashboard').hidden, false);
  assert.equal(hidden.id('access-panel').hidden, true);
  assert.match(hidden.id('world-grid').textContent, /Private world/);
});

// Regression: enrollment metadata can be wrong or old while the authenticated
// connector advertises the corrected portal. Exercise the real render path.
function descendants(node, predicate) {
  return node.children.flatMap((child) => [ ...(predicate(child) ? [child] : []), ...descendants(child, predicate) ]);
}
function removalButton(h) {
  return descendants(h.id('world-grid'), (node) => node.getAttribute('data-action') === 'remove-world')[0];
}
function worldCard(h, worldId = syntheticWorld.id) {
  return h.id('world-grid').children.find((node) => node.getAttribute('data-world-id') === worldId);
}
function worldToggle(h, worldId = syntheticWorld.id) {
  const card = worldCard(h, worldId);
  return card && descendants(card, (node) => node.getAttribute('data-action') === 'toggle-world-details')[0];
}
function worldDetails(h, worldId = syntheticWorld.id) {
  return h.window.document.getElementById(worldToggle(h, worldId).getAttribute('aria-controls'));
}
function withClass(node, className) {
  return descendants(node, (child) => child.className.split(/\s+/).includes(className));
}
function visibleText(node) {
  if (node.hidden) return '';
  return node.children.length ? node.children.map(visibleText).join('') : node.textContent;
}

// The metrics module has its own focused suite. This stand-in exercises the
// real app's chart placement and keyed-tile lifecycle without unrelated APIs.
function chartModule(document) {
  const tiles = new Map();
  return { attach() { return {
    tile(world) {
      if (!tiles.has(world.id)) {
        const tile = document.createElement('section');
        tile.className = 'metrics-tile';
        tile.textContent = 'Server metric charts';
        tiles.set(world.id, tile);
      }
      return tiles.get(world.id);
    },
    update() {},
    clear() { for (const tile of tiles.values()) tile.replaceChildren(); tiles.clear(); },
  }; } };
}

test('Portal handoffs prefer the latest safe connector snapshot, including retained offline data', () => {
  const h = helpers();
  for (const connected of [true, false]) {
    const [world] = h.normalizeWorlds([{ ...syntheticWorld, connected, snapshot: { ...syntheticWorld.snapshot, baseUrl: 'https://correct.example.test/portal/' } }]);
    assert.equal(world.baseUrl, 'https://correct.example.test/portal');
    assert.equal(h.conversationUrl(world.baseUrl, 'homelab', 'c_home'), 'https://correct.example.test/portal/agent/homelab/conversation/c_home');
  }
  for (const baseUrl of [undefined, '', null, 'javascript:alert(1)', 'https://user:secret@wrong.example.test', 'https://wrong.example.test/?token=secret']) {
    const [world] = h.normalizeWorlds([{ ...syntheticWorld, snapshot: { ...syntheticWorld.snapshot, baseUrl } }]);
    assert.equal(world.baseUrl, syntheticWorld.baseUrl, String(baseUrl));
  }
  const [unavailable] = h.normalizeWorlds([{ id: 'bad', baseUrl: 'javascript:bad', snapshot: { baseUrl: 'file:///private' } }]);
  assert.equal(unavailable.baseUrl, '');
});

test('World, conversation and question links update after a corrected connector snapshot without writes', async () => {
  const initial = { ...syntheticWorld, snapshot: { ...syntheticWorld.snapshot,
    baseUrl: 'https://old.example.test',
    conversations: [{ id: 'c_home', agentId: 'homelab', title: 'Home conversation', updatedAt: '2026-01-01T12:00:00Z' }],
    questions: [{ conversationId: 'c_home', agentId: 'homelab', requestId: 'r_home', prompt: 'Question', inputType: 'free_form', choices: [] }],
  } };
  const h = await appHarness({ worlds: [initial] });
  h.setResponder((path, options, normal) => path === '/api/worlds' ? reply({ items: [{ ...initial, snapshot: { ...initial.snapshot, baseUrl: 'https://correct.example.test/prefix/' } }] }) : normal(path));
  await h.window.__hub.refresh();
  for (const id of ['world-grid', 'conversation-list', 'question-list']) {
    const links = descendants(h.id(id), (node) => node.tagName === 'A' && node.href);
    assert.ok(links.length, id);
    for (const link of links) assert.ok(link.href.startsWith('https://correct.example.test/prefix'), link.href);
  }
  assert.equal(h.fetches.some(({ options }) => options.method !== 'GET'), false);
});

test('Remove world requires its exact ID, supports cancel, and sends one enrollment-only DELETE', async () => {
  let deleted = false;
  const h = await appHarness({ worlds: [syntheticWorld], respond(path, options, normal) {
    if (path === '/api/worlds/test-a' && options.method === 'DELETE') { deleted = true; return reply('', { status: 204, contentType: '' }); }
    if (path === '/api/worlds' && deleted) return reply({ items: [] });
    return normal(path);
  } });
  await removalButton(h).fire('click');
  assert.equal(h.id('remove-world-dialog').open, true);
  assert.match(h.id('remove-world-name').textContent, /Private world/);
  await h.id('remove-world-form').fire('submit');
  assert.equal(h.fetches.some(({ options }) => options.method === 'DELETE'), false);
  await h.id('remove-world-cancel').fire('click');
  assert.equal(h.id('remove-world-dialog').open, false);
  await removalButton(h).fire('click');
  h.id('remove-world-confirm').value = 'wrong';
  await h.id('remove-world-form').fire('submit');
  assert.equal(deleted, false);
  h.id('remove-world-confirm').value = 'test-a';
  await h.id('remove-world-confirm').fire('input');
  await h.id('remove-world-form').fire('submit');
  await h.id('remove-world-form').fire('submit');
  assert.equal(deleted, true);
  assert.equal(h.id('remove-world-dialog').open, false);
  assert.equal(h.id('world-count').textContent, '0');
  const writes = h.fetches.filter(({ options }) => options.method !== 'GET');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, '/api/worlds/test-a');
  assert.equal(writes[0].options.method, 'DELETE');
  assert.equal(writes[0].options.body, undefined);
  assert.equal(writes[0].options.headers['X-Hub-Request'], '1');
  assert.equal(writes[0].options.redirect, 'error');
  assert.match(h.id('announcer').textContent, /removed|Removed/);
});

test('Failed or ambiguous removal is not called success and never auto-retries', async () => {
  for (const status of [409, 500]) {
    const h = await appHarness({ worlds: [syntheticWorld], respond(path, options, normal) {
      return options.method === 'DELETE' ? reply({ detail: 'Synthetic rejection' }, { status }) : normal(path);
    } });
    await removalButton(h).fire('click');
    h.id('remove-world-confirm').value = 'test-a';
    await h.id('remove-world-form').fire('submit');
    assert.equal(h.id('remove-world-dialog').open, true);
    assert.equal(h.id('world-count').textContent, '1');
    assert.match(h.id('remove-world-error').textContent, status === 500 ? /unknown/i : /Synthetic rejection/);
    await h.window.__hub.refresh();
    assert.equal(h.fetches.filter(({ options }) => options.method === 'DELETE').length, 1);
  }
});

test('Access denial during removal clears dialog details without navigation or replay', async () => {
  const h = await appHarness({ worlds: [syntheticWorld], respond(path, options, normal) {
    return options.method === 'DELETE' ? reply({ detail: 'denied' }, { status: 403 }) : normal(path);
  } });
  await removalButton(h).fire('click');
  h.id('remove-world-confirm').value = 'test-a';
  await h.id('remove-world-form').fire('submit');
  assert.equal(h.id('access-panel').hidden, false);
  assert.equal(h.id('remove-world-dialog').open, false);
  assert.equal(h.id('remove-world-name').textContent, '');
  assert.equal(h.id('remove-world-confirm').value, '');
  await h.window.__hub.refresh();
  assert.equal(h.fetches.filter(({ options }) => options.method === 'DELETE').length, 1);
  assert.deepEqual(h.navigations, []);
});


test('A world read started before removal cannot restore the removed card', async () => {
  const h = await appHarness({ worlds: [syntheticWorld] });
  let finishStaleRead;
  let deleted = false;
  h.setResponder((path, options, normal) => {
    if (path === '/api/worlds/test-a' && options.method === 'DELETE') {
      deleted = true;
      return reply('', { status: 204, contentType: '' });
    }
    if (path === '/api/worlds') {
      if (!deleted) return new Promise((resolve) => { finishStaleRead = resolve; });
      return reply({ items: [] });
    }
    return normal(path);
  });
  const staleRefresh = h.window.__hub.refresh();
  await settle();
  assert.equal(typeof finishStaleRead, 'function');
  await removalButton(h).fire('click');
  h.id('remove-world-confirm').value = 'test-a';
  await h.id('remove-world-form').fire('submit');
  assert.equal(h.id('world-count').textContent, '0');
  finishStaleRead(reply({ items: [syntheticWorld] }));
  await staleRefresh;
  await settle();
  assert.equal(h.id('world-count').textContent, '0');
  assert.equal(removalButton(h), undefined);
  assert.equal(h.fetches.filter(({ options }) => options.method === 'DELETE').length, 1);
});


test('World cards start compact and expose their details through a labelled native icon button', async () => {
  const world = { ...syntheticWorld, lastSeen: '2026-01-01T12:00:00Z', snapshot: { ...syntheticWorld.snapshot,
    version: '1.2.3', observedAt: '2026-01-01T11:59:50Z',
    conversations: [{ id: 'c_compact', agentId: 'helper', title: 'Recent work' }],
    questions: [{ requestId: 'r_compact', conversationId: 'c_compact', agentId: 'helper', prompt: 'Continue?' }],
  } };
  for (const connected of [true, false]) {
    const h = await appHarness({ worlds: [{ ...world, connected }], metrics: chartModule });
    const card = worldCard(h);
    const toggle = worldToggle(h);
    const details = worldDetails(h);
    assert.equal(toggle.tagName, 'BUTTON');
    assert.equal(toggle.type, 'button');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(toggle.getAttribute('aria-label'), 'Expand details for Private world');
    assert.equal(toggle.getAttribute('title'), toggle.getAttribute('aria-label'));
    assert.equal(toggle.children.length, 1);
    assert.equal(toggle.children[0].getAttribute('aria-hidden'), 'true');
    assert.equal(details.id, toggle.getAttribute('aria-controls'));
    assert.equal(details.hidden, true);
    assert.deepEqual(card.children.filter((node) => !node.hidden).map((node) => node.className), ['world-top', 'world-metrics']);
    assert.equal(withClass(card, 'world-avatar')[0].textContent, 'PW');
    assert.equal(withClass(card, 'world-metrics')[0].textContent, '1 agents1 conversations1 questions');
    assert.match(visibleText(card), connected ? /Private worldOnline/ : /Private worldOffline/);
    assert.doesNotMatch(visibleText(card), /Server metric charts|1\.2\.3|Open world|Last seen|Snapshot|test-a|Remove world/);
    for (const className of ['metrics-tile', 'world-id', 'world-freshness', 'world-version', 'world-footer']) {
      assert.equal(withClass(details, className).length, 1, `${className} belongs inside the hidden details`);
    }
    toggle.focus();
    await toggle.fire('click');
    assert.equal(details.hidden, false);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(toggle.getAttribute('aria-label'), 'Collapse details for Private world');
    assert.equal(toggle.getAttribute('title'), toggle.getAttribute('aria-label'));
    for (const expected of [/Server metric charts/, /v1\.2\.3/, /Open world/, /Last seen/, /Snapshot/, /ID: test-a/, /Remove world/]) {
      assert.match(visibleText(card), expected);
    }
    assert.equal(h.focused, toggle);
    await toggle.fire('click');
    assert.equal(details.hidden, true);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.doesNotMatch(visibleText(card), /Server metric charts|Remove world/);
    assert.equal(h.fetches.some(({ options }) => options.method !== 'GET'), false);
  }
});

test('Each world expands and collapses independently with a unique controlled panel', async () => {
  const second = { ...syntheticWorld, id: 'test-b', name: 'Second world', connected: false };
  const h = await appHarness({ worlds: [syntheticWorld, second] });
  const firstToggle = worldToggle(h);
  const secondToggle = worldToggle(h, second.id);
  assert.notEqual(firstToggle.getAttribute('aria-controls'), secondToggle.getAttribute('aria-controls'));
  await firstToggle.fire('click');
  assert.equal(firstToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(secondToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(worldDetails(h, second.id).hidden, true);
  await secondToggle.fire('click');
  assert.equal(worldDetails(h).hidden, false);
  assert.equal(worldDetails(h, second.id).hidden, false);
  await firstToggle.fire('click');
  assert.equal(worldDetails(h).hidden, true);
  assert.equal(secondToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(worldDetails(h, second.id).hidden, false);
});

test('Five-second polling reuses cards and keeps expansion and focused controls while updating snapshot details', async () => {
  const second = { ...syntheticWorld, id: 'test-b', name: 'Second world' };
  let current = [syntheticWorld, second];
  const h = await appHarness({ worlds: current, metrics: chartModule, respond(path, options, normal) {
    return path === '/api/worlds' ? reply({ items: current }) : normal(path);
  } });
  const card = worldCard(h);
  const toggle = worldToggle(h);
  const details = worldDetails(h);
  const chart = withClass(details, 'metrics-tile')[0];
  const controls = toggle.getAttribute('aria-controls');
  await toggle.fire('click');
  toggle.focus();
  current = [{ ...syntheticWorld, name: 'Renamed world', connected: false, snapshot: { ...syntheticWorld.snapshot,
    version: '2.0.0', baseUrl: 'https://correct.example.test/portal',
    agents: [...syntheticWorld.snapshot.agents, { id: 'second-helper', name: 'Second helper' }],
  } }, second];
  const poll = [...h.intervals.values()].find(({ ms }) => ms === 5000);
  assert.ok(poll, 'The real five-second read poll must be registered');
  const before = h.fetches.filter(({ path }) => path === '/api/worlds').length;
  poll.callback();
  await settle();
  assert.equal(h.fetches.filter(({ path }) => path === '/api/worlds').length, before + 1);
  assert.equal(worldCard(h), card);
  assert.equal(worldToggle(h), toggle);
  assert.equal(worldDetails(h), details);
  assert.equal(withClass(details, 'metrics-tile')[0], chart);
  assert.equal(toggle.getAttribute('aria-controls'), controls);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.getAttribute('aria-label'), 'Collapse details for Renamed world');
  assert.equal(toggle.getAttribute('title'), toggle.getAttribute('aria-label'));
  assert.equal(h.focused, toggle);
  assert.equal(h.window.document.activeElement, toggle);
  assert.equal(card.getAttribute('data-connected'), 'false');
  assert.match(visibleText(card), /Renamed worldOffline/);
  assert.match(visibleText(card), /2 agents/);
  assert.match(visibleText(card), /v2\.0\.0/);
  assert.equal(descendants(details, (node) => node.tagName === 'A')[0].href, 'https://correct.example.test/portal');
  assert.equal(worldToggle(h, second.id).getAttribute('aria-expanded'), 'false');
  await toggle.fire('click');
  await h.window.__hub.refresh();
  assert.equal(worldToggle(h), toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(details.hidden, true);
  assert.equal(h.focused, toggle);
});

test('Expansion survives filtering away and back, including polls while a world is filtered out', async () => {
  const second = { ...syntheticWorld, id: 'test-b', name: 'Second world' };
  const h = await appHarness({ worlds: [syntheticWorld, second] });
  await worldToggle(h).fire('click');
  h.id('world-filter').value = second.id;
  h.id('world-filter').focus();
  await h.id('world-filter').fire('change');
  assert.equal(worldCard(h), undefined);
  assert.equal(worldToggle(h, second.id).getAttribute('aria-expanded'), 'false');
  await worldToggle(h, second.id).fire('click');
  h.id('world-filter').focus();
  await h.window.__hub.refresh();
  assert.equal(worldDetails(h, second.id).hidden, false);
  h.id('world-filter').value = '';
  await h.id('world-filter').fire('change');
  assert.equal(worldToggle(h).getAttribute('aria-expanded'), 'true');
  assert.equal(worldDetails(h).hidden, false);
  assert.equal(worldToggle(h, second.id).getAttribute('aria-expanded'), 'true');
  assert.equal(h.focused, h.id('world-filter'), 'Rendering must not steal focus from the filter');
  h.setResponder((path, options, normal) => path === '/api/worlds' ? reply({}, { status: 503 }) : normal(path));
  await h.window.__hub.refresh();
  assert.match(h.id('dashboard-error').textContent, /last received data/);
  assert.equal(worldDetails(h).hidden, false, 'A read-only refresh failure must keep expansion');
});

test('Reordered polls preserve the focused keyed expand button and never restore a removed control', async () => {
  const second = { ...syntheticWorld, id: 'test-b', name: 'Second world' };
  let current = [syntheticWorld, second];
  const h = await appHarness({ respond(path, options, normal) {
    return path === '/api/worlds' ? reply({ items: current }) : normal(path);
  } });
  const card = worldCard(h, second.id);
  const toggle = worldToggle(h, second.id);
  await toggle.fire('click');
  toggle.focus();
  current = [second, syntheticWorld];
  await h.window.__hub.refresh();
  assert.equal(h.id('world-grid').children[0], card);
  assert.equal(worldToggle(h, second.id), toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(h.focused, toggle, 'Moving an existing card must restore its focused control');
  current = [syntheticWorld];
  await h.window.__hub.refresh();
  assert.equal(worldCard(h, second.id), undefined);
  assert.equal(h.focused, null, 'A removed control is not a valid focus target');
});

test('Access loss clears expansion and the keyed private panels, and stale controls cannot reopen them', async () => {
  const h = await appHarness({ worlds: [syntheticWorld], metrics: chartModule });
  const toggle = worldToggle(h);
  const details = worldDetails(h);
  await toggle.fire('click');
  toggle.focus();
  h.setResponder((path, options, normal) => path === '/api/worlds' ? reply({}, { status: 403 }) : normal(path));
  await h.window.__hub.refresh();
  assert.equal(h.id('dashboard').hidden, true);
  assert.equal(h.id('world-grid').children.length, 0);
  assert.equal(h.window.document.getElementById(details.id), null);
  assert.equal(details.hidden, true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(h.focused, null);
  assert.equal(h.intervals.size, 0);
  await toggle.fire('click');
  assert.equal(details.hidden, true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  h.setResponder(undefined);
  const requests = h.fetches.length;
  await h.window.__hub.refresh();
  assert.equal(h.fetches.length, requests, 'Restored network access must not silently reopen the session');
});

test('Successful removal forgets that world expansion without changing another world', async () => {
  const second = { ...syntheticWorld, id: 'test-b', name: 'Second world' };
  let current = [syntheticWorld, second];
  const h = await appHarness({ metrics: chartModule, respond(path, options, normal) {
    if (path === '/api/worlds/test-a' && options.method === 'DELETE') {
      current = [second];
      return reply('', { status: 204, contentType: '' });
    }
    return path === '/api/worlds' ? reply({ items: current }) : normal(path);
  } });
  await worldToggle(h).fire('click');
  await worldToggle(h, second.id).fire('click');
  const previousControls = worldToggle(h).getAttribute('aria-controls');
  await removalButton(h).fire('click');
  h.id('remove-world-confirm').value = syntheticWorld.id;
  await h.id('remove-world-confirm').fire('input');
  await h.id('remove-world-form').fire('submit');
  assert.equal(worldCard(h), undefined);
  assert.equal(worldDetails(h, second.id).hidden, false);
  current = [syntheticWorld, second];
  await h.window.__hub.refresh();
  assert.equal(worldToggle(h).getAttribute('aria-expanded'), 'false');
  assert.equal(worldDetails(h).hidden, true);
  assert.notEqual(worldToggle(h).getAttribute('aria-controls'), previousControls);
  assert.equal(worldDetails(h, second.id).hidden, false);
  assert.equal(h.fetches.filter(({ options }) => options.method === 'DELETE').length, 1);
});

test('Snapshot removal also forgets expansion for a world hidden by the filter', async () => {
  const second = { ...syntheticWorld, id: 'test-b', name: 'Second world' };
  let current = [syntheticWorld, second];
  const h = await appHarness({ respond(path, options, normal) {
    return path === '/api/worlds' ? reply({ items: current }) : normal(path);
  } });
  await worldToggle(h).fire('click');
  h.id('world-filter').value = second.id;
  await h.id('world-filter').fire('change');
  await worldToggle(h, second.id).fire('click');
  current = [second];
  await h.window.__hub.refresh();
  current = [syntheticWorld, second];
  await h.window.__hub.refresh();
  h.id('world-filter').value = '';
  await h.id('world-filter').fire('change');
  assert.equal(worldDetails(h).hidden, true);
  assert.equal(worldToggle(h).getAttribute('aria-expanded'), 'false');
  assert.equal(worldDetails(h, second.id).hidden, false);
});

const compactConversation = { id: 'c_compact', agentId: 'helper', title: 'Recent work', updatedAt: '2026-01-01T12:00:00Z' };
function worldWithConversation(conversation) {
  return { ...syntheticWorld, snapshot: { ...syntheticWorld.snapshot, conversations: [conversation] } };
}

test('Legacy, blank and non-string conversation summaries leave no paragraph or empty spacing', async () => {
  const h = await appHarness({ worlds: [worldWithConversation(compactConversation)] });
  const row = h.id('conversation-list').children[0];
  const info = withClass(row, 'conversation-info')[0];
  assert.deepEqual(info.children.map((node) => node.tagName), ['H3', 'DIV']);
  for (const summary of [undefined, '', ' \n\t ', null, false, 42, [], { text: 'Not a string' }]) {
    h.setResponder((path, options, normal) => path === '/api/worlds'
      ? reply({ items: [worldWithConversation({ ...compactConversation, summary })] }) : normal(path));
    await h.window.__hub.refresh();
    assert.equal(h.id('conversation-list').children[0], row);
    assert.equal(withClass(row, 'conversation-summary').length, 0, String(summary));
    assert.deepEqual(info.children.map((node) => node.tagName), ['H3', 'DIV']);
  }
});

test('Conversation summary paragraphs sit immediately below the title and preserve their full plain text', async () => {
  const summary = '  Work completed. Next step: review the updated results.  ';
  const h = await appHarness({ worlds: [worldWithConversation({ ...compactConversation, summary })] });
  const row = h.id('conversation-list').children[0];
  const info = withClass(row, 'conversation-info')[0];
  const paragraph = withClass(row, 'conversation-summary')[0];
  assert.equal(paragraph.tagName, 'P');
  assert.equal(info.children[1], paragraph);
  assert.equal(info.children[0].textContent, compactConversation.title);
  assert.equal(info.children[2].className, 'context-line');
  assert.equal(paragraph.textContent, summary.trim());
  assert.equal(paragraph.title, summary.trim());
  assert.equal(paragraph.children.length, 0);
  assert.match(info.children[2].textContent, /Private world.*Helper/);
  assert.equal(h.fetches.some(({ options }) => options.method !== 'GET'), false);
});

test('Polling adds, updates, removes and re-adds summaries without replacing the row or disturbing a message draft', async () => {
  let conversation = { ...compactConversation };
  const h = await appHarness({ respond(path, options, normal) {
    return path === '/api/worlds' ? reply({ items: [worldWithConversation(conversation)] }) : normal(path);
  } });
  const row = h.id('conversation-list').children[0];
  const info = withClass(row, 'conversation-info')[0];
  const open = descendants(row, (node) => node.getAttribute('data-action') === 'open-message')[0];
  await open.fire('click');
  const input = descendants(row, (node) => node.tagName === 'TEXTAREA')[0];
  input.value = 'Keep this private draft';
  conversation = { ...conversation, summary: 'First summary' };
  await h.window.__hub.refresh();
  const paragraph = withClass(row, 'conversation-summary')[0];
  assert.ok(paragraph);
  assert.equal(paragraph.textContent, 'First summary');
  assert.equal(info.children[1], paragraph);
  conversation = { ...conversation, summary: 'Updated summary', title: 'Renamed conversation' };
  await h.window.__hub.refresh();
  assert.equal(withClass(row, 'conversation-summary')[0], paragraph);
  assert.equal(paragraph.textContent, 'Updated summary');
  assert.equal(paragraph.title, 'Updated summary');
  assert.equal(info.children[0].textContent, 'Renamed conversation');
  for (const summary of [' \n\t ', null, undefined]) {
    conversation = { ...conversation, summary };
    await h.window.__hub.refresh();
    assert.equal(withClass(row, 'conversation-summary').length, 0);
    assert.deepEqual(info.children.map((node) => node.tagName), ['H3', 'DIV']);
  }
  assert.equal(paragraph.parent, null);
  conversation = { ...compactConversation, summary: 'Summary restored' };
  await h.window.__hub.refresh();
  assert.equal(withClass(row, 'conversation-summary').length, 1);
  assert.equal(info.children[1].textContent, 'Summary restored');
  assert.equal(h.id('conversation-list').children[0], row);
  assert.equal(input.value, 'Keep this private draft');
  assert.equal(h.focused, input);
  assert.equal(open.getAttribute('aria-expanded'), 'true');
  assert.equal(withClass(row, 'message-form')[0].hidden, false);
  assert.equal(h.fetches.some(({ options }) => options.method !== 'GET'), false);
});

test('Unsafe-looking and long summaries remain literal bounded-display text, including after updates', async () => {
  const unsafe = '<img src=x onerror=alert(1)><script>window.injected=true</script> & <svg onload=alert(1)>';
  const h = await appHarness({ worlds: [worldWithConversation({ ...compactConversation, summary: unsafe })] });
  const row = h.id('conversation-list').children[0];
  const paragraph = withClass(row, 'conversation-summary')[0];
  assert.equal(paragraph.textContent, unsafe);
  assert.equal(paragraph.title, unsafe);
  assert.equal(paragraph.children.length, 0);
  assert.equal(descendants(row, (node) => ['IMG', 'SCRIPT', 'SVG'].includes(node.tagName)).length, 0);
  const long = `${unsafe} ${'Long plain-text summary. '.repeat(200)}`.trim();
  h.setResponder((path, options, normal) => path === '/api/worlds'
    ? reply({ items: [worldWithConversation({ ...compactConversation, summary: long })] }) : normal(path));
  await h.window.__hub.refresh();
  assert.equal(withClass(row, 'conversation-summary')[0], paragraph);
  assert.equal(paragraph.textContent, long);
  assert.equal(paragraph.title, long, 'The full text remains available when the display is clamped');
  assert.equal(paragraph.children.length, 0);
  assert.equal(h.window.injected, undefined);
});

test('Compact layout keeps independent card heights, readable conversation text and usable action targets', () => {
  const css = source('styles.css');
  assert.match(css, /\.world-grid\s*\{[^}]*align-items:\s*start\s*;/);
  assert.match(css, /\.world-card\s*\{[^}]*padding:\s*10px 12px\s*;/);
  assert.match(css, /\.world-toggle\s*\{[^}]*width:\s*32px\s*;[^}]*min-height:\s*32px\s*;/);
  assert.match(css, /\.world-toggle\[aria-expanded="true"\] \.world-chevron\s*\{[^}]*rotate\(180deg\)/);
  assert.match(css, /\.conversation-row\s*\{[^}]*padding:\s*8px 14px\s*;/);
  assert.match(css, /\.conversation-row \.conversation-title\s*\{[^}]*font-size:\s*16px\s*;/);
  assert.match(css, /\.conversation-row \.context-line\s*\{[^}]*font-size:\s*12px\s*;/);
  const summary = css.match(/\.conversation-summary\s*\{([^}]+)\}/)?.[1];
  assert.ok(summary);
  assert.match(summary, /-webkit-line-clamp:\s*2\s*;/);
  assert.match(summary, /-webkit-box-orient:\s*vertical\s*;/);
  assert.match(summary, /overflow:\s*hidden\s*;/);
  assert.match(summary, /overflow-wrap:\s*anywhere\s*;/);
  assert.match(summary, /max-height:\s*2\.8em\s*;/);
  assert.match(css, /\.row-actions\s*\{[^}]*gap:\s*8px\s*;[^}]*margin-top:\s*4px\s*;/);
  assert.match(css, /\.row-actions \.text-link\s*\{[^}]*min-height:\s*24px\s*;/);
  assert.match(css, /\.row-actions \.button\s*\{[^}]*min-width:\s*24px\s*;[^}]*min-height:\s*28px\s*;/);
  assert.match(css, /@media \(max-width:\s*560px\)[\s\S]*\.row-actions \.button, \.row-actions \.text-link\s*\{[^}]*min-height:\s*32px\s*;/);
});
