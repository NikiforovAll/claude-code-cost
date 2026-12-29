'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { probeUsage, normalizeUsage } = require('./usage-probe');

// #region CLI_ARGS

function getArg(name) {
  const eqIdx = process.argv.findIndex(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (eqIdx === -1) return null;
  const arg = process.argv[eqIdx];
  if (arg.includes('=')) return arg.split('=').slice(1).join('=');
  return process.argv[eqIdx + 1] || null;
}

const claudeDirArg = getArg('dir') || process.env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_DIR;
const DEFAULT_CLAUDE_DIR = path.join(os.homedir(), '.claude');
const CLAUDE_DIR = claudeDirArg ? claudeDirArg.replace(/^~/, os.homedir()) : DEFAULT_CLAUDE_DIR;

const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
// XDG-style location some builds used for the default profile only. A custom
// CLAUDE_CONFIG_DIR holds everything itself, so scanning it there would leak
// the home profile's sessions into the custom one.
const ALT_PROJECTS_DIR = path.resolve(CLAUDE_DIR) === path.resolve(DEFAULT_CLAUDE_DIR)
  ? path.join(os.homedir(), '.config', 'claude', 'projects')
  : null;

function getProjectsDirs() {
  const dirs = [];
  if (fs.existsSync(PROJECTS_DIR)) dirs.push(PROJECTS_DIR);
  if (ALT_PROJECTS_DIR && fs.existsSync(ALT_PROJECTS_DIR)) dirs.push(ALT_PROJECTS_DIR);
  return dirs;
}

// #endregion

// #region PRICING

const LITELLM_PRICING_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

const PROVIDER_PREFIXES = ['anthropic/', 'claude-3-5-', 'claude-3-', 'claude-'];
const TIERED_THRESHOLD = 200_000;
const PRICING_REFRESH_MS = 6 * 60 * 60 * 1000;

let cachedPricing = null;
let pricingFetchedAt = 0;

const OFFLINE_PRICING = {
  'anthropic/claude-sonnet-4-20250514': {
    input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5,
    cache_creation_input_token_cost: 3.75e-6, cache_read_input_token_cost: 3e-7,
    input_cost_per_token_above_200k_tokens: 6e-6, output_cost_per_token_above_200k_tokens: 2.25e-5,
    cache_creation_input_token_cost_above_200k_tokens: 7.5e-6, cache_read_input_token_cost_above_200k_tokens: 6e-7,
  },
  'anthropic/claude-opus-4-20250514': {
    input_cost_per_token: 1.5e-5, output_cost_per_token: 7.5e-5,
    cache_creation_input_token_cost: 1.875e-5, cache_read_input_token_cost: 1.5e-6,
    input_cost_per_token_above_200k_tokens: 3e-5, output_cost_per_token_above_200k_tokens: 1.125e-4,
    cache_creation_input_token_cost_above_200k_tokens: 3.75e-5, cache_read_input_token_cost_above_200k_tokens: 3e-6,
    provider_specific_entry: { fast: 6.0 },
  },
  'anthropic/claude-haiku-4-5-20251001': {
    input_cost_per_token: 8e-7, output_cost_per_token: 4e-6,
    cache_creation_input_token_cost: 1e-6, cache_read_input_token_cost: 8e-8,
    input_cost_per_token_above_200k_tokens: 1.6e-6, output_cost_per_token_above_200k_tokens: 6e-6,
    cache_creation_input_token_cost_above_200k_tokens: 2e-6, cache_read_input_token_cost_above_200k_tokens: 1.6e-7,
  },
  'anthropic/claude-3-5-sonnet-20241022': {
    input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5,
    cache_creation_input_token_cost: 3.75e-6, cache_read_input_token_cost: 3e-7,
  },
  'anthropic/claude-3-5-haiku-20241022': {
    input_cost_per_token: 8e-7, output_cost_per_token: 4e-6,
    cache_creation_input_token_cost: 1e-6, cache_read_input_token_cost: 8e-8,
  },
};

async function fetchPricing() {
  const now = Date.now();
  if (cachedPricing && (now - pricingFetchedAt) < PRICING_REFRESH_MS) return cachedPricing;

  try {
    console.log('[Pricing] Fetching from LiteLLM...');
    const resp = await fetch(LITELLM_PRICING_URL);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const pricing = new Map();
    for (const [name, info] of Object.entries(data)) {
      if (typeof info !== 'object' || info == null) continue;
      if (info.input_cost_per_token != null || info.output_cost_per_token != null) {
        pricing.set(name, info);
      }
    }
    cachedPricing = pricing;
    pricingFetchedAt = now;
    console.log(`[Pricing] Loaded ${pricing.size} models`);
    return pricing;
  } catch (err) {
    console.warn('[Pricing] Fetch failed, using offline fallback:', err.message);
    if (!cachedPricing) {
      cachedPricing = new Map(Object.entries(OFFLINE_PRICING));
      pricingFetchedAt = now;
    }
    return cachedPricing;
  }
}

// A miss on the exact and prefixed names falls to a scan of every LiteLLM model, run once per turn
// of that model, so the answer is memoized for each pricing table.
const pricingMemo = new WeakMap();

function getModelPricing(pricing, modelName) {
  if (!modelName) return null;
  if (!pricingMemo.has(pricing)) pricingMemo.set(pricing, new Map());
  const memo = pricingMemo.get(pricing);
  if (!memo.has(modelName)) memo.set(modelName, lookupModelPricing(pricing, modelName));
  return memo.get(modelName);
}

function lookupModelPricing(pricing, modelName) {
  // Exact match
  const direct = pricing.get(modelName);
  if (direct) return direct;

  // Try with provider prefixes
  for (const prefix of PROVIDER_PREFIXES) {
    const candidate = pricing.get(`${prefix}${modelName}`);
    if (candidate) return candidate;
  }

  // Fuzzy lowercase match
  const lower = modelName.toLowerCase();
  for (const [key, value] of pricing) {
    const cmp = key.toLowerCase();
    if (cmp.includes(lower) || lower.includes(cmp)) return value;
  }

  return null;
}

function calculateTieredCost(totalTokens, basePrice, tieredPrice, threshold = TIERED_THRESHOLD) {
  if (!totalTokens || totalTokens <= 0) return 0;
  if (totalTokens > threshold && tieredPrice != null) {
    const below = Math.min(totalTokens, threshold);
    const above = Math.max(0, totalTokens - threshold);
    let cost = above * tieredPrice;
    if (basePrice != null) cost += below * basePrice;
    return cost;
  }
  if (basePrice != null) return totalTokens * basePrice;
  return 0;
}

// Main sessions write cache with a 1-hour lifetime, billed at twice the input price; the plain
// cache-creation price is for the 5-minute one. The bundled table and some models have no 1-hour price.
function cacheWrite1hPrices(mp) {
  const twice = (price) => (price == null ? undefined : price * 2);
  return {
    base: mp.cache_creation_input_token_cost_above_1hr ?? twice(mp.input_cost_per_token) ?? mp.cache_creation_input_token_cost,
    tiered: mp.cache_creation_input_token_cost_above_1hr_above_200k_tokens ?? twice(mp.input_cost_per_token_above_200k_tokens),
  };
}

function calculateCostParts(tokens, modelPricing) {
  const write1h = tokens.cache_creation_1h_tokens || 0;
  const price1h = cacheWrite1hPrices(modelPricing);
  return {
    input: calculateTieredCost(
      tokens.input_tokens, modelPricing.input_cost_per_token,
      modelPricing.input_cost_per_token_above_200k_tokens),
    output: calculateTieredCost(
      tokens.output_tokens, modelPricing.output_cost_per_token,
      modelPricing.output_cost_per_token_above_200k_tokens),
    cacheCreation: calculateTieredCost(
      tokens.cache_creation_input_tokens - write1h, modelPricing.cache_creation_input_token_cost,
      modelPricing.cache_creation_input_token_cost_above_200k_tokens)
      + calculateTieredCost(write1h, price1h.base, price1h.tiered),
    cacheRead: calculateTieredCost(
      tokens.cache_read_input_tokens, modelPricing.cache_read_input_token_cost,
      modelPricing.cache_read_input_token_cost_above_200k_tokens),
  };
}

function sumParts(p) {
  return p.input + p.output + p.cacheCreation + p.cacheRead;
}

function calculateCost(tokens, modelPricing) {
  return sumParts(calculateCostParts(tokens, modelPricing));
}

function calculateCostForModel(tokens, modelName, pricing, speed) {
  const mp = getModelPricing(pricing, modelName);
  if (!mp) return 0;
  const baseCost = calculateCost(tokens, mp);
  const multiplier = speed === 'fast' ? (mp.provider_specific_entry?.fast ?? 1) : 1;
  return baseCost * multiplier;
}

// #endregion

// #region JSONL_PARSING

const READ_CHUNK = 1 << 20;

function parseJsonLine(bytes) {
  try {
    const parsed = JSON.parse(bytes.toString('utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// Calls onParsed for each JSON line that ends in [start, size) and returns the offset after the
// last one consumed. A line still being written has no newline yet, so it waits for the next read;
// a last line without one is taken only when it already parses.
async function readJsonLinesFrom(filePath, start, size, onParsed) {
  const fh = await fs.promises.open(filePath, 'r');
  const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, size - start));
  let pos = start;
  let tail = null;
  try {
    while (pos < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      let from = 0;
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
        const part = chunk.subarray(from, nl);
        const parsed = parseJsonLine(tail ? Buffer.concat([tail, part]) : part);
        tail = null;
        if (parsed) onParsed(parsed);
        from = nl + 1;
      }
      if (from < bytesRead) tail = Buffer.concat(tail ? [tail, chunk.subarray(from)] : [chunk.subarray(from)]);
    }
  } finally {
    await fh.close();
  }
  if (!tail) return pos;
  const last = parseJsonLine(tail);
  if (!last) return pos - tail.length;
  onParsed(last);
  return pos;
}

function joinTools(a, b) {
  return a && b ? a.concat(b) : a || b;
}

function indexByHash(f) {
  return new Map(f.turns.filter((t) => t.hash).map((t) => [t.hash, t]));
}

// Parsed facts per transcript, kept for the server's lifetime. A transcript only grows, so an entry
// whose file has the same size and mtime is current, and a grown file is read from where the last
// read stopped. Facts hold token counts, not cost, so a pricing refresh needs no re-read.
const fileCache = new Map();
const fileReads = new Map();

// JSON.parse makes a new string for every model and tool name; one copy each is enough.
const interned = new Map();
function intern(s) {
  if (typeof s !== 'string') return s;
  const hit = interned.get(s);
  if (hit !== undefined) return hit;
  interned.set(s, s);
  return s;
}

// Only what the turn needs: `parsed` also holds the turn's content blocks.
function turnFacts(parsed) {
  const u = parsed.message.usage;
  const cw = u.cache_creation_input_tokens || 0;
  return {
    ts: parsed.timestamp,
    model: intern(parsed.message.model) || null,
    speed: intern(u.speed) || 'standard',
    costUSD: parsed.costUSD ?? null,
    in: u.input_tokens || 0,
    out: u.output_tokens || 0,
    cw,
    cw1h: Math.min(u.cache_creation?.ephemeral_1h_input_tokens || 0, cw),
    cr: u.cache_read_input_tokens || 0,
  };
}

function hasUsage(parsed) {
  return (parsed.message?.usage?.input_tokens || parsed.message?.usage?.input_tokens === 0) && !!parsed.timestamp;
}

function internTools(content) {
  const tools = extractTools(content);
  return tools?.map(intern) ?? null;
}

const sessionParser = {
  init: () => ({ customTitle: null, firstPrompt: '', turns: [], skillAgents: {}, skillCalls: {}, pending: null }),
  line(f, byHash, parsed) {
    noteSkillAgent(parsed, f.skillCalls, f.skillAgents);
    if (parsed.type === 'custom-title' && parsed.customTitle) {
      f.customTitle = parsed.customTitle;
      return;
    }
    if (parsed.type === 'system' && parsed.subtype === 'compact_boundary' && parsed.timestamp) {
      f.pending = compactionFacts(parsed);
      return;
    }
    if (parsed.isCompactSummary && f.pending) {
      f.pending.summaryTokens = summaryTokens(parsed.message?.content);
      return;
    }
    if (!hasUsage(parsed)) return;
    const hash = createDedupeHash(parsed);
    const tools = internTools(parsed.message?.content);
    const prev = hash && byHash.get(hash);
    if (prev) {
      // Streaming writes one JSONL line per content block of the same API message. Usage is
      // identical on every line (deduped), but each line carries different tool_use blocks,
      // so tools must be unioned across duplicates or most calls are lost.
      prev.tools = joinTools(prev.tools, tools);
      return;
    }
    const turn = { ...turnFacts(parsed), hash, tools, compaction: f.pending };
    f.pending = null;
    f.turns.push(turn);
    if (hash) byHash.set(hash, turn);
    if (!f.firstPrompt && parsed.type === 'human' && parsed.message?.content) {
      const content = Array.isArray(parsed.message.content)
        ? parsed.message.content.map(c => c.text || '').join(' ')
        : (typeof parsed.message.content === 'string' ? parsed.message.content : '');
      if (content.trim()) f.firstPrompt = content.trim().slice(0, 120);
    }
  },
};

const agentParser = {
  init: () => ({ turns: [], unhashed: [] }),
  line(f, byHash, parsed) {
    if (!hasUsage(parsed)) return;
    const hash = createDedupeHash(parsed);
    const turn = { ...turnFacts(parsed), hash, tools: internTools(parsed.message?.content) };
    if (!hash) {
      f.unhashed.push(turn);
      return;
    }
    const prev = byHash.get(hash);
    if (!prev) {
      byHash.set(hash, turn);
      f.turns.push(turn);
      return;
    }
    const tools = joinTools(prev.tools, turn.tools);
    if (turn.out > prev.out) Object.assign(prev, turn);
    prev.tools = tools;
  },
};

function statFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

const EDGE_BYTES = 64;

async function readEdges(filePath, offset) {
  const n = Math.min(EDGE_BYTES, offset);
  const head = Buffer.alloc(n);
  const tail = Buffer.alloc(n);
  const fh = await fs.promises.open(filePath, 'r');
  try {
    await fh.read(head, 0, n, 0);
    await fh.read(tail, 0, n, offset - n);
  } finally {
    await fh.close();
  }
  return head.toString('latin1') + tail.toString('latin1');
}

async function readFacts(filePath, parser) {
  const st = statFile(filePath);
  if (!st) {
    fileCache.delete(filePath);
    return parser.init();
  }
  let entry = fileCache.get(filePath);
  if (entry && entry.size === st.size && entry.mtimeMs === st.mtimeMs) return entry.facts;
  if (fileReads.has(filePath)) return fileReads.get(filePath);
  const fresh = () => ({ size: 0, mtimeMs: 0, offset: 0, edges: '', facts: parser.init() });
  // An appended file only grows, so a new mtime at the same size, a smaller size, or changed bytes
  // around the old offset mean another tool rewrote it. The edge check is a cheap sample, not a
  // full hash: a rewrite that keeps both edges is missed until the process restarts.
  if (!entry || st.size <= entry.offset || st.size === entry.size) entry = fresh();
  const read = (async () => {
    if (entry.offset && entry.edges !== (await readEdges(filePath, entry.offset))) entry = fresh();
    const byHash = indexByHash(entry.facts);
    entry.offset = await readJsonLinesFrom(filePath, entry.offset, st.size, (parsed) => {
      parser.line(entry.facts, byHash, parsed);
    });
    entry.size = st.size;
    entry.mtimeMs = st.mtimeMs;
    entry.edges = entry.offset ? await readEdges(filePath, entry.offset) : '';
    fileCache.set(filePath, entry);
    return entry.facts;
  })();
  fileReads.set(filePath, read);
  try {
    return await read;
  } catch (err) {
    // The facts may hold part of the read while the offset does not, so start over next time.
    fileCache.delete(filePath);
    throw err;
  } finally {
    fileReads.delete(filePath);
  }
}

function usageOf(msg) {
  return {
    input_tokens: msg.inputTokens,
    output_tokens: msg.outputTokens,
    cache_creation_input_tokens: msg.cacheCreationTokens,
    cache_creation_1h_tokens: msg.cacheCreation1hTokens,
    cache_read_input_tokens: msg.cacheReadTokens,
  };
}

function turnCost(t, msg, pricing) {
  // Auto mode: use costUSD if present, otherwise calculate
  if (t.costUSD != null) return t.costUSD;
  if (!t.model) return 0;
  return calculateCostForModel(usageOf(msg), t.model, pricing, t.speed);
}

function turnMessage(t, pricing) {
  const msg = {
    timestamp: t.ts,
    model: t.model || 'unknown',
    cost: 0,
    inputTokens: t.in,
    outputTokens: t.out,
    cacheCreationTokens: t.cw,
    cacheCreation1hTokens: t.cw1h,
    cacheReadTokens: t.cr,
    speed: t.speed,
    tools: t.tools,
  };
  msg.cost = turnCost(t, msg, pricing);
  return msg;
}


function createDedupeHash(data) {
  const mid = data.message?.id;
  const rid = data.requestId;
  if (!mid || !rid) return null;
  return `${mid}:${rid}`;
}

function extractTools(content) {
  if (!Array.isArray(content)) return null;
  const tools = content
    .filter(c => c.type === 'tool_use' && c.name)
    .map(c => c.name);
  return tools.length > 0 ? tools : null;
}


// The summarization call behind a compact_boundary is not logged with usage, so its cost is an
// estimate: the whole pre-compaction context read from cache, and the logged summary text written
// out. postTokens also counts the kept messages, which the call does not write, so it stands in only
// when the transcript has no summary text.
function estimateCompactionCost(meta, model, pricing) {
  return calculateCostForModel(
    { output_tokens: meta.summaryTokens ?? meta.postTokens, cache_read_input_tokens: meta.preTokens },
    model, pricing);
}

// Measured on 13 summary calls whose real usage Claude Code left in precompact.json.
const SUMMARY_CHARS_PER_TOKEN = 2.5;

function summaryTokens(content) {
  const text = Array.isArray(content) ? content.map((b) => b.text || '').join('') : content;
  return typeof text === 'string' && text ? Math.round(text.length / SUMMARY_CHARS_PER_TOKEN) : null;
}

function compactionFacts(parsed) {
  const meta = parsed.compactMetadata || {};
  const preTokens = meta.preTokens || 0;
  const postTokens = meta.postTokens || 0;
  return {
    timestamp: parsed.timestamp,
    trigger: meta.trigger || 'unknown',
    preTokens,
    postTokens,
    droppedTokens: Math.max(0, preTokens - postTokens),
    summaryTokens: null,
    durationMs: meta.durationMs || 0,
  };
}

function cacheWriteCost(msg, pricing) {
  if (!isRealModel(msg.model)) return null;
  const { cacheCreationTokens, cacheCreation1hTokens } = msg;
  return calculateCostForModel(usageOf({ cacheCreationTokens, cacheCreation1hTokens }), msg.model, pricing, msg.speed);
}

const CACHE_BREAK_MIN_TOKENS = 20_000;

// A cache break is a turn that wrote again context the cache already held: the cache expired or its
// prefix changed. The write is most of the turn's context, and less than half of the last turn's
// context was read back; without that second test a big file read early in a session or a subagent
// looks the same. A compaction always rewrites the cache, so its turn is not a break.
function markCacheBreaks(msgs, pricing) {
  let prev = null;
  for (const m of msgs) {
    if (m._subagent) continue;
    const context = m.inputTokens + m.cacheCreationTokens + m.cacheReadTokens;
    if (!context) continue;
    if (prev && !m.compaction
      && m.cacheCreationTokens >= CACHE_BREAK_MIN_TOKENS
      && m.cacheCreationTokens * 2 >= context
      && m.cacheReadTokens * 2 < prev.context) {
      m.cacheBreak = {
        idleMinutes: Math.round((Date.parse(m.timestamp) - Date.parse(prev.timestamp)) / 60_000),
        modelChanged: m.model !== prev.model,
        writeTokens: m.cacheCreationTokens,
        writeCost: cacheWriteCost(m, pricing),
      };
    }
    prev = { context, timestamp: m.timestamp, model: m.model };
  }
  return msgs;
}

function summarizeCacheBreaks(msgs) {
  const sum = { count: 0, totalCost: 0, writeTokens: 0 };
  for (const { cacheBreak: b } of msgs) {
    if (!b) continue;
    sum.count++;
    sum.totalCost += b.writeCost || 0;
    sum.writeTokens += b.writeTokens;
  }
  return sum;
}

// The first turn after a boundary rebuilds the prompt cache from the summary, so its cache
// creation is spend the compaction caused. It is already in the session total; the record only
// attributes it. Models without pricing get null, not a zero that reads as "free".
function priceCompaction(facts, msg, pricing) {
  return {
    ...facts,
    estCost: isRealModel(msg.model) ? estimateCompactionCost(facts, msg.model, pricing) : null,
    rewarmTokens: msg.cacheCreationTokens,
    rewarmCost: cacheWriteCost(msg, pricing),
  };
}

// #endregion

// #region DATA_AGGREGATION

const CACHE_TTL = 30_000;

// Custom from/to windows make the key space unbounded, so the cache is capped, which would
// otherwise grow for the process lifetime. A Map keeps insertion order, so the oldest write is
// always the first key — no sort, no key array.
const MAX_CACHE_ENTRIES = 50;
const dataCache = new Map();

// undefined means "no usable entry": every cached payload is an object or an array, so it can
// never collide with a real one. A stale hit is dropped here rather than left resident until the
// cap pushes it out — detail_<id> entries carry a whole message array.
function getCache(key) {
  const hit = dataCache.get(key);
  if (!hit) return undefined;
  if ((Date.now() - hit.ts) >= CACHE_TTL) {
    dataCache.delete(key);
    return undefined;
  }
  return hit.data;
}

function setCache(key, data) {
  // Re-inserting moves an existing key to the back, so a rewrite resets its eviction priority.
  dataCache.delete(key);
  dataCache.set(key, { data, ts: Date.now() });
  while (dataCache.size > MAX_CACHE_ENTRIES) {
    dataCache.delete(dataCache.keys().next().value);
  }
}

function invalidateAllCache() {
  dataCache.clear();
}

function localDateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function localHourStr(d) {
  return `${localDateStr(d)}T${String(d.getHours()).padStart(2, '0')}`;
}

// Cost is bucketed by one of these; the key doubles as the aggregation key and the wire label.
// An hour key extends the day key (YYYY-MM-DD -> YYYY-MM-DDTHH), so a startsWith test on a day
// string matches either granularity.
const BUCKETS = {
  day: {
    key: localDateStr,
    floor: (d) => d.setHours(0, 0, 0, 0),
    next: (d) => d.setDate(d.getDate() + 1),
  },
  hour: {
    key: localHourStr,
    floor: (d) => d.setMinutes(0, 0, 0),
    next: (d) => d.setHours(d.getHours() + 1),
  },
};

// A one-day window collapses the daily chart into a single bar, so those ranges bucket by hour.
function rangeBucket(range) {
  if (isCustomRange(range)) return range.from === range.to ? 'hour' : 'day';
  return range === 'today' || range === '24h' || range === 1 ? 'hour' : 'day';
}

// Non-real (synthetic) models group under 'other' so the series still sums to the true
// bucket total, unlike modelDistribution which drops them entirely.
function addBucketModelCost(acc, key, model, cost) {
  const mk = isRealModel(model) ? model : 'other';
  acc[key] ||= {};
  acc[key][mk] = (acc[key][mk] || 0) + cost;
}

// Gap-filled so empty buckets stay visible in the chart. The bucket total is derived from
// the per-model map, so the two can never disagree.
function buildCostSeries(modelCostsByBucket, start, end, bucket) {
  const b = BUCKETS[bucket];
  const points = [];
  if (Object.keys(modelCostsByBucket).length === 0) return points;
  const d = new Date(start);
  b.floor(d);
  for (; d <= end; b.next(d)) {
    const k = b.key(d);
    const byModel = modelCostsByBucket[k] || {};
    points.push({ key: k, cost: Object.values(byModel).reduce((s, v) => s + v, 0), byModel });
  }
  return points;
}

function buildModelDistribution(modelCosts) {
  return Object.entries(modelCosts)
    .filter(([model, cost]) => cost > 0 && isRealModel(model))
    .map(([model, cost]) => ({ model, cost }))
    .sort((a, b) => b.cost - a.cost);
}

// onlyKey narrows the scan to encoded project dirs, comma-separated: a repo and its linked
// worktrees are separate dirs. The dir name *is* the key, so this skips the per-project readdir
// and per-file statSync for everything else.
function scanProjectDirs(cutoffDate, onlyKey) {
  const projects = new Map();
  const cutoffMs = cutoffDate ? cutoffDate.getTime() : 0;
  const only = onlyKey ? new Set(onlyKey.split(',')) : null;
  for (const baseDir of getProjectsDirs()) {
    try {
      const entries = fs.readdirSync(baseDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (only && !only.has(entry.name)) continue;
        const projDir = path.join(baseDir, entry.name);
        const files = [];
        try {
          for (const f of fs.readdirSync(projDir)) {
            if (!f.endsWith('.jsonl')) continue;
            const filePath = path.join(projDir, f);
            // Skip files not modified since cutoff date
            if (cutoffMs) {
              try {
                const mtime = fs.statSync(filePath).mtimeMs;
                if (mtime < cutoffMs) continue;
              } catch { continue; }
            }
            files.push(filePath);
          }
        } catch { /* ignore */ }
        if (files.length > 0) {
          const key = entry.name;
          if (!projects.has(key)) {
            projects.set(key, { encodedPath: key, dir: projDir, files });
          } else {
            projects.get(key).files.push(...files);
          }
        }
      }
    } catch { /* dir doesn't exist */ }
  }
  return projects;
}

function decodeProjectPath(encoded) {
  try {
    // Claude encodes paths as: C--Users-name-dev-project
    // "C--" = drive prefix, then "-" separates path segments
    // But hyphens in actual folder names also become "-" (ambiguous)
    // Strategy: strip known prefixes to reveal project name
    let name = encoded;
    // Strip drive + common base paths: C--Users-username-dev- or similar
    name = name.replace(/^[A-Z]--[^-]+-[^-]+-(dev|src|repos|projects|work|code)-/, '');
    // Strip C--Users-username--config- or C--Users-username--claude- patterns
    name = name.replace(/^[A-Z]--[^-]+-[^-]+--([^-]+)-/, '$1/');
    // Strip C--Users-username- if still there
    name = name.replace(/^[A-Z]--[^-]+-[^-]+-/, '');
    return name || encoded;
  } catch { return encoded; }
}

// The folder name is lossy (separators and hyphens both become "-"), so the cwd a transcript
// records names the project; the decode is the fallback for folders with no cwd line.
const CWD_RE = /"cwd":"((?:[^"\\]|\\.)*)"/;
const projectNames = new Map();

function readCwd(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = buf.toString('utf-8', 0, n).match(CWD_RE);
    return m ? JSON.parse(`"${m[1]}"`) : null;
  } catch { return null; } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function projectName(encodedPath, files) {
  if (projectNames.has(encodedPath)) return projectNames.get(encodedPath);
  const cwd = files.slice(0, 3).map(readCwd).find(Boolean);
  if (!cwd) return decodeProjectPath(encodedPath);
  const name = cwd.split(/[\\/]/).filter(Boolean).pop() || decodeProjectPath(encodedPath);
  projectNames.set(encodedPath, name);
  return name;
}

function getSessionIdFromFile(filePath) {
  return path.basename(filePath, '.jsonl');
}

function readdirSafe(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

// Agents sit at subagents/agent-*.jsonl, but a Workflow run nests its own under
// subagents/workflows/<wfId>/ — and a workflow that starts a workflow nests deeper still, so walk
// rather than hard-code the depth. Descending only into a listed entry also keeps the common
// no-workflow session at one readdir.
function collectAgents(dir, workflowId, out) {
  for (const e of readdirSafe(dir)) {
    if (e.isDirectory()) {
      if (e.name !== 'workflows') continue;
      const runsDir = path.join(dir, e.name);
      for (const run of readdirSafe(runsDir)) {
        if (run.isDirectory()) collectAgents(path.join(runsDir, run.name), run.name, out);
      }
      continue;
    }
    // A workflow run also drops its journal.jsonl next to the agents; only `agent-*.jsonl` is a
    // transcript, and counting the journal inflated the run's agent count by one and stretched its
    // span, since a file with no priced turns falls back to the session's own start time.
    if (!e.name.startsWith('agent-') || !e.name.endsWith('.jsonl')) continue;
    const agentId = e.name.replace('.jsonl', '');
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, `${agentId}.meta.json`), 'utf-8')); } catch { /* no meta */ }
    out.push({
      agentId,
      filePath: path.join(dir, e.name),
      agentType: meta.agentType || 'unknown',
      description: meta.description || '',
      workflowId,
    });
  }
}

function scanSubagentDir(sessionDir) {
  const result = [];
  collectAgents(path.join(sessionDir, 'subagents'), null, result);
  return result;
}

// The run's script is saved as <name>-<wfId>.js under a session dir keyed by the workflow's cwd,
// which need not be the project the session file lives in — so the session's own project dir is
// only the likely home, and a miss falls back to sweeping the rest.
function findWorkflowNames(sessionId, wantedIds, likelyProjectDir) {
  const names = new Map();
  const wanted = new Set(wantedIds);
  const scan = (projectDir) => {
    for (const f of readdirSafe(path.join(projectDir, sessionId, 'workflows', 'scripts'))) {
      const m = f.name.match(/^(.*)-(wf_.+)\.js$/);
      if (m && wanted.has(m[2])) names.set(m[2], m[1]);
    }
    return names.size === wanted.size;
  };
  for (const baseDir of getProjectsDirs()) {
    if (scan(path.join(baseDir, likelyProjectDir))) return names;
  }
  for (const baseDir of getProjectsDirs()) {
    for (const e of readdirSafe(baseDir)) {
      if (e.isDirectory() && e.name !== likelyProjectDir && scan(path.join(baseDir, e.name))) return names;
    }
  }
  return names;
}

// `<synthetic>` and friends are Claude Code bookkeeping entries, not models the user chose.
function isRealModel(model) {
  return !!model && !model.startsWith('<');
}

function mostFrequentModel(counts) {
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'unknown';
}

// An agent log writes one line per streamed content block, each carrying the usage as it stood
// then, so a turn's first line can report one output token and its last the whole reply: the
// turn is the largest usage logged for its (message.id, requestId). The session log repeats the
// final usage on every line, which is why first-wins reads the same there.
// Session and project loads read every agent log for its totals alone, so tools are opt-in.
async function readAgentTurns(filePath, pricing, { withTools = false } = {}) {
  const f = await readFacts(filePath, agentParser);
  return f.turns.concat(f.unhashed).map((t) => {
    const msg = turnMessage(t, pricing);
    if (!withTools) msg.tools = null;
    return msg;
  });
}

const SKILL_TEXT_MAX = 200;

// Claude Code cuts a forked skill's description in its .meta.json. The parent's Skill call holds
// the full args, and the call's result names the agent it started.
function noteSkillAgent(parsed, calls, texts) {
  const content = parsed.message?.content;
  if (!Array.isArray(content)) return;
  if (parsed.type === 'assistant') {
    for (const b of content) {
      if (b.type === 'tool_use' && b.name === 'Skill' && b.input?.skill) {
        const text = `/${b.input.skill} ${b.input.args || ''}`.replace(/\s+/g, ' ').trim();
        calls[b.id] = { skill: b.input.skill, text: text.length > SKILL_TEXT_MAX ? `${text.slice(0, SKILL_TEXT_MAX - 1)}…` : text };
      }
    }
    return;
  }
  const agentId = parsed.toolUseResult?.agentId;
  if (!agentId) return;
  const id = content.find(b => b.type === 'tool_result')?.tool_use_id;
  if (!id || !Object.hasOwn(calls, id)) return;
  texts[`agent-${agentId}`] = calls[id];
  delete calls[id];
}

async function loadSubagentData(subagentInfos, pricing) {
  return Promise.all(subagentInfos.map(async (info) => {
    const agent = {
      agentId: info.agentId,
      agentType: info.agentType,
      description: info.description,
      workflowId: info.workflowId || null,
      totalCost: 0,
      inputTokens: 0, outputTokens: 0,
      cacheCreationTokens: 0, cacheReadTokens: 0,
      messageCount: 0,
      models: new Set(),
      firstTimestamp: null,
      lastTimestamp: null,
    };
    const turns = await readAgentTurns(info.filePath, pricing);
    Object.assign(agent, summarizeMessages(turns));
    for (const t of turns) {
      agent.models.add(t.model);
      if (!agent.firstTimestamp || t.timestamp < agent.firstTimestamp) agent.firstTimestamp = t.timestamp;
      if (!agent.lastTimestamp || t.timestamp > agent.lastTimestamp) agent.lastTimestamp = t.timestamp;
    }
    agent.models = [...agent.models];
    return agent;
  }));
}

async function loadProjectData(files, pricing) {
  const sessions = new Map();
  // hash -> pushed message, so tool_use blocks from duplicate lines can be folded in.
  const seen = new Map();

  for (const file of files) {
    const sessionId = getSessionIdFromFile(file);
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, {
        sessionId,
        totalCost: 0,
        inputTokens: 0, outputTokens: 0,
        cacheCreationTokens: 0, cacheReadTokens: 0,
        messages: [],
        models: new Set(),
        firstPrompt: '',
        customTitle: null,
        firstTimestamp: null,
        lastTimestamp: null,
      });
    }
    const session = sessions.get(sessionId);
    const f = await readFacts(file, sessionParser);
    if (f.customTitle) session.customTitle = f.customTitle;
    if (!session.firstPrompt) session.firstPrompt = f.firstPrompt;

    // A boundary is attributed to the next counted turn, so the message list is the only record
    // of compactions; a boundary with no turn after it has nothing to price and is dropped. A turn
    // that an earlier file of the project already counted passes its boundary on.
    let pendingCompaction = null;
    for (const t of f.turns) {
      const orig = t.hash && seen.get(t.hash);
      if (orig) {
        orig.tools = joinTools(orig.tools, t.tools);
        if (t.compaction) pendingCompaction = t.compaction;
        continue;
      }
      const msg = turnMessage(t, pricing);
      const ts = msg.timestamp;
      session.totalCost += msg.cost;
      session.inputTokens += msg.inputTokens;
      session.outputTokens += msg.outputTokens;
      session.cacheCreationTokens += msg.cacheCreationTokens;
      session.cacheReadTokens += msg.cacheReadTokens;
      if (isRealModel(msg.model)) session.models.add(msg.model);

      if (!session.firstTimestamp || ts < session.firstTimestamp) session.firstTimestamp = ts;
      if (!session.lastTimestamp || ts > session.lastTimestamp) session.lastTimestamp = ts;

      const facts = t.compaction || pendingCompaction;
      if (facts) msg.compaction = priceCompaction(facts, msg, pricing);
      pendingCompaction = null;
      session.messages.push(msg);
      if (t.hash) seen.set(t.hash, msg);
    }

    // Fold subagent costs into session totals
    const sessionDir = path.join(path.dirname(file), sessionId);
    const subagentInfos = scanSubagentDir(sessionDir);
    if (subagentInfos.length > 0) {
      const subagents = await loadSubagentData(subagentInfos, pricing);
      for (const sa of subagents) {
        // An agent log with no priced turns — empty, truncated, or a crash before the first
        // response — would fold in as a zero-cost message dated at the session's own start,
        // which stretches every span it lands in.
        if (sa.messageCount === 0) continue;
        const skill = f.skillAgents[sa.agentId];
        session.totalCost += sa.totalCost;
        session.inputTokens += sa.inputTokens;
        session.outputTokens += sa.outputTokens;
        session.cacheCreationTokens += sa.cacheCreationTokens;
        session.cacheReadTokens += sa.cacheReadTokens;
        for (const m of sa.models) if (isRealModel(m)) session.models.add(m);
        session.messages.push({
          timestamp: sa.firstTimestamp || session.firstTimestamp,
          model: sa.models[0] || 'unknown',
          cost: sa.totalCost,
          inputTokens: sa.inputTokens,
          outputTokens: sa.outputTokens,
          cacheCreationTokens: sa.cacheCreationTokens,
          cacheCreation1hTokens: sa.cacheCreation1hTokens,
          cacheReadTokens: sa.cacheReadTokens,
          speed: 'standard',
          _subagent: { agentId: sa.agentId, agentType: sa.agentType, skill: skill?.skill || null, description: skill?.text || sa.description, messageCount: sa.messageCount, workflowId: sa.workflowId, lastTimestamp: sa.lastTimestamp },
        });
      }
    }
  }

  return sessions;
}

// A range is either a preset — 'today', '24h', the last N calendar days, or null for all time, all
// anchored to the request — or a custom window of two local YYYY-MM-DD dates.
function isCustomRange(range) {
  return !!range && typeof range === 'object' && !!range.from && !!range.to;
}

function localDayStart(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

// `to` names a whole day, so the window runs through the end of it — a midnight bound would
// silently drop that day's data.
function localDayEnd(dateStr) {
  const d = localDayStart(dateStr);
  d.setHours(23, 59, 59, 999);
  return d;
}

function rangeToCutoff(range, now) {
  if (isCustomRange(range)) return localDayStart(range.from);
  if (range === 'today') {
    const c = new Date(now);
    c.setHours(0, 0, 0, 0);
    return c;
  }
  // The one rolling preset left, and the reason it is labelled in hours: no midnight snap, so it
  // spans two calendar days.
  if (range === '24h') return new Date(now.getTime() - 24 * 60 * 60 * 1000);
  if (!range) return null;
  // N calendar days ending today: identical to from=today-(N-1)&to=today, so the chart draws
  // exactly N buckets instead of N+1 with a partial leading one.
  const c = new Date(now);
  c.setDate(c.getDate() - (range - 1));
  c.setHours(0, 0, 0, 0);
  return c;
}

// The window's upper bound, which used to be an implicit `now` in six places. Presets are rolling,
// so theirs still is; a custom window ends with its `to` day.
function rangeToEnd(range, now) {
  return isCustomRange(range) ? localDayEnd(range.to) : new Date(now);
}

// Presets keep an open upper bound: they end at "whenever this request lands", so filtering
// against a captured `now` would only ever drop rows a live session wrote mid-request.
function windowEndStr(range, windowEnd) {
  return isCustomRange(range) ? windowEnd.toISOString() : null;
}

// True when today falls inside the window. A null cutoff means open toward the past.
function windowContainsToday(cutoff, windowEnd, now) {
  const todayStr = localDateStr(now);
  return (!cutoff || localDateStr(cutoff) <= todayStr) && localDateStr(windowEnd) >= todayStr;
}

// Everything a range resolves to, anchored to one captured `now` so the bounds of a single request
// can never disagree with each other. `cutoff` stays null for the all-time range.
function resolveWindow(range, now = new Date()) {
  const cutoff = rangeToCutoff(range, now);
  const end = rangeToEnd(range, now);
  return {
    now, cutoff, end,
    cutoffStr: cutoff ? cutoff.toISOString() : null,
    endStr: windowEndStr(range, end),
    hasToday: windowContainsToday(cutoff, end, now),
  };
}

const byTimestamp = (a, b) => a.timestamp.localeCompare(b.timestamp);

// Two-sided when the window has an end, so a window that stops in the past excludes later
// messages. A null bound means open in that direction.
function filterWindow(messages, fromStr, toStr) {
  if (!fromStr && !toStr) return messages;
  return messages.filter((m) => (!fromStr || m.timestamp >= fromStr) && (!toStr || m.timestamp <= toStr));
}

// Custom windows key by their dates, which is why the cache is capped (see MAX_CACHE_ENTRIES).
function rangeKey(range) {
  if (isCustomRange(range)) return `${range.from}_${range.to}`;
  return range || 'all';
}

// True when the window is exactly today — a preset 'today' or a single-day pick landing on it.
function isTodayRange(range, now) {
  if (isCustomRange(range)) return range.from === range.to && range.to === localDateStr(now);
  return range === 'today';
}

function summarizeMessages(msgs) {
  const sum = { messageCount: msgs.length, totalCost: 0, inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0, cacheReadTokens: 0 };
  for (const m of msgs) {
    sum.totalCost += m.cost;
    sum.inputTokens += m.inputTokens;
    sum.outputTokens += m.outputTokens;
    sum.cacheCreationTokens += m.cacheCreationTokens;
    sum.cacheCreation1hTokens += m.cacheCreation1hTokens;
    sum.cacheReadTokens += m.cacheReadTokens;
  }
  return sum;
}

function summarizeCompactions(msgs) {
  const sum = { count: 0, auto: 0, totalCost: 0, estCost: 0, rewarmCost: 0, rewarmTokens: 0, droppedTokens: 0 };
  for (const { compaction: c } of msgs) {
    if (!c) continue;
    sum.count++;
    if (c.trigger === 'auto') sum.auto++;
    sum.estCost += c.estCost || 0;
    sum.rewarmCost += c.rewarmCost || 0;
    sum.rewarmTokens += c.rewarmTokens;
    sum.droppedTokens += c.droppedTokens;
  }
  sum.totalCost = sum.estCost + sum.rewarmCost;
  return sum;
}

async function getOverviewData(range, projectFilter) {
  const cacheKey = `overview_${rangeKey(range)}_${projectFilter || 'all'}`;
  const cached = getCache(cacheKey);
  if (cached !== undefined) return cached;

  const pricing = await fetchPricing();
  const w = resolveWindow(range);
  const now = w.now;
  // The series needs a concrete start even for the all-time range, so a null cutoff falls back to
  // now. Deliberately local: pushing it into resolveWindow would hand the other callers a non-null
  // all-time cutoff and change what they filter on.
  const cutoff = w.cutoff || w.now;
  const windowEnd = w.end;
  const projects = scanProjectDirs(cutoff, projectFilter);
  const cutoffStr = cutoff.toISOString();
  const endStr = w.endStr;

  let totalCost = 0, totalSessions = 0;
  let totalInput = 0, totalOutput = 0, totalCacheCreation = 0, totalCacheRead = 0;
  const bucket = rangeBucket(range);
  const bucketKey = BUCKETS[bucket].key;
  const bucketModelCosts = {};
  const modelCosts = {};
  const projectSummaries = [];

  for (const [encodedPath, proj] of projects) {
    const sessions = await loadProjectData(proj.files, pricing);
    let projCost = 0, projSessions = 0, projLastActive = null;
    const projModels = new Set();

    for (const [, session] of sessions) {
      // Filter messages within date range
      const inRange = filterWindow(session.messages, cutoffStr, endStr);
      if (inRange.length === 0) continue;

      let sessionCost = 0, sessionInput = 0, sessionOutput = 0, sessionCacheCreation = 0, sessionCacheRead = 0;
      for (const m of inRange) {
        sessionCost += m.cost;
        sessionInput += m.inputTokens;
        sessionOutput += m.outputTokens;
        sessionCacheCreation += m.cacheCreationTokens;
        sessionCacheRead += m.cacheReadTokens;
        const k = bucketKey(new Date(m.timestamp));
        addBucketModelCost(bucketModelCosts, k, m.model, m.cost);
        if (isRealModel(m.model)) {
          modelCosts[m.model] = (modelCosts[m.model] || 0) + m.cost;
          projModels.add(m.model);
        }
        if (!projLastActive || m.timestamp > projLastActive) projLastActive = m.timestamp;
      }

      totalCost += sessionCost;
      totalInput += sessionInput;
      totalOutput += sessionOutput;
      totalCacheCreation += sessionCacheCreation;
      totalCacheRead += sessionCacheRead;
      totalSessions++;
      projCost += sessionCost;
      projSessions++;
    }

    if (projSessions > 0) {
      projectSummaries.push({
        encodedPath,
        name: projectName(encodedPath, proj.files),
        totalCost: projCost,
        sessionCount: projSessions,
        lastActive: projLastActive,
        primaryModel: [...projModels].sort((a, b) => (modelCosts[b] || 0) - (modelCosts[a] || 0))[0] || 'unknown',
      });
    }
  }

  const costSeries = buildCostSeries(bucketModelCosts, cutoff, windowEnd, bucket);

  // The today slice is scoped to the window. A window that ends before today has no today bucket,
  // and a 0 there reads as "nothing spent today" rather than "outside the selected window" — so it
  // is reported as null and the card is dropped instead.
  const todayStr = localDateStr(now);
  const todayCost = w.hasToday
    ? costSeries.filter((p) => p.key.startsWith(todayStr)).reduce((s, p) => s + p.cost, 0)
    : null;

  const totalInputAll = totalInput + totalCacheCreation + totalCacheRead;
  const cacheEfficiency = totalInputAll > 0 ? totalCacheRead / totalInputAll : 0;

  const modelDistribution = buildModelDistribution(modelCosts);

  const result = {
    summary: {
      totalCost, todayCost,
      totalSessions,
      totalTokens: totalInput + totalOutput + totalCacheCreation + totalCacheRead,
      totalInput, totalOutput, totalCacheCreation, totalCacheRead,
      cacheEfficiency,
    },
    costSeries: { bucket, points: costSeries },
    modelDistribution,
    projects: projectSummaries.sort((a, b) => b.totalCost - a.totalCost),
  };

  setCache(cacheKey, result);
  return result;
}

async function getProjectsData(range, projectFilter) {
  const cacheKey = `projects_${rangeKey(range)}_${projectFilter || 'all'}`;
  const cached = getCache(cacheKey);
  if (cached !== undefined) return cached;

  const pricing = await fetchPricing();
  const w = resolveWindow(range);
  const projects = scanProjectDirs(w.cutoff, projectFilter);
  const result = [];

  for (const [encodedPath, proj] of projects) {
    const sessions = await loadProjectData(proj.files, pricing);
    let totalCost = 0, sessionCount = 0, lastActive = null;
    const projModelCounts = {};

    for (const [, session] of sessions) {
      const msgs = filterWindow(session.messages, w.cutoffStr, w.endStr);
      if (msgs.length === 0) continue;

      const cost = msgs.reduce((s, m) => s + m.cost, 0);
      totalCost += cost;
      sessionCount++;
      for (const m of msgs) {
        if (isRealModel(m.model)) {
          projModelCounts[m.model] = (projModelCounts[m.model] || 0) + 1;
        }
      }
      if (!lastActive || (session.lastTimestamp && session.lastTimestamp > lastActive)) {
        lastActive = session.lastTimestamp;
      }
    }

    if (sessionCount > 0) {
      result.push({
        encodedPath,
        name: projectName(encodedPath, proj.files),
        totalCost,
        sessionCount,
        lastActive,
        primaryModel: mostFrequentModel(projModelCounts),
      });
    }
  }

  const sorted = result.sort((a, b) => b.totalCost - a.totalCost);
  setCache(cacheKey, sorted);
  return sorted;
}

function sessionRow(session, msgs) {
  const sum = summarizeMessages(msgs);
  const modelCounts = {};
  for (const m of msgs) {
    if (isRealModel(m.model)) modelCounts[m.model] = (modelCounts[m.model] || 0) + 1;
  }
  const durationMs = session.firstTimestamp && session.lastTimestamp
    ? new Date(session.lastTimestamp) - new Date(session.firstTimestamp)
    : 0;
  return {
    sessionId: session.sessionId,
    customTitle: session.customTitle,
    ...sum,
    totalTokens: sum.inputTokens + sum.outputTokens + sum.cacheCreationTokens + sum.cacheReadTokens,
    models: [...session.models],
    primaryModel: mostFrequentModel(modelCounts),
    firstPrompt: session.firstPrompt,
    firstTimestamp: session.firstTimestamp,
    lastTimestamp: session.lastTimestamp,
    durationMinutes: Math.round(durationMs / 60000),
    compactions: summarizeCompactions(msgs),
  };
}

async function getAllSessionsData(range) {
  const cacheKey = `sessions_all_${rangeKey(range)}`;
  const cached = getCache(cacheKey);
  if (cached !== undefined) return cached;

  const pricing = await fetchPricing();
  const w = resolveWindow(range);
  const result = [];
  for (const [encodedPath, proj] of scanProjectDirs(w.cutoff)) {
    const name = projectName(encodedPath, proj.files);
    for (const [, session] of await loadProjectData(proj.files, pricing)) {
      const msgs = filterWindow(session.messages, w.cutoffStr, w.endStr);
      if (msgs.length) result.push({ ...sessionRow(session, msgs), projectName: name, encodedProjectPath: encodedPath });
    }
  }
  const response = { sessions: result.sort((a, b) => b.totalCost - a.totalCost) };
  setCache(cacheKey, response);
  return response;
}

// Subagents grouped by what started them: the skill, else the agent type. Workflow agents group
// apart, since one run starts many of them.
function agentGroupOf(sa) {
  return { kind: sa.skill ? 'skill' : sa.workflowId ? 'workflow' : 'agent', name: sa.skill || sa.agentType };
}

function addAgentRun(groups, m) {
  const id = agentGroupOf(m._subagent);
  const key = `${id.kind}:${id.name}`;
  if (!groups.has(key)) groups.set(key, { ...id, runs: 0, totalCost: 0 });
  const g = groups.get(key);
  g.runs++;
  g.totalCost += m.cost;
  return g;
}

function rankAgentGroups(groups) {
  return [...groups.values()]
    .map((g) => ({ ...g, avgCost: g.totalCost / g.runs }))
    .sort((a, b) => b.totalCost - a.totalCost);
}

function groupAgents(msgs) {
  const groups = new Map();
  for (const m of msgs) if (m._subagent) addAgentRun(groups, m);
  return rankAgentGroups(groups);
}

async function getAgentsData(range, projectFilter) {
  const cacheKey = `agents_${rangeKey(range)}_${projectFilter || 'all'}`;
  const cached = getCache(cacheKey);
  if (cached !== undefined) return cached;

  const pricing = await fetchPricing();
  const w = resolveWindow(range);
  const groups = new Map();
  for (const [encodedPath, proj] of scanProjectDirs(w.cutoff, projectFilter)) {
    for (const [, session] of await loadProjectData(proj.files, pricing)) {
      for (const m of filterWindow(session.messages, w.cutoffStr, w.endStr)) {
        const sa = m._subagent;
        if (!sa) continue;
        const g = addAgentRun(groups, m);
        g.sessions ??= new Set();
        g.sessions.add(session.sessionId);
        if (!g.costliest || m.cost > g.costliest.cost) {
          g.costliest = { cost: m.cost, sessionId: session.sessionId, agentId: sa.agentId, description: sa.description, encodedProjectPath: encodedPath };
        }
      }
    }
  }
  const agents = rankAgentGroups(groups).map(({ sessions, ...g }) => ({ ...g, sessionCount: sessions.size }));
  const response = { agents };
  setCache(cacheKey, response);
  return response;
}

async function getProjectSessionsData(encodedPath, range) {
  const cacheKey = `sessions_${encodedPath}_${rangeKey(range)}`;
  const cached = getCache(cacheKey);
  if (cached !== undefined) return cached;

  const pricing = await fetchPricing();
  const w = resolveWindow(range);
  const projects = scanProjectDirs(w.cutoff, encodedPath);
  const bucket = rangeBucket(range);
  if (!projects.size) return { sessions: [], costSeries: { bucket, points: [] }, modelDistribution: [] };

  const sessions = await loadProjectData([...projects.values()].flatMap((p) => p.files), pricing);
  const result = [];
  const bucketKey = BUCKETS[bucket].key;
  const bucketModelCosts = {};
  const modelCosts = {};

  for (const [, session] of sessions) {
    const msgs = filterWindow(session.messages, w.cutoffStr, w.endStr);
    if (msgs.length === 0) continue;

    for (const m of msgs) {
      const k = bucketKey(new Date(m.timestamp));
      addBucketModelCost(bucketModelCosts, k, m.model, m.cost);
      if (isRealModel(m.model)) modelCosts[m.model] = (modelCosts[m.model] || 0) + m.cost;
    }
    result.push(sessionRow(session, msgs));
  }

  // No range means "everything", so the series starts at the first bucket that has cost.
  let seriesStart = w.cutoff;
  if (!seriesStart) {
    const keys = Object.keys(bucketModelCosts).sort();
    seriesStart = keys.length ? new Date(`${keys[0]}T00:00:00`) : w.now;
  }
  const costSeries = buildCostSeries(bucketModelCosts, seriesStart, w.end, bucket);

  const modelDistribution = buildModelDistribution(modelCosts);

  const sorted = result.sort((a, b) => (b.lastTimestamp || '').localeCompare(a.lastTimestamp || ''));
  const response = {
    sessions: sorted,
    costSeries: { bucket, points: costSeries },
    modelDistribution,
  };
  setCache(cacheKey, response);
  return response;
}

// The detail view is always the whole session, unlike every other view. `inRange`/`today` carry
// the slices the UI needs to reconcile itself with the range-scoped session row that linked here,
// instead of silently disagreeing with it. They are derived outside the cache so switching ranges
// does not re-parse the session's JSONL.
function withSessionSlices(base, range) {
  const w = resolveWindow(range);
  const slice = (fromStr) => summarizeMessages(filterWindow(base.messages, fromStr, w.endStr));
  const inRange = w.cutoffStr ? slice(w.cutoffStr) : null;
  const todayStart = rangeToCutoff('today', w.now);
  // Scoped to the window like the overview's today card: a window ending in the past has no
  // today to report, and a zeroed slice would read as "nothing spent today".
  return {
    ...base,
    range,
    inRange,
    today: isTodayRange(range, w.now) ? inRange : w.hasToday ? slice(todayStart.toISOString()) : null,
  };
}

async function getSessionDetailData(sessionId) {
  const cacheKey = `detail_${sessionId}`;
  const cached = getCache(cacheKey);
  if (cached !== undefined) return cached;

  const pricing = await fetchPricing();
  const projects = scanProjectDirs();

  // Find the session across all projects
  for (const [encodedPath, proj] of projects) {
    const matchingFile = proj.files.find(f => getSessionIdFromFile(f) === sessionId);
    if (!matchingFile) continue;

    const sessions = await loadProjectData([matchingFile], pricing);
    const session = sessions.get(sessionId);
    if (!session) continue;

    // Sort messages by timestamp
    // Add cumulative cost
    const messages = markCacheBreaks(withRunningCost(session.messages), pricing);

    // One folded-in message per agent, and `messages` is already sorted, so a group's ends are
    // the run's first and last agent.
    const byWorkflow = new Map();
    for (const m of messages) {
      const wf = m._subagent?.workflowId;
      if (!wf) continue;
      if (!byWorkflow.has(wf)) byWorkflow.set(wf, []);
      byWorkflow.get(wf).push(m);
    }
    const names = byWorkflow.size > 0
      ? findWorkflowNames(sessionId, byWorkflow.keys(), encodedPath)
      : new Map();
    const workflows = [...byWorkflow].map(([id, msgs]) => {
      const { messageCount, ...totals } = summarizeMessages(msgs);
      // A folded message carries its agent's start time, so the run ends at the latest agent's
      // own last turn — the last folded message only says when that agent started.
      const end = msgs.reduce((max, m) => {
        const t = m._subagent.lastTimestamp || m.timestamp;
        return t > max ? t : max;
      }, msgs[0].timestamp);
      return {
        id,
        name: names.get(id) || id,
        agents: messageCount,
        firstTimestamp: msgs[0].timestamp,
        lastTimestamp: end,
        // Where the run sits in `messages`, for the timeline band.
        startIndex: msgs[0].index,
        endIndex: msgs.at(-1).index,
        ...totals,
      };
    }).sort((a, b) => b.totalCost - a.totalCost);

    const result = {
      sessionId,
      customTitle: session.customTitle,
      projectPath: projectName(encodedPath, [matchingFile]),
      encodedProjectPath: encodedPath,
      totalCost: session.totalCost,
      inputTokens: session.inputTokens,
      outputTokens: session.outputTokens,
      cacheCreationTokens: session.cacheCreationTokens,
      cacheReadTokens: session.cacheReadTokens,
      models: [...session.models],
      firstPrompt: session.firstPrompt,
      firstTimestamp: session.firstTimestamp,
      lastTimestamp: session.lastTimestamp,
      workflows,
      compactions: summarizeCompactions(messages),
      cacheBreaks: summarizeCacheBreaks(messages),
      agentGroups: groupAgents(messages),
      messages,
    };

    setCache(cacheKey, result);
    return result;
  }

  return null;
}

function withRunningCost(msgs) {
  let cumulative = 0;
  return msgs.sort(byTimestamp).map((m, i) => {
    cumulative += m.cost;
    return { ...m, index: i + 1, cumulativeCost: cumulative };
  });
}

// Most agents sit directly in subagents/; only a workflow's agents need the walk.
function findAgentFile(session, agentId) {
  if (!/^agent-[\w-]+$/.test(agentId)) return null;
  for (const baseDir of getProjectsDirs()) {
    const sessionDir = path.join(baseDir, session.encodedProjectPath, session.sessionId);
    const direct = path.join(sessionDir, 'subagents', `${agentId}.jsonl`);
    if (fs.existsSync(direct)) return direct;
    const nested = scanSubagentDir(sessionDir).find(a => a.agentId === agentId);
    if (nested) return nested.filePath;
  }
  return null;
}

// Same shape as a session detail, so the detail view renders one agent's turns unchanged.
async function getAgentDetailData(sessionId, agentId) {
  const cacheKey = `agent_${sessionId}_${agentId}`;
  const cached = getCache(cacheKey);
  if (cached !== undefined) return cached;

  const session = await getSessionDetailData(sessionId);
  const filePath = session && findAgentFile(session, agentId);
  if (!filePath) return null;
  const folded = session.messages.find(m => m._subagent?.agentId === agentId)?._subagent;

  const pricing = await fetchPricing();
  const messages = markCacheBreaks(withRunningCost(await readAgentTurns(filePath, pricing, { withTools: true })), pricing);
  const { messageCount, ...totals } = summarizeMessages(messages);
  const result = {
    sessionId,
    agentId,
    agentType: folded?.agentType || 'unknown',
    description: folded?.description || '',
    sessionTitle: session.customTitle || session.firstPrompt || sessionId,
    projectPath: session.projectPath,
    encodedProjectPath: session.encodedProjectPath,
    ...totals,
    models: [...new Set(messages.map(m => m.model).filter(isRealModel))],
    firstTimestamp: messages[0]?.timestamp || null,
    lastTimestamp: messages.at(-1)?.timestamp || null,
    cacheBreaks: summarizeCacheBreaks(messages),
    messages,
  };
  setCache(cacheKey, result);
  return result;
}

// Claude's usage limits work in rolling 5-hour billing windows. A block starts at the first
// activity (floored to the hour, mirroring ccusage) and spans exactly 5h; activity past the end
// opens a new block anchored to its own hour.
const BLOCK_MS = 5 * 60 * 60 * 1000;
const HEATMAP_DAYS = 7;
const MAX_BLOCKS = 24;
const MAX_TOOLS = 20;

// The real window boundary comes from Claude Code's statusline payload (rate_limits.five_hour),
// spied to disk by the cck plugin. The ccusage hour-floor heuristic can be hours off the actual
// API window, so when a live resets_at is available it anchors the active block instead.
function readRateLimits(now) {
  const dir = path.join(CLAUDE_DIR, '.cck', 'context-status');
  let newest = null;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(dir, f);
      try {
        const mtime = fs.statSync(fp).mtimeMs;
        if (!newest || mtime > newest.mtime) newest = { fp, mtime };
      } catch { /* ignore */ }
    }
  } catch { return null; }
  if (!newest) return null;
  try {
    const rl = JSON.parse(fs.readFileSync(newest.fp, 'utf8'))?.rate_limits;
    const fh = rl?.five_hour;
    // A resets_at in the past means the snapshot predates the current window — don't trust it.
    if (!fh?.resets_at || fh.resets_at * 1000 <= now.getTime()) return null;
    return { usedPct: fh.used_percentage ?? null, resetsAtMs: fh.resets_at * 1000 };
  } catch { return null; }
}

function computeBlocks(messages, now, realResetMs) {
  // When the API told us the live window, the active block spans exactly [reset-5h, reset].
  const activeStartMs = realResetMs && now.getTime() < realResetMs ? realResetMs - BLOCK_MS : null;
  const blocks = [];
  let cur = null;
  for (const m of messages) {
    const t = new Date(m.timestamp).getTime();
    if (!Number.isFinite(t)) continue;
    if (activeStartMs !== null && t >= activeStartMs) {
      if (!cur || cur.startMs !== activeStartMs) {
        cur = { startMs: activeStartMs, real: true, lastMs: t, cost: 0, tokens: 0, messageCount: 0, models: new Set() };
        blocks.push(cur);
      }
    } else if (!cur || t >= cur.startMs + BLOCK_MS) {
      const start = new Date(t);
      start.setMinutes(0, 0, 0);
      cur = { startMs: start.getTime(), lastMs: t, cost: 0, tokens: 0, messageCount: 0, models: new Set() };
      blocks.push(cur);
    }
    if (t > cur.lastMs) cur.lastMs = t;
    cur.cost += m.cost;
    cur.tokens += m.inputTokens + m.outputTokens + m.cacheCreationTokens + m.cacheReadTokens;
    cur.messageCount++;
    if (isRealModel(m.model)) cur.models.add(m.model);
  }
  // A live window with no in-range messages yet still exists — surface it as an empty block.
  if (activeStartMs !== null && !blocks.some((b) => b.startMs === activeStartMs)) {
    blocks.push({ startMs: activeStartMs, real: true, lastMs: activeStartMs, cost: 0, tokens: 0, messageCount: 0, models: new Set() });
  }
  const nowMs = now.getTime();
  return blocks
    .reverse()
    .slice(0, MAX_BLOCKS)
    .map((b) => {
      const endMs = b.startMs + BLOCK_MS;
      // Only the API-anchored window counts as active: the hour-floor heuristic can be hours
      // off the real boundary, so without live data no block is presented as current.
      const active = b.real === true && nowMs < endMs;
      // Floored at 1 so a block opened seconds ago doesn't project an absurd rate.
      const elapsedMin = active ? Math.max(1, (nowMs - b.startMs) / 60000) : null;
      return {
        start: new Date(b.startMs).toISOString(),
        end: new Date(endMs).toISOString(),
        lastActivity: new Date(b.lastMs).toISOString(),
        cost: b.cost,
        tokens: b.tokens,
        messageCount: b.messageCount,
        models: [...b.models],
        active,
        burn: active
          ? {
              costPerHour: (b.cost / elapsedMin) * 60,
              tokensPerMin: b.tokens / elapsedMin,
              projectedCost: (b.cost / elapsedMin) * (BLOCK_MS / 60000),
              remainingMin: Math.round((endMs - nowMs) / 60000),
            }
          : null,
      };
    });
}

async function getInsightsData(range, projectFilter) {
  const cacheKey = `insights_${rangeKey(range)}_${projectFilter || 'all'}`;
  const cached = getCache(cacheKey);
  if (cached !== undefined) return cached;

  const pricing = await fetchPricing();
  const w = resolveWindow(range);

  // The heatmap covers the last 7 real days ending at the selected window's end — each row
  // is an actual date, so a short range (today, 3d) still shows a full week of context.
  const windowEnd = w.end < w.now ? w.end : w.now;
  const hmStart = new Date(windowEnd);
  hmStart.setHours(0, 0, 0, 0);
  hmStart.setDate(hmStart.getDate() - (HEATMAP_DAYS - 1));
  const hmStartStr = hmStart.toISOString();
  const scanCutoff = w.cutoff === null ? null : w.cutoff < hmStart ? w.cutoff : hmStart;
  const projects = scanProjectDirs(scanCutoff, projectFilter);

  // When the cost window already covers the heatmap window, the heatmap rows are a subset of
  // `all` — filter it instead of re-scanning every session a second time.
  const hmInAll = w.cutoff === null || w.cutoff <= hmStart;
  const allParts = [];
  const hmParts = [];
  for (const [, proj] of projects) {
    const sessions = await loadProjectData(proj.files, pricing);
    for (const [, session] of sessions) {
      allParts.push(filterWindow(session.messages, w.cutoffStr, w.endStr));
      if (!hmInAll) hmParts.push(filterWindow(session.messages, hmStartStr, w.endStr));
    }
  }
  const all = allParts.flat().sort(byTimestamp);
  const hmMsgs = hmInAll ? all.filter((m) => m.timestamp >= hmStartStr) : hmParts.flat();

  // The live 5h window can open before the selected range starts (a Today filter after midnight
  // cuts a block that opened the evening before), so block stats are computed over the block's
  // own span. A live block always starts within the last 5h, inside the heatmap window, so its
  // messages are a subset of hmMsgs — no extra scan needed.
  const limits = w.hasToday ? readRateLimits(w.now) : null;
  const blockStart = limits ? new Date(limits.resetsAtMs - BLOCK_MS) : null;
  const blockInAll = !blockStart || w.cutoff === null || w.cutoff <= blockStart;
  let blockMsgs = all;
  if (!blockInAll) {
    const fromStr = blockStart.toISOString();
    blockMsgs = hmMsgs.filter((m) => m.timestamp >= fromStr).sort(byTimestamp);
  }

  const sum = summarizeMessages(all);
  const tokens = { input: sum.inputTokens, output: sum.outputTokens, cacheCreation: sum.cacheCreationTokens, cacheRead: sum.cacheReadTokens };
  let cacheSavings = 0;
  // One row per real day, oldest first; row index = whole days since hmStart.
  const heatmap = Array.from({ length: HEATMAP_DAYS }, () => new Array(24).fill(0));
  const heatmapDays = Array.from({ length: HEATMAP_DAYS }, (_, i) => {
    const d = new Date(hmStart);
    d.setDate(d.getDate() + i);
    return localDateStr(d);
  });
  const toolCounts = {};
  let mainCost = 0;
  let subagentCost = 0;
  let workflowCost = 0;
  const workflowRuns = new Set();
  const weekly = {};

  // getModelPricing falls back to a linear scan of the whole LiteLLM map on a miss, so resolve
  // it once per distinct model rather than once per message.
  const priceMemo = new Map();
  const tokenCosts = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
  for (const m of all) {
    if (!priceMemo.has(m.model)) priceMemo.set(m.model, getModelPricing(pricing, m.model));
    const mp = priceMemo.get(m.model);
    // Scaled to m.cost, so the parts carry the fast-mode multiplier and a logged costUSD.
    if (mp && m.cost > 0) {
      const parts = calculateCostParts(usageOf(m), mp);
      const raw = sumParts(parts);
      if (raw > 0) for (const k of Object.keys(parts)) tokenCosts[k] += (parts[k] / raw) * m.cost;
    }
    // What the same tokens would have cost as fresh input, minus what cache reads actually cost.
    if (m.cacheReadTokens > 0) {
      if (mp?.input_cost_per_token != null && mp?.cache_read_input_token_cost != null) {
        cacheSavings += m.cacheReadTokens * (mp.input_cost_per_token - mp.cache_read_input_token_cost);
      }
    }

    const monday = new Date(m.timestamp);
    monday.setHours(0, 0, 0, 0);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const wk = localDateStr(monday);
    weekly[wk] = (weekly[wk] || 0) + m.cost;

    if (m._subagent) {
      subagentCost += m.cost;
      if (m._subagent.workflowId) {
        workflowCost += m.cost;
        workflowRuns.add(m._subagent.workflowId);
      }
    } else {
      mainCost += m.cost;
      if (m.tools) for (const t of m.tools) toolCounts[t] = (toolCounts[t] || 0) + 1;
    }
  }

  for (const m of hmMsgs) {
    const d = new Date(m.timestamp);
    const day = new Date(d);
    day.setHours(0, 0, 0, 0);
    // Round to survive DST shifts making a "day" 23/25 hours.
    const idx = Math.round((day - hmStart) / 86400000);
    if (idx >= 0 && idx < HEATMAP_DAYS) heatmap[idx][d.getHours()] += m.cost;
  }

  // A window ending in the past has no "current" block — limits are only read when the window
  // reaches today, so the live block is never synthesized for a historical range.
  const blocks = computeBlocks(blockMsgs, w.now, limits?.resetsAtMs || null);
  const activeBlk = blocks.find((b) => b.active);
  if (activeBlk) activeBlk.usedPct = limits?.usedPct ?? null;

  // Run-rate over the window actually observed: a custom window ending in the past uses its own
  // span; open-ended ranges run from the first message (all-time) or the cutoff to now.
  const windowStart = w.cutoff || (all.length ? new Date(all[0].timestamp) : w.now);
  const dayCount = Math.max(1, Math.ceil((windowEnd - windowStart) / 86400000));
  const dailyAvg = sum.totalCost / dayCount;

  const result = {
    tokens,
    tokenCosts,
    cacheSavings,
    runRate: { dailyAvg, projectedMonthly: dailyAvg * 30, days: dayCount },
    blocks,
    heatmap,
    heatmapDays,
    heatmapToday: localDateStr(w.now),
    tools: Object.entries(toolCounts)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, MAX_TOOLS),
    // workflowCost is the slice of subagentCost spent inside Workflow runs, not a third peer —
    // mainCost + subagentCost is still the whole.
    subagents: { mainCost, subagentCost, workflowCost, workflowRuns: workflowRuns.size },
    compactions: summarizeCompactions(all),
    weekly: Object.entries(weekly)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([weekStart, cost]) => ({ weekStart, cost })),
  };

  setCache(cacheKey, result);
  return result;
}

// #endregion

// #region QUERY_PARAMS

function parseRange(raw, fallback = null) {
  if (raw === 'today') return 'today';
  if (raw === '24h') return '24h';
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

const DATE_PARAM = /^\d{4}-\d{2}-\d{2}$/;

// A local calendar date, normalized so it can safely reach a cache key — same discipline as
// parseProject. Returns undefined for absent, null for malformed.
function parseDateParam(raw) {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || !DATE_PARAM.test(raw)) return null;
  return localDateStr(localDayStart(raw)) === raw ? raw : null;
}

// A custom window, if the request asked for one: `from`/`to` take precedence over `range`.
// Reversed pairs are ordered and both ends clamped to today — there is no cost data ahead of now,
// and an inverted window would otherwise render as an unexplained empty chart.
// Returns undefined when no window was requested, null when one was but is malformed.
function parseCustomRange(query, now = new Date()) {
  const from = parseDateParam(query.from);
  const to = parseDateParam(query.to);
  if (from === null || to === null) return null;
  if (from === undefined && to === undefined) return undefined;
  if (from === undefined || to === undefined) return null;
  const today = localDateStr(now);
  const [lo, hi] = from <= to ? [from, to] : [to, from];
  return { from: lo > today ? today : lo, to: hi > today ? today : hi };
}

// Encoded project-dir name (the hub sends it pre-encoded — see encodeProjectPath in the hub's
// public/app.js; this regex must stay a superset of that transform's output). Only ever used as
// a Map key, never joined into a path — the regex exists to keep unbounded strings out of the
// cache keys.
// Returns undefined for absent, null for malformed, so callers can 400 instead of silently
// dropping the scope.
function parseProject(raw) {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || !/^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$/.test(raw)) return null;
  return raw;
}

// #endregion

// #region USAGE_LIMITS

// Each probe spawns a CLI process and fires the config dir's SessionStart hooks, so we cache the
// result and let concurrent callers share one in-flight run.
//
// The TTL mirrors the CLI's own: it refetches plan utilization at most every 5 minutes and shares
// the answer through an on-disk cache, so probing faster re-reads the same numbers. A manual
// refresh bypasses this cache but still cannot beat that floor.
const USAGE_TTL_MS = 5 * 60 * 1000;
let usageCache = null;
let usageInFlight = null;

function loadUsage(force = false) {
  if (!force && usageCache && Date.now() - usageCache.ts < USAGE_TTL_MS) {
    return Promise.resolve(usageCache.data);
  }
  // A forced call still joins an in-flight probe: two spawns would only race for the same answer.
  if (usageInFlight) return usageInFlight;
  usageInFlight = probeUsage({ claudeDir: CLAUDE_DIR })
    .then((raw) => {
      const data = normalizeUsage(raw);
      if (data) usageCache = { data, ts: Date.now() };
      return data;
    })
    .finally(() => {
      usageInFlight = null;
    });
  return usageInFlight;
}

// #endregion

module.exports = {
  getArg,
  CLAUDE_DIR,
  fetchPricing,
  invalidateAllCache,
  getOverviewData,
  getInsightsData,
  getProjectsData,
  getProjectSessionsData,
  getAllSessionsData,
  getAgentsData,
  getSessionDetailData,
  getAgentDetailData,
  withSessionSlices,
  loadUsage,
  parseRange,
  parseCustomRange,
  parseProject,
  resolveWindow,
  localDateStr,
};
