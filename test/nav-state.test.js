const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const path = require('path');
const vm = require('vm');

const source = readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const region = /\/\/ #region URL_STATE\n([\s\S]*?)\/\/ #endregion/.exec(source)[1];

function page(store, search, { pane = false } = {}) {
  const top = {};
  const context = vm.createContext({
    window: { parent: pane ? {} : top, top, location: { search } },
    history: { replaceState() {} },
    sessionStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => (store[k] = v) },
    URLSearchParams,
    currentView: 'overview',
    currentProjectPath: null,
    currentProjectName: null,
    currentSessionId: null,
    currentAgentId: null,
  });
  vm.runInContext(region, context);
  return {
    state: () => context.getUrlState(),
    open(session) {
      Object.assign(context, { currentView: 'detail', currentSessionId: session });
      context.updateUrl();
    },
  };
}

describe('the place of the Cost tab', () => {
  it('comes back when the tab opens again with no query', () => {
    const store = {};
    page(store, '').open('s1');
    assert.equal(page(store, '').state().session, 's1');
  });

  it('does not change when a pane beside it shows the cost of a session', () => {
    const store = {};
    page(store, '?view=detail&session=s2', { pane: true }).open('s2');
    assert.equal(page(store, '').state().view, 'overview');
    page(store, '').open('s1');
    page(store, '?view=detail&session=s2', { pane: true }).open('s2');
    assert.equal(page(store, '').state().session, 's1');
  });
});
