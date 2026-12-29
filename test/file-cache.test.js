const { after, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-cache-'));
process.env.CLAUDE_CONFIG_DIR = cfg;
global.fetch = async () => { throw new Error('offline'); };
const c = require('../lib/costs');

const MODEL = 'claude-sonnet-4-20250514';
const ts = (s) => `2026-01-01T10:00:${String(s).padStart(2, '0')}.000Z`;
const usage = (out) => ({ input_tokens: 10, output_tokens: out, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 });
const turn = (s, id, out, tools = []) => ({
  type: 'assistant', timestamp: ts(s), requestId: `req_${id}`,
  message: { id: `msg_${id}`, model: MODEL, usage: usage(out), content: tools.map((name) => ({ type: 'tool_use', name, input: {} })) },
});

const sessionLines = [
  { type: 'custom-title', customTitle: 'Growing session' },
  turn(1, 'a', 50, ['Read']),
  turn(2, 'a', 50, ['Grep']),
  turn(3, 'b', 80),
  { type: 'system', subtype: 'compact_boundary', timestamp: ts(4), compactMetadata: { trigger: 'auto', preTokens: 5000, postTokens: 500 } },
  turn(5, 'c', 20, ['Edit']),
  { type: 'assistant', timestamp: ts(6), message: { model: MODEL, usage: usage(5), content: [] } },
];
const agentLines = [turn(7, 'x', 1), turn(8, 'x', 40, ['Bash']), turn(9, 'y', 3)];
const text = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

function writeSession(project, id, sessionText, agentText) {
  const dir = path.join(cfg, 'projects', project);
  fs.mkdirSync(path.join(dir, id, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), sessionText);
  fs.writeFileSync(path.join(dir, id, 'subagents', 'agent-1.jsonl'), agentText);
  return { session: path.join(dir, `${id}.jsonl`), agent: path.join(dir, id, 'subagents', 'agent-1.jsonl') };
}

async function detail(id) {
  c.invalidateAllCache();
  const d = await c.getSessionDetailData(id);
  const a = await c.getAgentDetailData(id, 'agent-1');
  const { sessionId, projectPath, encodedProjectPath, ...rest } = d;
  return { session: rest, agent: a.messages };
}

describe('transcript file cache', () => {
  it('reads a file that grows in pieces, cut mid-line, the same as one full read', async () => {
    const full = { session: text(sessionLines), agent: text(agentLines) };
    writeSession('C--full', 'full', full.session, full.agent);
    const expected = await detail('full');

    const files = writeSession('C--grow', 'grow', '', '');
    for (const step of [0.13, 0.4, 0.41, 0.77, 1]) {
      for (const k of ['session', 'agent']) {
        const have = fs.statSync(files[k]).size;
        fs.appendFileSync(files[k], full[k].slice(have, Math.floor(full[k].length * step)));
      }
      await detail('grow');
    }
    assert.deepEqual(await detail('grow'), expected);
    assert.equal(expected.session.customTitle, 'Growing session');
    assert.deepEqual(expected.session.messages.find((m) => m.timestamp === ts(1)).tools, ['Read', 'Grep']);
    assert.ok(expected.session.messages.find((m) => m.timestamp === ts(5)).compaction);
    assert.deepEqual(expected.agent.map((m) => m.outputTokens), [40, 3]);
  });

  it('prices a compaction summary by its text, not by the context left after it', async () => {
    const summary = (content) => ({ type: 'user', isCompactSummary: true, timestamp: ts(4), message: { role: 'user', content } });
    const at = (lines) => [...sessionLines.slice(0, 5), ...lines, ...sessionLines.slice(5)];
    const compaction = async (id, lines) => {
      writeSession(`C--${id}`, id, text(at(lines)), '');
      return (await detail(id)).session.messages.find((m) => m.compaction).compaction;
    };
    const none = await compaction('nosummary', []);
    const asText = await compaction('summary', [summary('x'.repeat(250))]);
    const asBlocks = await compaction('blocks', [summary([{ type: 'text', text: 'x'.repeat(250) }])]);
    assert.equal(none.summaryTokens, null);
    assert.equal(asText.summaryTokens, 100);
    assert.equal(asBlocks.estCost, asText.estCost);
    assert.ok(asText.estCost > 0);
    const outputPrice = 15e-6;
    assert.ok(Math.abs(none.estCost - asText.estCost - 400 * outputPrice) < 1e-9);
  });

  it('prices 1-hour cache writes at twice the input price', async () => {
    const withWrite = (id, cacheCreation) => {
      const t = turn(1, id, 0);
      Object.assign(t.message.usage, { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000, ...cacheCreation });
      return t;
    };
    const costOf = async (id, t) => {
      writeSession(`C--${id}`, id, text([t]), '');
      return (await detail(id)).session.totalCost;
    };
    const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
    near(await costOf('w5m', withWrite('w5m', {})), 1000 * 3.75e-6);
    near(await costOf('w1h', withWrite('w1h', { cache_creation: { ephemeral_1h_input_tokens: 1000 } })), 1000 * 6e-6);
    near(await costOf('wmix', withWrite('wmix', { cache_creation: { ephemeral_1h_input_tokens: 400 } })), 600 * 3.75e-6 + 400 * 6e-6);
    near(await costOf('wbig', withWrite('wbig', { cache_creation: { ephemeral_1h_input_tokens: 5000 } })), 1000 * 6e-6);
  });

  it('marks a cache break, and not a first turn, a big read or a compaction', async () => {
    const at = (min, id, write, read, model = MODEL) => ({
      type: 'assistant', timestamp: `2026-01-01T${String(10 + Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}:00.000Z`, requestId: `req_${id}`,
      message: { id: `msg_${id}`, model, usage: { input_tokens: 0, output_tokens: 1, cache_creation_input_tokens: write, cache_read_input_tokens: read }, content: [] },
    });
    writeSession('C--breaks', 'breaks', text([
      at(0, 'first', 40_000, 0),
      at(1, 'bigread', 50_000, 40_000),
      at(2, 'normal', 1_000, 90_000),
      at(122, 'idle', 80_000, 12_000),
      { type: 'system', subtype: 'compact_boundary', timestamp: '2026-01-01T12:03:00.000Z', compactMetadata: { trigger: 'auto', preTokens: 92_000, postTokens: 30_000 } },
      at(124, 'compacted', 30_000, 10_000),
      at(125, 'model', 41_000, 0, 'claude-opus-4-20250514'),
    ]), text(agentLines));
    const { session } = await detail('breaks');
    const breaks = session.messages.filter((m) => m.cacheBreak).map((m) => m.cacheBreak);
    assert.deepEqual(breaks.map((b) => [b.idleMinutes, b.modelChanged, b.writeTokens]), [[120, false, 80_000], [1, true, 41_000]]);
    assert.equal(session.cacheBreaks.count, 2);
    assert.ok(Math.abs(session.cacheBreaks.totalCost - (80_000 * 3.75e-6 + 41_000 * 1.875e-5)) < 1e-9);
    assert.deepEqual(session.agentGroups.map((g) => [g.kind, g.runs]), [['agent', 1]]);
  });

  it('reads a file again from the start when it shrinks', async () => {
    const files = writeSession('C--shrink', 'shrink', text(sessionLines), text(agentLines));
    assert.equal((await detail('shrink')).session.messages.filter((m) => !m._subagent).length, 4);
    fs.writeFileSync(files.session, text(sessionLines.slice(0, 2)));
    assert.equal((await detail('shrink')).session.messages.filter((m) => !m._subagent).length, 1);
  });

  it('reads a file again from the start when another tool rewrites it', async () => {
    const outputs = async () => (await detail('rewrite')).session.messages.filter((m) => !m._subagent).map((m) => m.outputTokens);
    const files = writeSession('C--rewrite', 'rewrite', text([turn(1, 'a', 300)]), text(agentLines));
    assert.deepEqual(await outputs(), [300]);

    fs.writeFileSync(files.session, text([turn(1, 'a', 900)]));
    fs.utimesSync(files.session, new Date(), new Date(Date.now() + 5000));
    assert.deepEqual(await outputs(), [900], 'same size, new content');

    fs.writeFileSync(files.session, text([turn(1, 'z', 7), turn(2, 'b', 8), turn(3, 'c', 9)]));
    assert.deepEqual(await outputs(), [7, 8, 9], 'bigger, different content');
  });
});

after(() => fs.rmSync(cfg, { recursive: true, force: true }));
