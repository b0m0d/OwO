import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const start = app.indexOf('function pluginCard(');
const source = app.slice(start, app.indexOf('async function refreshPluginMarket(', start));
function render(plugin, response = {}) {
  let click;
  const card = { querySelector: () => ({ addEventListener: (_, run) => { click = run; } }) };
  const log = [];
  const ctx = {
    document: { createElement: () => card },
    esc: value => String(value ?? '').replaceAll('<', '&lt;'),
    api: async (_path, request) => { log.push(JSON.parse(request.body)); return response; },
    showToast: message => log.push(message),
    refreshPlugins: async () => log.push('refresh'),
    friendlyError: String,
  };
  vm.runInNewContext(source + '\npluginCard', ctx)(plugin);
  return { card, click, log };
}

test('plugin card distinguishes configured, connected and trust-blocked runtime', () => {
  const plugin = { id: 'kit', name: 'Kit', enabled: true, format: 'agent-plugins-1.0.0',
    runtime: { configured_servers: 2, connected_servers: ['kit/one'], active_hooks: 1 } };
  assert.match(render(plugin).card.innerHTML, /MCP 1\/2 · 活跃 hooks 1/);
  assert.match(render(plugin).card.innerHTML, /MCP 未全部连接/);
  assert.match(render({ ...plugin, runtime: { ...plugin.runtime, trust_blocked: true } }).card.innerHTML, /工作区未信任/);
  assert.match(render({ ...plugin, enabled: false }).card.innerHTML, /已禁用/);
});

test('plugin skills restart is explicit and state is refreshed after toggling', async () => {
  const {click, log} = render({id: 'kit', name: 'Kit', enabled: true}, {restart_required: true});
  await click();
  assert.deepEqual(log[0], { enabled: false });
  assert.match(log[1], /重启核心/);
  assert.equal(log[2], 'refresh');
});