# Recipes for `session --json` and `agent --json`

Read this when no command answers the question: cost per day, per compaction segment, or two sessions side by side. Save the JSON to a file and let a script read it. A long session is over 1 MB, so do not print it.

```bash
<cli> session <id> --json > session.json
node day.js session.json
```

## Fields

A session has `totalCost`, `messages`, `compactions`, `cacheBreaks`, `agentGroups` and `workflows`. An agent has `totalCost`, `messages` and `cacheBreaks`.

Each item of `messages` is one turn, in time order:

| Field | Meaning |
|---|---|
| `timestamp` | UTC. Convert to local time before you group by day |
| `index` | The `#` the CLI and the dashboard show |
| `model`, `cost`, `tools` | `cost` is in USD |
| `inputTokens`, `cacheCreationTokens`, `cacheReadTokens` | Their sum is the context size of the turn |
| `cacheCreation1hTokens` | The part of `cacheCreationTokens` written with the 1-hour lifetime, at a higher price |
| `_subagent` | Set when the item is a whole subagent run, dated at its start: `agentId`, `agentType`, `skill`, `description`, `messageCount`, `workflowId` |
| `compaction` | Set on the first turn after a compaction: `trigger`, `preTokens`, `postTokens`, `estCost`, `rewarmCost` |
| `cacheBreak` | Set when the turn wrote old context to the cache again: `idleMinutes`, `modelChanged`, `writeTokens`, `writeCost` |

## What is in the total

- `totalCost` is the sum of `cost` over `messages`, subagents included.
- `compaction.estCost` (the summary call) is an estimate and is **not** in the total. Name it apart.
- `compaction.rewarmCost` and `cacheBreak.writeCost` are already in the `cost` of their turn. Do not add them again.
- A subagent item is a sum over many turns. Leave it out of counts of turns and of context sizes.

## Cost per day

```js
const s = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8'));
const days = {};
for (const m of s.messages) {
  const day = new Date(m.timestamp).toLocaleDateString('sv');
  const d = (days[day] ??= { cost: 0, subagents: 0, turns: 0, compactions: 0 });
  d.cost += m.cost;
  if (m._subagent) d.subagents += m.cost;
  else d.turns++;
  if (m.compaction) d.compactions++;
}
console.table(days);
```

## Cost per compaction segment

A segment runs from one compaction to the next. This prints the 5 costliest.

```js
const s = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8'));
const segments = [];
for (const m of s.messages) {
  if (!segments.length || m.compaction) segments.push({ from: m.index, start: m.timestamp, cost: 0, turns: 0 });
  const seg = segments.at(-1);
  seg.cost += m.cost;
  if (!m._subagent) seg.turns++;
}
console.log(segments.length, 'segments');
console.table(segments.sort((a, b) => b.cost - a.cost).slice(0, 5));
```

## Two sessions side by side

Compare cost per turn and shares, not only totals: the sessions can differ in length.

```js
const fs = require('fs');
const rows = {};
for (const file of process.argv.slice(2)) {
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  const turns = s.messages.filter((m) => !m._subagent);
  const main = turns.reduce((a, m) => a + m.cost, 0);
  rows[s.customTitle || s.sessionId] = {
    total: s.totalCost,
    turns: turns.length,
    mainPerTurn: main / turns.length,
    subagentShare: 1 - main / s.totalCost,
    rewarmShare: s.compactions.rewarmCost / s.totalCost,
    cacheBreaks: s.cacheBreaks.count,
  };
}
console.table(rows);
```
