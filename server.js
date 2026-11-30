const express = require('express');
const { exec } = require('child_process');
const { promisify } = require('util');
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const https = require('https');

const execAsync = promisify(exec);
const app = express();

// ── Structured logger ────────────────────────────────────────────────────────
const isProd = process.env.NODE_ENV === 'production';
const log = {
  _write(level, msg, ctx) {
    if (isProd) {
      process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...ctx }) + '\n');
    } else {
      const tag = { info: 'INFO', warn: 'WARN', error: 'ERR ' }[level];
      const extra = ctx && Object.keys(ctx).length ? ' ' + JSON.stringify(ctx) : '';
      const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
      process.stdout.write(`${ts} [${tag}] ${msg}${extra}\n`);
    }
  },
  info:  (msg, ctx = {}) => log._write('info',  msg, ctx),
  warn:  (msg, ctx = {}) => log._write('warn',  msg, ctx),
  error: (msg, ctx = {}) => log._write('error', msg, ctx),
};

// ── CORS ─────────────────────────────────────────────────────────────────────
// Only allow requests from the same origin (localhost / same host).
// OPTIONS preflight gets a 204; cross-origin requests are rejected with 403.
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
);
app.use((req, res, next) => {
  const origin = req.headers['origin'];
  if (!origin) return next(); // same-origin or non-browser request
  const host = req.headers['host'] || '';
  const originHost = (() => { try { return new URL(origin).host; } catch { return ''; } })();
  const allowed = originHost === host || ALLOWED_ORIGINS.has(origin);
  if (!allowed) return res.status(403).json({ error: 'Cross-origin request denied' });
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// ── Rate limiter ─────────────────────────────────────────────────────────────
// Sliding 60s window, max 120 API requests per IP.
const _rlWindows = new Map();
const RL_MAX = parseInt(process.env.RL_MAX || '120');
const RL_WINDOW_MS = 60_000;
app.use('/api/', (req, res, next) => {
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const win = _rlWindows.get(ip) || [];
  const trimmed = win.filter(t => now - t < RL_WINDOW_MS);
  if (trimmed.length >= RL_MAX) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ error: 'Rate limit exceeded — max 120 req/min per IP' });
  }
  trimmed.push(now);
  _rlWindows.set(ip, trimmed);
  next();
});
// Prune stale IP entries every 5 minutes to avoid unbounded growth
setInterval(() => {
  const now = Date.now();
  for (const [ip, win] of _rlWindows) {
    if (win.every(t => now - t >= RL_WINDOW_MS)) _rlWindows.delete(ip);
  }
}, 5 * 60_000).unref();

// Simple concurrency limiter (no external deps)
function pLimit(concurrency) {
  let active = 0;
  const queue = [];
  const run = () => {
    while (active < concurrency && queue.length > 0) {
      const { fn, resolve, reject } = queue.shift();
      active++;
      fn().then(v => { active--; resolve(v); run(); })
          .catch(e => { active--; reject(e); run(); });
    }
  };
  return fn => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); run(); });
}

// GitHub REST API GET with ETag support (GraphQL endpoint does not support ETags)
// Last-known rate limit from X-RateLimit-* response headers (authoritative per GH Support)
let _lastKnownRL = { remaining: null, limit: null, reset: null, updatedAt: null };

// Secondary rate limit circuit breaker — persisted to disk so restarts don't clear it
const BACKOFF_FILE = process.env.BACKOFF_FILE || '/data/gh-backoff.json';
let _ghBackoffUntil = 0;
let _ghBackoffMs = 60 * 1000; // starts at 60s, doubles each hit, caps at 30min
const GH_BACKOFF_MAX = 30 * 60 * 1000;

try {
  const saved = JSON.parse(fsSync.readFileSync(BACKOFF_FILE, 'utf8'));
  if (saved.backoffUntil > Date.now()) {
    _ghBackoffUntil = saved.backoffUntil;
    _ghBackoffMs = saved.backoffMs || 60 * 1000;
    log.warn(`Loaded rate limit backoff from disk — paused until ${new Date(_ghBackoffUntil).toISOString()}`);
  }
} catch (_) {}

function saveBackoffToDisk() {
  try { fsSync.writeFileSync(BACKOFF_FILE, JSON.stringify({ backoffUntil: _ghBackoffUntil, backoffMs: _ghBackoffMs })); } catch (_) {}
}

function recordSecondaryRateLimit(resetHeader) {
  // Add 5-minute buffer beyond GitHub's stated reset so concurrent calls at the reset
  // boundary don't all slip through before the new backoff is set.
  const resetMs = resetHeader ? (parseInt(resetHeader) * 1000 + 5 * 60 * 1000) : 0;
  const localUntil = Date.now() + _ghBackoffMs;
  _ghBackoffUntil = Math.max(resetMs, localUntil);
  const backoffSec = Math.ceil((_ghBackoffUntil - Date.now()) / 1000);
  log.warn(`GitHub rate limit hit — backing off ${backoffSec}s until ${new Date(_ghBackoffUntil).toISOString()}`);
  _ghBackoffMs = Math.min(_ghBackoffMs * 2, GH_BACKOFF_MAX);
  saveBackoffToDisk();
}

function resetGithubBackoff() {
  _ghBackoffMs = 60 * 1000;
  saveBackoffToDisk();
}

async function githubGet(apiPath, extraHeaders = {}, _retries = 2) {
  if (Date.now() < _ghBackoffUntil) {
    const waitSec = Math.ceil((_ghBackoffUntil - Date.now()) / 1000);
    return { status: 429, body: `{"message":"secondary rate limit backoff — retry in ${waitSec}s"}`, etag: null, link: null, rateRemaining: -1 };
  }
  const result = await new Promise((resolve, reject) => {
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    const req = https.request(
      {
        hostname: 'api.github.com',
        path: apiPath,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'pr-dashboard',
          ...extraHeaders,
        },
      },
      res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode === 403) {
            try {
              const parsed = JSON.parse(body);
              if (parsed.message && parsed.message.includes('rate limit exceeded for user ID')) {
                recordSecondaryRateLimit(res.headers['x-ratelimit-reset']);
              }
            } catch (_) {}
          } else if (res.statusCode === 200) {
            resetGithubBackoff();
          }
          const rlRemaining = parseInt(res.headers['x-ratelimit-remaining'] ?? '-1');
          const rlLimit     = parseInt(res.headers['x-ratelimit-limit'] ?? '-1');
          const rlReset     = parseInt(res.headers['x-ratelimit-reset'] ?? '0');
          if (rlRemaining >= 0 && rlLimit > 0) {
            _lastKnownRL = { remaining: rlRemaining, limit: rlLimit, reset: rlReset, updatedAt: Date.now() };
          }
          resolve({
            status: res.statusCode,
            etag: res.headers['etag'] || null,
            link: res.headers['link'] || null,
            rateRemaining: rlRemaining,
            body,
          });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(12000, () => req.destroy(new Error('GitHub API timeout')));
    req.end();
  });
  // Retry once on transient 5xx (not 429/403 — those are intentional)
  if (result.status >= 500 && _retries > 0) {
    await new Promise(r => setTimeout(r, 1000));
    return githubGet(apiPath, extraHeaders, _retries - 1);
  }
  return result;
}
// POST to the GitHub API (used for GraphQL). Same circuit-breaker as githubGet.
function githubPost(apiPath, body) {
  if (Date.now() < _ghBackoffUntil) {
    const waitSec = Math.ceil((_ghBackoffUntil - Date.now()) / 1000);
    return Promise.resolve({ status: 429, body: `{"message":"secondary rate limit backoff — retry in ${waitSec}s"}` });
  }
  return new Promise((resolve, reject) => {
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    const payload = JSON.stringify(body);
    const req = https.request(
      {
        hostname: 'api.github.com',
        path: apiPath,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'pr-dashboard',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          // GraphQL 403s do NOT trigger the REST circuit breaker — GraphQL and REST
          // are independent; blocking REST for GraphQL failures would break the diff
          // endpoint unnecessarily. Log only.
          if (res.statusCode === 403) {
            try {
              const parsed = JSON.parse(data);
              if (parsed.message && parsed.message.includes('rate limit exceeded for user ID')) {
                recordSecondaryRateLimit(res.headers['x-ratelimit-reset']);
              }
            } catch (_) {}
          }
          const rlRemaining = parseInt(res.headers['x-ratelimit-remaining'] ?? '-1');
          const rlLimit     = parseInt(res.headers['x-ratelimit-limit'] ?? '-1');
          const rlReset     = parseInt(res.headers['x-ratelimit-reset'] ?? '0');
          if (rlRemaining >= 0 && rlLimit > 0) {
            _lastKnownRL = { remaining: rlRemaining, limit: rlLimit, reset: rlReset, updatedAt: Date.now() };
          }
          resolve({ status: res.statusCode, body: data });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('GitHub GraphQL timeout')));
    req.write(payload);
    req.end();
  });
}

// Extract the path portion of a GitHub "next" Link header, or null if absent.
function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  const m = linkHeader.match(/<https:\/\/api\.github\.com([^>]+)>;\s*rel="next"/);
  return m ? m[1] : null;
}

const PORT = process.env.PORT || 3000;

// Map a REST API PR object to our internal shape
function mapRestPR(repo, pr) {
  return {
    id: `${repo}#${pr.number}`,
    repo,
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    state: 'OPEN',
    isDraft: pr.draft || false,
    author: { login: pr.user?.login || '' },
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
    reviewDecision: null,
    repository: { nameWithOwner: repo },
    metadata: { age: '', reviewDecision: '', mergeable: '' },
    headSha: pr.head?.sha || null,
  };
}

function parseCiStatus(checkRuns) {
  if (!checkRuns || !checkRuns.length) return null;
  const active = checkRuns.filter(r => r.status !== 'completed' || r.conclusion === null);
  if (active.length > 0) return { state: 'PENDING' };
  const bad = ['failure', 'timed_out', 'action_required', 'cancelled'];
  if (checkRuns.some(r => bad.includes(r.conclusion))) return { state: 'FAILURE' };
  if (checkRuns.every(r => ['success', 'neutral', 'skipped'].includes(r.conclusion))) return { state: 'SUCCESS' };
  return { state: 'PENDING' };
}

// Fallback cache for the PR list — stores last-known prs per repo.
// GraphQL has no ETags; this is used only when a GraphQL batch fails for a repo.
const prListEtagCache = new Map(); // repo → { prs }

// 50 repos/query stays well under GitHub GraphQL complexity limits.
// 127 repos → 3 requests instead of 127 REST calls.
const GQL_BATCH_SIZE = 50;
const GQL_PR_FIELDS = 'number title url isDraft author { login } createdAt updatedAt headRefOid';

function buildBatchQuery(batch) {
  return '{ ' + batch.map((repo, i) => {
    const [owner, name] = repo.split('/');
    return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
      pullRequests(states: OPEN, first: 100) {
        nodes { ${GQL_PR_FIELDS} }
        pageInfo { hasNextPage endCursor }
      }
    }`;
  }).join('\n') + ' }';
}

function mapGraphQLPR(repo, pr) {
  return {
    id: `${repo}#${pr.number}`,
    repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: 'OPEN',
    isDraft: pr.isDraft || false,
    author: pr.author || { login: '' },
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    reviewDecision: null,
    repository: { nameWithOwner: repo },
    metadata: { age: '', reviewDecision: '', mergeable: '' },
    headSha: pr.headRefOid || null,
  };
}

// Fetch all open PRs via batched GraphQL (50 repos/query).
// Falls back to stale prListEtagCache for any repo the batch fails to return.
async function fetchAllOpenPRsFromGitHub(repos, onProgress) {
  let allPrs = [];
  let listHits = 0, listMisses = 0, done = 0;

  const batches = [];
  for (let i = 0; i < repos.length; i += GQL_BATCH_SIZE) {
    batches.push(repos.slice(i, i + GQL_BATCH_SIZE));
  }

  for (const batch of batches) {
    let gqlData = null;
    try {
      const res = await githubPost('/graphql', { query: buildBatchQuery(batch) });
      if (res.status === 200) {
        const parsed = JSON.parse(res.body);
        if (parsed.data) gqlData = parsed.data;
        if (parsed.errors) {
          log.warn('GraphQL partial errors:', parsed.errors.map(e => e.message).join('; '));
        }
      } else {
        log.warn(`GraphQL batch HTTP ${res.status}`);
      }
    } catch (err) {
      log.warn('GraphQL batch error:', err.message);
    }

    for (let i = 0; i < batch.length; i++) {
      const repo = batch[i];
      const repoData = gqlData?.[`r${i}`];

      if (!repoData) {
        const cached = prListEtagCache.get(repo);
        if (cached) { allPrs = allPrs.concat(cached.prs); listHits++; }
        else listMisses++;
        if (onProgress) onProgress(++done, repos.length);
        continue;
      }

      let prs = repoData.pullRequests.nodes.map(pr => mapGraphQLPR(repo, pr));
      let pageInfo = repoData.pullRequests.pageInfo;

      // Paginate within this repo if it has > 100 open PRs (rare)
      while (pageInfo.hasNextPage) {
        const [owner, name] = repo.split('/');
        try {
          const nextRes = await githubPost('/graphql', { query: `{
            repo: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
              pullRequests(states: OPEN, first: 100, after: ${JSON.stringify(pageInfo.endCursor)}) {
                nodes { ${GQL_PR_FIELDS} }
                pageInfo { hasNextPage endCursor }
              }
            }
          }` });
          if (nextRes.status !== 200) break;
          const nextData = JSON.parse(nextRes.body).data?.repo;
          if (!nextData) break;
          prs = prs.concat(nextData.pullRequests.nodes.map(pr => mapGraphQLPR(repo, pr)));
          pageInfo = nextData.pullRequests.pageInfo;
        } catch (_) { break; }
      }

      prListEtagCache.set(repo, { prs });
      allPrs = allPrs.concat(prs);
      listMisses++;
      if (onProgress) onProgress(++done, repos.length);
    }
  }

  return { prs: allPrs, listHits, listMisses };
}

// In-memory PR list cache (avoids re-fetching on every /api/prs hit during a session)
const prListCache = { prs: null, fetchedAt: 0, rateInfo: null };
const PR_LIST_TTL = 30 * 60 * 1000;
const PR_LIST_CACHE_FILE = process.env.PR_LIST_CACHE_FILE || '/data/pr-list-cache.json';
let prListFetchInFlight = null;   // dedup concurrent PR list fetches
let reviewBatchInFlight = false;  // guard against concurrent review batches

// Cache for review statuses to handle transient API failures
const reviewCache = new Map(); // key: 'owner/repo#number', value: { status, timestamp }
const CACHE_TTL = 30 * 60 * 1000; // 30 min — matches PR list TTL; review submit invalidates immediately
const CACHE_FILE = process.env.REVIEW_CACHE_FILE || '/data/review-cache.json';

// Ring buffer of the last 10 GitHub API (review-status REST batch) fetch durations (ms)
const ghFetchTimesMs = [];

app.use(express.json());
app.use(express.static('public'));



// Get current authenticated user (cached — identity doesn't change mid-session)
let _cachedUser = null;
let _cachedUserAt = 0;
let _cachedUserFailed = false;
let _lastLoggedUser = null;
async function getCurrentUser() {
  const age = Date.now() - _cachedUserAt;
  if (_cachedUserAt > 0 && age < (_cachedUserFailed ? 35 * 60 * 1000 : 10 * 60 * 1000)) {
    return _cachedUser;
  }
  // gh config requires no API call — use it first to avoid burning a REST request
  // (which can trigger the secondary rate limit circuit breaker on cold start)
  try {
    const { stdout } = await execAsync('gh config get -h github.com user');
    const login = stdout.trim();
    if (login) {
      _cachedUser = login;
      _cachedUserFailed = false;
      _cachedUserAt = Date.now();
      return _cachedUser;
    }
  } catch (_) {}
  // Fall back to REST only if gh config is unavailable
  try {
    const res = await githubGet('/user');
    if (res.status === 200) {
      _cachedUser = JSON.parse(res.body).login;
      _cachedUserFailed = false;
      _cachedUserAt = Date.now();
      return _cachedUser;
    }
  } catch (_) {}
  log.error('Error getting current user: all methods failed');
  _cachedUser = null;
  _cachedUserFailed = true;
  _cachedUserAt = Date.now();
  return null;
}

// Read subscribedRepos list from ghreport config.yaml or env var.
async function getSubscribedRepos() {
  const configPath = process.env.GHREPORT_CONFIG || '/root/.config/ghreport/config.yaml';
  try {
    const content = await fs.readFile(configPath, 'utf-8');
    const repos = [];
    let inSection = false;
    for (const line of content.split('\n')) {
      if (/^subscribedRepos:/.test(line)) { inSection = true; continue; }
      if (inSection) {
        const m = line.match(/^\s+-\s+(\S+)/);
        if (m) { repos.push(m[1]); continue; }
        if (/^\S/.test(line)) break;
      }
    }
    if (repos.length > 0) return { repos, source: configPath };
  } catch (_) { /* fall through */ }

  // Fall back to env var
  const envRepos = (process.env.subscribedRepos || '').split(/\s+/).filter(Boolean);
  if (envRepos.length > 0) return { repos: envRepos, source: 'env' };
  return { repos: [], source: null };
}

// ─── Persistent cache ────────────────────────────────────────────────────────

async function loadCacheFromDisk() {
  // Review cache
  try {
    const content = await fs.readFile(CACHE_FILE, 'utf-8');
    const entries = JSON.parse(content);
    let loaded = 0;
    for (const [key, entry] of Object.entries(entries)) {
      if (entry.timestamp && (Date.now() - entry.timestamp) < CACHE_TTL) {
        reviewCache.set(key, entry);
        loaded++;
      }
    }
    log.info(`Review cache: loaded ${loaded} valid entries from ${CACHE_FILE}`);
  } catch (_) { /* missing or corrupt — start fresh */ }

  // PR list cache — prevents GitHub calls immediately after a restart
  try {
    const raw = await fs.readFile(PR_LIST_CACHE_FILE, 'utf-8');
    const saved = JSON.parse(raw);
    if (saved.prs && saved.fetchedAt && (Date.now() - saved.fetchedAt) < PR_LIST_TTL) {
      prListCache.prs = saved.prs;
      prListCache.fetchedAt = saved.fetchedAt;
      prListCache.rateInfo = saved.rateInfo || null;
      log.info(`PR list cache: loaded ${saved.prs.length} PRs from ${PR_LIST_CACHE_FILE}`);
    }
  } catch (_) { /* missing or corrupt — start fresh */ }
}

async function saveCacheToDisk() {
  try {
    const entries = Object.fromEntries(reviewCache.entries());
    await fs.writeFile(CACHE_FILE, JSON.stringify(entries));
  } catch (err) {
    log.warn('Could not save review cache to disk:', err.message);
  }
}

async function savePrListCacheToDisk() {
  try {
    await fs.writeFile(PR_LIST_CACHE_FILE, JSON.stringify({
      prs: prListCache.prs,
      fetchedAt: prListCache.fetchedAt,
      rateInfo: prListCache.rateInfo,
    }));
  } catch (err) {
    log.warn('Could not save PR list cache to disk:', err.message);
  }
}

// ─── Review data processing ───────────────────────────────────────────────────

function processReviewData(data, username) {
  const prMeta = {
    title: data.title,
    author: data.author,
    state: data.state,
    reviewDecision: data.reviewDecision,
    isDraft: data.isDraft || false,
  };

  const reviews = data.reviews?.nodes || data.reviews || [];
  if (!Array.isArray(reviews) || reviews.length === 0) {
    return { hasReviewed: false, updatedAt: data.updatedAt, prMeta };
  }

  const allUserReviews = reviews.filter(r => r.author?.login === username);
  const activeReviews = allUserReviews
    .filter(r => r.state !== 'DISMISSED')
    .sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));

  if (activeReviews.length > 0) {
    const latest = activeReviews[0];
    return { hasReviewed: true, state: latest.state, submittedAt: latest.submittedAt, updatedAt: data.updatedAt, prMeta };
  } else if (allUserReviews.length > 0) {
    return { hasReviewed: false, updatedAt: data.updatedAt, allDismissed: true, prMeta };
  }
  return { hasReviewed: false, updatedAt: data.updatedAt, prMeta };
}

// ─── GraphQL review batch ─────────────────────────────────────────────────────
// Fetches PR state, reviews, CI status, and merge state for a batch of PRs in
// a single GraphQL request. 50 PRs → 1 request instead of 150 REST calls.
// GraphQL is not subject to the same secondary rate limit as REST.

const GQL_REVIEW_FIELDS = `
  title isDraft state author { login } createdAt updatedAt
  reviewDecision headRefOid mergeable
  reviews(last: 10) { nodes { author { login } state submittedAt } }
  statusCheckRollup { state }
`;

async function fetchReviewStatusGraphQL(prs, username) {
  if (prs.length === 0) return { results: {} };

  const results = {};
  const batches = [];
  for (let i = 0; i < prs.length; i += GQL_BATCH_SIZE) {
    batches.push(prs.slice(i, i + GQL_BATCH_SIZE));
  }

  for (const batch of batches) {
    const query = '{ ' + batch.map((pr, i) => {
      const [owner, name] = pr.repo.split('/');
      return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
        pullRequest(number: ${pr.number}) { ${GQL_REVIEW_FIELDS} }
      }`;
    }).join('\n') + ' }';

    let gqlData = null;
    try {
      const res = await githubPost('/graphql', { query });
      if (res.status === 200) {
        const parsed = JSON.parse(res.body);
        if (parsed.data) gqlData = parsed.data;
        if (parsed.errors) log.warn('Review GraphQL errors:', parsed.errors.map(e => e.message).join('; '));
      } else {
        log.warn(`Review GraphQL batch HTTP ${res.status}`);
      }
    } catch (err) {
      log.warn('Review GraphQL batch error:', err.message);
    }

    for (let i = 0; i < batch.length; i++) {
      const pr = batch[i];
      const key = `${pr.repo}#${pr.number}`;
      const prData = gqlData?.[`r${i}`]?.pullRequest;
      if (!prData) continue;

      const rawReviews = prData.reviews?.nodes || [];
      const allUserReviews = rawReviews.filter(r => r.author?.login === username);
      const activeReviews = allUserReviews
        .filter(r => r.state !== 'DISMISSED')
        .sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));

      const ciRaw = prData.statusCheckRollup?.state;
      const ciStatus = ciRaw
        ? { state: (ciRaw === 'SUCCESS') ? 'SUCCESS' : (ciRaw === 'FAILURE' || ciRaw === 'ERROR') ? 'FAILURE' : 'PENDING' }
        : null;

      const mergeableMap = { MERGEABLE: 'clean', CONFLICTING: 'dirty', UNKNOWN: 'unknown' };
      const prMeta = {
        title: prData.title,
        author: prData.author,
        state: prData.state === 'MERGED' ? 'MERGED' : prData.state === 'CLOSED' ? 'CLOSED' : 'OPEN',
        reviewDecision: prData.reviewDecision || null,
        isDraft: prData.isDraft || false,
        createdAt: prData.createdAt || null,
        mergeableState: mergeableMap[prData.mergeable] || null,
        ciStatus,
      };

      let status;
      if (activeReviews.length > 0) {
        const latest = activeReviews[0];
        status = { hasReviewed: true, state: latest.state, submittedAt: latest.submittedAt, updatedAt: prData.updatedAt, prMeta };
      } else if (allUserReviews.length > 0) {
        status = { hasReviewed: false, updatedAt: prData.updatedAt, allDismissed: true, prMeta };
      } else {
        status = { hasReviewed: false, updatedAt: prData.updatedAt, prMeta };
      }

      reviewCache.set(key, { status, timestamp: Date.now() });
      results[key] = status;
    }
  }

  const fetched = Object.keys(results).length;
  const errors = prs.length - fetched;
  log.info(`GraphQL reviews: ${fetched} fetched, ${errors} errors — ${prs.length} misses total`);
  return { results };
}

// ─── REST + ETag per-PR review fetch (kept as fallback) ───────────────────────

async function fetchReviewStatusRest(prs, username) {
  if (prs.length === 0) return { results: {}, restErrors: new Set() };

  const limit = pLimit(3);
  const results = {};
  const restErrors = new Set(); // keys that failed — callers should use gh fallback
  let fetched = 0, notModified = 0, errors = 0;

  const PR_TIMEOUT_MS = 20000;
  await Promise.all(prs.map(pr => limit(async () => {
    const [owner, repo] = pr.repo.split('/');
    const key = `${pr.repo}#${pr.number}`;
    const cached = reviewCache.get(key); // may be stale — that's why it's a miss

    try {
      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`PR timeout: ${key}`)), PR_TIMEOUT_MS)
      );
      await Promise.race([timeout, (async () => {
      const prHeaders = cached?.prEtag ? { 'If-None-Match': cached.prEtag } : {};
      // reviewsEtag is only set for single-page responses; null means multi-page (always re-fetch)
      const rvHeaders = cached?.reviewsEtag ? { 'If-None-Match': cached.reviewsEtag } : {};

      const headSha = cached?.headSha || pr.headSha;
      // Sequential to cap concurrent GitHub requests at pLimit(3) total — parallel
      // would multiply to 3× concurrency and re-trigger the secondary rate limit.
      const prRes  = await githubGet(`/repos/${owner}/${repo}/pulls/${pr.number}`, prHeaders);
      const rvRes1 = await githubGet(`/repos/${owner}/${repo}/pulls/${pr.number}/reviews?per_page=100`, rvHeaders);
      const ciRes  = headSha ? await githubGet(`/repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=100`) : null;

      // Paginate reviews if there are more pages
      let rawReviews, newReviewsEtag;
      if (rvRes1.status === 304) {
        rawReviews = cached?.rawReviews || [];
        newReviewsEtag = cached?.reviewsEtag;
      } else if (rvRes1.status === 200) {
        rawReviews = JSON.parse(rvRes1.body).map(r => ({ user: r.user, state: r.state, submitted_at: r.submitted_at }));
        let nextPath = parseNextLink(rvRes1.link);
        while (nextPath) {
          const nextRes = await githubGet(nextPath);
          if (nextRes.status !== 200) break;
          rawReviews = rawReviews.concat(JSON.parse(nextRes.body).map(r => ({ user: r.user, state: r.state, submitted_at: r.submitted_at })));
          nextPath = parseNextLink(nextRes.link);
        }
        // Only store an ETag when there's a single page — multi-page ETags only cover page 1
        newReviewsEtag = parseNextLink(rvRes1.link) ? null : rvRes1.etag;
      } else {
        rawReviews = cached?.rawReviews || [];
        newReviewsEtag = cached?.reviewsEtag;
      }

      if (prRes.status === 304 && rvRes1.status === 304) {
        // Nothing changed — refresh TTL so cache stays warm
        if (cached) reviewCache.set(key, { ...cached, timestamp: Date.now() });
        notModified++;
        return;
      }

      const rawPr = prRes.status === 200
        ? (() => { const d = JSON.parse(prRes.body); return { title: d.title, user: d.user, state: d.state, draft: d.draft, merged: d.merged, updated_at: d.updated_at, created_at: d.created_at, review_decision: d.review_decision, mergeable_state: d.mergeable_state, head_sha: d.head?.sha }; })()
        : cached?.rawPr;

      if (!rawPr) { errors++; restErrors.add(key); return; }

      const currentHeadSha = rawPr.head_sha || headSha;
      const checkRuns = ciRes?.status === 200
        ? JSON.parse(ciRes.body).check_runs || []
        : (cached?.checkRuns || []);
      const ciStatus = parseCiStatus(checkRuns);

      const prMeta = {
        title: rawPr.title,
        author: { login: rawPr.user?.login },
        state: rawPr.merged ? 'MERGED' : (rawPr.state === 'closed' ? 'CLOSED' : 'OPEN'),
        reviewDecision: rawPr.review_decision || null,
        isDraft: rawPr.draft || false,
        createdAt: rawPr.created_at || null,
        mergeableState: rawPr.mergeable_state || null,
        ciStatus,
      };

      const allUserReviews = rawReviews.filter(r => r.user?.login === username);
      const activeReviews = allUserReviews
        .filter(r => r.state !== 'DISMISSED')
        .sort((a, b) => new Date(b.submitted_at) - new Date(a.submitted_at));

      let status;
      if (activeReviews.length > 0) {
        const latest = activeReviews[0];
        status = { hasReviewed: true, state: latest.state, submittedAt: latest.submitted_at, updatedAt: rawPr.updated_at, prMeta };
      } else if (allUserReviews.length > 0) {
        status = { hasReviewed: false, updatedAt: rawPr.updated_at, allDismissed: true, prMeta };
      } else {
        status = { hasReviewed: false, updatedAt: rawPr.updated_at, prMeta };
      }

      reviewCache.set(key, {
        status,
        timestamp: Date.now(),
        prEtag:      prRes.etag ?? cached?.prEtag,
        reviewsEtag: newReviewsEtag,
        rawPr,
        rawReviews,
        headSha: currentHeadSha,
        checkRuns,
      });
      results[key] = status;
      fetched++;
      })()]);
    } catch (err) {
      log.error(`REST fetch error for ${key}: ${err.message}`);
      errors++;
      restErrors.add(key);
    }
  })));

  log.info(`REST+ETag: ${fetched} fetched, ${notModified} not-modified (304), ${errors} errors — ${prs.length} misses total`);
  return { results, restErrors };
}

// ─── Per-PR review check (used for post-submit refresh and stale fallback) ────

// Check if current user has reviewed a PR and get updatedAt (with caching and retry)
async function checkUserReview(owner, repo, number, username, retries = 2) {
  const cacheKey = `${owner}/${repo}#${number}`;

  // Check cache first
  const cached = reviewCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp) < CACHE_TTL) {
    log.info(`PR ${cacheKey}: Using cached review status (age: ${Math.round((Date.now() - cached.timestamp) / 1000)}s)`);
    return { ...cached.status, cachedAt: cached.timestamp };
  }
  
  try {
    const { stdout } = await execAsync(
      `gh pr view ${number} --repo ${owner}/${repo} --json reviews,updatedAt,title,author,state,reviewDecision,isDraft`,
      { timeout: 10000 }
    );
    const data = JSON.parse(stdout);

    let result;
    
    if (data.reviews && Array.isArray(data.reviews) && data.reviews.length > 0) {
      // Find the most recent NON-DISMISSED review by this user
      const userReviews = data.reviews
        .filter(r => r.author && r.author.login && r.author.login === username)
        .filter(r => r.state !== 'DISMISSED') // Exclude dismissed reviews
        .sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
      
      // Log all reviews for debugging
      const allUserReviews = data.reviews.filter(r => r.author && r.author.login && r.author.login === username);
      if (allUserReviews.length > 0) {
        log.info(`PR ${owner}/${repo}#${number}: All reviews by ${username}: ${allUserReviews.map(r => `${r.state} (${r.submittedAt})`).join(', ')}`);
      }
      
      const prMeta = { title: data.title, author: data.author, state: data.state, reviewDecision: data.reviewDecision, isDraft: data.isDraft || false };

      if (userReviews.length > 0) {
        const latestReview = userReviews[0];
        log.info(`PR ${owner}/${repo}#${number}: Using review state: ${latestReview.state} from ${latestReview.submittedAt}`);
        result = {
          hasReviewed: true,
          state: latestReview.state, // APPROVED, CHANGES_REQUESTED, COMMENTED
          submittedAt: latestReview.submittedAt,
          updatedAt: data.updatedAt,
          prMeta
        };
      } else if (allUserReviews.length > 0) {
        // All reviews were dismissed - treat as not reviewed
        log.info(`PR ${owner}/${repo}#${number}: All reviews by ${username} were dismissed`);
        result = { hasReviewed: false, updatedAt: data.updatedAt, allDismissed: true, prMeta };
      } else {
        result = { hasReviewed: false, updatedAt: data.updatedAt, prMeta };
      }
    } else {
      const prMeta = { title: data.title, author: data.author, state: data.state, reviewDecision: data.reviewDecision, isDraft: data.isDraft || false };
      result = { hasReviewed: false, updatedAt: data.updatedAt, prMeta };
    }
    
    // Cache successful result
    const now = Date.now();
    reviewCache.set(cacheKey, { status: result, timestamp: now });
    return { ...result, cachedAt: now };
    
  } catch (error) {
    // Handle different error types
    if (error.message.includes('404') || error.message.includes('403') || error.message.includes('Not Found')) {
      const result = { hasReviewed: false, updatedAt: null };
      reviewCache.set(cacheKey, { status: result, timestamp: Date.now() });
      return result;
    }
    
    // Connection errors - retry with exponential backoff
    if ((error.message.includes('connection refused') || error.message.includes('ECONNREFUSED') || 
         error.message.includes('timeout')) && retries > 0) {
      const delay = (3 - retries) * 1000; // 1s, 2s
      log.info(`PR ${cacheKey}: Connection error, retrying in ${delay}ms (${retries} retries left)...`);
      await new Promise(resolve => setTimeout(resolve, delay));
      return checkUserReview(owner, repo, number, username, retries - 1);
    }
    
    // If we have cached data (even if expired), use it as fallback
    if (cached) {
      log.warn(`PR ${cacheKey}: Using stale cache due to error (age: ${Math.round((Date.now() - cached.timestamp) / 1000)}s)`);
      return { ...cached.status, stale: true, cachedAt: cached.timestamp };
    }
    
    log.error(`Error checking review for PR ${owner}/${repo}#${number}:`, error.message);
    return { hasReviewed: false, updatedAt: null, error: true };
  }
}

// API Endpoints
app.get('/api/repos', async (req, res) => {
  try {
    const { repos, source } = await getSubscribedRepos();
    res.json({ success: true, repos: repos.sort(), source });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Add a repo to the ghreport config.yaml subscribedRepos list
app.post('/api/repos', async (req, res) => {
  const { repo } = req.body || {};
  if (!repo || !/^[^/]+\/[^/]+$/.test(repo)) {
    return res.status(400).json({ success: false, error: 'Invalid repo format (expected owner/name)' });
  }
  const configPath = process.env.GHREPORT_CONFIG || '/root/.config/ghreport/config.yaml';
  try {
    const { repos } = await getSubscribedRepos();
    if (repos.includes(repo)) return res.json({ success: true, repos: repos.sort(), alreadyExists: true });
    let content = '';
    try { content = await fs.readFile(configPath, 'utf-8'); } catch (_) {}
    if (/^subscribedRepos:/m.test(content)) {
      // Find the end of the subscribedRepos block and insert there
      content = content.replace(/(subscribedRepos:[\s\S]*?)(\n(?=\S)|\n*$)/, (_, block, tail) => {
        return block.trimEnd() + `\n  - ${repo}` + tail;
      });
    } else {
      content = content.trimEnd() + `\nsubscribedRepos:\n  - ${repo}\n`;
    }
    await fs.writeFile(configPath, content, 'utf-8');
    const updated = (await getSubscribedRepos()).repos;
    res.json({ success: true, repos: updated.sort() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Remove a repo from the ghreport config.yaml subscribedRepos list
app.delete('/api/repos/:owner/:name', async (req, res) => {
  const repo = `${req.params.owner}/${req.params.name}`;
  const configPath = process.env.GHREPORT_CONFIG || '/root/.config/ghreport/config.yaml';
  try {
    let content = '';
    try { content = await fs.readFile(configPath, 'utf-8'); } catch (_) {}
    const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const before = content;
    content = content.replace(new RegExp(`^[ \\t]*-[ \\t]+${escaped}[ \\t]*\\n?`, 'm'), '');
    if (content === before) return res.json({ success: true, repos: (await getSubscribedRepos()).repos.sort(), notFound: true });
    await fs.writeFile(configPath, content, 'utf-8');
    const updated = (await getSubscribedRepos()).repos;
    res.json({ success: true, repos: updated.sort() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

let _cachedTeamMembers = null;
let _cachedTeamMembersAt = 0;
const TEAM_ORG = 'Bandwidth';
const TEAM_SLUG = 'band-platform-paas';

app.get('/api/team-members', async (req, res) => {
  try {
    if (_cachedTeamMembers && (Date.now() - _cachedTeamMembersAt) < 60 * 60 * 1000) {
      return res.json({ success: true, members: _cachedTeamMembers });
    }
    const r = await githubGet(`/orgs/${TEAM_ORG}/teams/${TEAM_SLUG}/members`);
    if (r.status === 200) {
      _cachedTeamMembers = JSON.parse(r.body).map(m => m.login);
      _cachedTeamMembersAt = Date.now();
      return res.json({ success: true, members: _cachedTeamMembers });
    }
    throw new Error(`HTTP ${r.status}`);
  } catch (error) {
    log.error('Error fetching team members:', error.message);
    // Return stale cache on error rather than empty list
    if (_cachedTeamMembers) return res.json({ success: true, members: _cachedTeamMembers });
    res.status(500).json({ success: false, error: error.message, members: [] });
  }
});

const prTemplateCache = new Map(); // repo → { content, fetchedAt }
const PR_TEMPLATE_TTL = 60 * 60 * 1000; // 1 hour
const PR_TEMPLATE_PATHS = [
  '.github/PULL_REQUEST_TEMPLATE.md',
  '.github/pull_request_template.md',
  'PULL_REQUEST_TEMPLATE.md',
];

app.get('/api/pr-template/:owner/:repo', async (req, res) => {
  const { owner, repo } = req.params;
  const key = `${owner}/${repo}`;
  const cached = prTemplateCache.get(key);
  if (cached && (Date.now() - cached.fetchedAt) < PR_TEMPLATE_TTL) {
    return res.json({ success: true, content: cached.content });
  }
  for (const path of PR_TEMPLATE_PATHS) {
    try {
      const r = await githubGet(`/repos/${owner}/${repo}/contents/${path}`);
      if (r.status === 200) {
        const data = JSON.parse(r.body);
        const content = Buffer.from(data.content, 'base64').toString('utf-8');
        prTemplateCache.set(key, { content, fetchedAt: Date.now() });
        return res.json({ success: true, content });
      }
    } catch (_) {}
  }
  prTemplateCache.set(key, { content: null, fetchedAt: Date.now() });
  res.json({ success: true, content: null });
});

app.get('/api/user', async (req, res) => {
  try {
    const username = await getCurrentUser();
    res.json({ success: true, username });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/prs', async (req, res) => {
  try {
    let prs;
    const forceReviewRefresh = req.query.force === '1';

    // Prefer in-memory cache (populated by the SSE refresh).
    // Serve stale cache rather than auto-fetching — only Refresh Data (SSE) should
    // pull fresh data from GitHub. This keeps /api/prs silent when Auto is off.
    if (prListCache.prs) {
      prs = prListCache.prs;
    } else {
      const { repos } = await getSubscribedRepos();
      if (repos.length > 0) {
        // No cache at all (cold start) — fetch once to populate
        if (!prListFetchInFlight) {
          prListFetchInFlight = fetchAllOpenPRsFromGitHub(repos, null)
            .finally(() => { prListFetchInFlight = null; });
        }
        const result = await prListFetchInFlight;
        prs = result.prs;
        if (prs.length === 0 && prListCache.prs && prListCache.prs.length > 0) {
          log.warn(`fetchAllOpenPRs returned 0; keeping cached ${prListCache.prs.length} PRs`);
          prs = prListCache.prs;
        } else {
          prListCache.prs = prs;
          prListCache.fetchedAt = Date.now();
          savePrListCacheToDisk();
        }
        if (prListCache.rateInfo) {
          prListCache.rateInfo.listHits = result.listHits;
          prListCache.rateInfo.listMisses = result.listMisses;
        }
      }
    }
    
    // Get current user and check reviews
    const currentUser = await getCurrentUser();
    if (currentUser !== _lastLoggedUser) {
      log.info(`Current authenticated user: ${currentUser}`);
      _lastLoggedUser = currentUser;
    }
    
    let hitCount = 0, missCount = 0, ghFetchMs = 0;

    if (currentUser) {
      const now = Date.now();

      // Split PRs into cache hits and misses.
      // forceReviewRefresh treats everything as a miss so ETags still run but stale
      // data is never served — picks up reviews submitted directly on GitHub.
      const hits = {};
      const misses = [];
      for (const pr of prs) {
        const key = `${pr.repo}#${pr.number}`;
        const cached = reviewCache.get(key);
        if (!forceReviewRefresh && cached && (now - cached.timestamp) < CACHE_TTL) {
          hits[key] = { ...cached.status, cachedAt: cached.timestamp };
        } else {
          misses.push(pr);
        }
      }
      hitCount = Object.keys(hits).length;
      missCount = misses.length;
      // Cap per-call refresh at 20 PRs — spreads cold-start load across reloads
      // instead of firing 135×3 REST calls at once and hitting the secondary rate limit.
      // Stale entries outside the cap are served from cache; they'll refresh next call.
      const MAX_REVIEW_BATCH = 20;
      const missesToFetch = misses.slice(0, MAX_REVIEW_BATCH);
      const deferred = misses.length - missesToFetch.length;
      const cacheNote = hitCount === 0 && missCount > 0 ? ' (cold)' : '';
      const fetchNote = deferred > 0 ? `, ${deferred} deferred` : '';
      log.info(`Review cache: ${hitCount} hits, ${missCount} misses — fetching ${missesToFetch.length}${fetchNote}${cacheNote}`);

      // Fetch misses via GraphQL batch — 20 PRs → 1 request instead of 60 REST calls.
      // Skip if another batch is already running — serve stale cache for this request.
      const ghFetchStart = Date.now();
      let gqlResults = {};
      if (missesToFetch.length > 0 && !reviewBatchInFlight) {
        reviewBatchInFlight = true;
        try {
          ({ results: gqlResults } = await fetchReviewStatusGraphQL(missesToFetch, currentUser));
          ghFetchMs = Date.now() - ghFetchStart;
        } finally {
          reviewBatchInFlight = false;
        }
      } else if (missesToFetch.length > 0) {
        log.info(`Review batch already in flight — serving cached data for ${missesToFetch.length} misses`);
      }

      // GraphQL results go directly into hits; anything not returned falls through to gh fallback.
      for (const pr of missesToFetch) {
        const key = `${pr.repo}#${pr.number}`;
        if (gqlResults[key]) hits[key] = { ...gqlResults[key], cachedAt: Date.now() };
      }

      // For anything GraphQL didn't return (repo not found, partial error, etc.)
      // fall back to gh pr view which uses the gh CLI.
      const stillMissing = missesToFetch.filter(pr => !hits[`${pr.repo}#${pr.number}`]);
      if (stillMissing.length > 0) {
        log.info(`Falling back to gh pr view for ${stillMissing.length} PRs`);
        await Promise.all(stillMissing.map(async pr => {
          const [owner, repo] = pr.repo.split('/');
          const key = `${pr.repo}#${pr.number}`;
          try {
            const status = await checkUserReview(owner, repo, pr.number, currentUser);
            hits[key] = status;
          } catch (_) {}
        }));
      }

      // Save updated cache to disk (non-blocking)
      if (missesToFetch.length > 0) {
        saveCacheToDisk();
        ghFetchTimesMs.push(ghFetchMs);
        if (ghFetchTimesMs.length > 10) ghFetchTimesMs.shift();
      }

      // Apply review statuses to PRs
      prs = prs.map(pr => {
        const key = `${pr.repo}#${pr.number}`;
        const reviewStatus = hits[key] || { hasReviewed: false };
        if (reviewStatus.updatedAt) pr.updatedAt = reviewStatus.updatedAt;
        if (reviewStatus.prMeta) {
          if (reviewStatus.prMeta.title) pr.title = reviewStatus.prMeta.title;
          if (reviewStatus.prMeta.author) pr.author = reviewStatus.prMeta.author;
          if (reviewStatus.prMeta.state) pr.state = reviewStatus.prMeta.state;
          if (reviewStatus.prMeta.isDraft !== undefined) pr.isDraft = reviewStatus.prMeta.isDraft;
          if (reviewStatus.prMeta.createdAt) pr.createdAt = reviewStatus.prMeta.createdAt;
          if (reviewStatus.prMeta.mergeableState) pr.mergeableState = reviewStatus.prMeta.mergeableState;
          if ('ciStatus' in reviewStatus.prMeta) pr.ciStatus = reviewStatus.prMeta.ciStatus;
        }
        return { ...pr, reviewStatus };
      });
    }
    
    const ghAvgMs = ghFetchTimesMs.length > 0
      ? Math.round(ghFetchTimesMs.reduce((a, b) => a + b, 0) / ghFetchTimesMs.length)
      : null;
    res.json({
      success: true, prs, currentUser,
      perf: {
        ghFetchMs: missCount > 0 ? ghFetchMs : null,
        ghAvgMs,
        ghSamples: ghFetchTimesMs.length,
        cacheHits: hitCount,
        cacheMisses: missCount,
        rateInfo: prListCache.rateInfo ? {
          ...prListCache.rateInfo,
          rest: _lastKnownRL.remaining !== null ? { ..._lastKnownRL } : prListCache.rateInfo.rest,
        } : null,
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/pr/:owner/:repo/:number', async (req, res) => {
  try {
    const { owner, repo, number } = req.params;
    const { stdout } = await execAsync(
      `gh pr view ${number} --repo ${owner}/${repo} --json title,body,state,author,url,commits,reviews,statusCheckRollup`
    );
    res.json({ success: true, pr: JSON.parse(stdout) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Fetch PR diff via git smart-HTTP (separate service from REST API — not affected by
// the REST rate limit ban on user 15072). Uses per-repo bare cache dirs so repeat
// views are incremental fetches rather than full clones.
async function fetchDiffViaGit(owner, repo, number) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const cacheDir = `/data/diff-cache/${owner}__${repo}`;
  const remote = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;

  // Init bare repo with named remote (required for lazy blob promisor fetch)
  try { await execAsync(`git -C "${cacheDir}" rev-parse`); } catch (_) {
    await execAsync(`git init -q --bare "${cacheDir}"`);
    await execAsync(`git -C "${cacheDir}" remote add origin "${remote}"`);
  }

  // Try merge ref first (works for non-conflicting open PRs)
  try {
    await execAsync(
      `git -C "${cacheDir}" fetch -q --depth=2 --filter=blob:none origin "refs/pull/${number}/merge"`,
      { timeout: 30000 }
    );
    const { stdout } = await execAsync(
      `git -C "${cacheDir}" diff FETCH_HEAD~1 FETCH_HEAD`,
      { timeout: 30000, maxBuffer: 20 * 1024 * 1024 }
    );
    return stdout;
  } catch (_) {}

  // Fallback: fetch head + base, compute merge-base diff
  const { stdout: prJson } = await execAsync(
    `gh pr view ${number} --repo ${owner}/${repo} --json baseRefName,headRefOid`,
    { timeout: 15000 }
  );
  const { baseRefName, headRefOid } = JSON.parse(prJson);
  await execAsync(
    `git -C "${cacheDir}" fetch -q --filter=blob:none origin "refs/pull/${number}/head:refs/pr/${number}" "+refs/heads/${baseRefName}:refs/base/${baseRefName}"`,
    { timeout: 30000 }
  );
  const { stdout: mbOut } = await execAsync(
    `git -C "${cacheDir}" merge-base "refs/base/${baseRefName}" "refs/pr/${number}"`,
    { timeout: 10000 }
  );
  const mergeBase = mbOut.trim();
  const { stdout } = await execAsync(
    `git -C "${cacheDir}" diff "${mergeBase}" "refs/pr/${number}"`,
    { timeout: 30000, maxBuffer: 20 * 1024 * 1024 }
  );
  return stdout;
}

app.get('/api/pr/:owner/:repo/:number/diff', async (req, res) => {
  const { owner, repo, number } = req.params;
  try {
    const diff = await fetchDiffViaGit(owner, repo, number);
    res.json({ success: true, diff });
  } catch (error) {
    log.error(`Diff fetch failed for ${owner}/${repo}#${number}:`, error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/pr/:owner/:repo/:number/checkout', async (req, res) => {
  try {
    const { owner, repo, number } = req.params;
    const { stdout, stderr } = await execAsync(`gh pr checkout ${number} --repo ${owner}/${repo}`);
    res.json({ success: true, output: stdout || stderr });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/pr/:owner/:repo/:number/comment', async (req, res) => {
  try {
    const { owner, repo, number } = req.params;
    const { body } = req.body;
    
    if (!body) {
      return res.status(400).json({ success: false, error: 'Comment body required' });
    }
    
    const { stdout } = await execAsync(
      `gh pr comment ${number} --repo ${owner}/${repo} --body ${JSON.stringify(body)}`
    );
    res.json({ success: true, output: stdout });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/pr/:owner/:repo/:number/review', async (req, res) => {
  try {
    const { owner, repo, number } = req.params;
    const { action, body } = req.body; // action: approve, request-changes, comment
    
    if (!action || !['approve', 'request-changes', 'comment'].includes(action)) {
      return res.status(400).json({ success: false, error: 'Valid action required' });
    }
    
    let cmd = `gh pr review ${number} --repo ${owner}/${repo} --${action}`;
    if (body) {
      cmd += ` --body ${JSON.stringify(body)}`;
    }
    
    log.info(`Executing review command: ${cmd}`);
    const { stdout, stderr } = await execAsync(cmd);
    log.info(`Review command output: ${stdout}`);
    if (stderr) log.warn(`Review command stderr: ${stderr}`);

    // Update cache immediately with the known new state — avoids a gh pr view
    // round-trip on the next fetch for repos that can't reach GitHub directly.
    const cacheKey = `${owner}/${repo}#${number}`;
    const existing = reviewCache.get(cacheKey);
    const stateMap = { approve: 'APPROVED', 'request-changes': 'CHANGES_REQUESTED', comment: 'COMMENTED' };
    const newStatus = {
      hasReviewed: action !== 'comment' ? true : (existing?.status?.hasReviewed || false),
      state: stateMap[action],
      submittedAt: new Date().toISOString(),
      updatedAt: existing?.status?.updatedAt || null,
      prMeta: existing?.status?.prMeta || null,
    };
    reviewCache.set(cacheKey, { status: newStatus, timestamp: Date.now(), prEtag: existing?.prEtag || null, reviewsEtag: null, rawPr: existing?.rawPr || null, rawReviews: null });
    log.info(`Updated cache for ${cacheKey} with state ${newStatus.state}`);

    res.json({ success: true, output: stdout });
  } catch (error) {
    log.error(`Review command failed: ${error.message}`);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/metrics', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'metrics.html'));
});

app.get('/api/rate-limit', (req, res) => {
  res.json({
    success: true,
    fromHeaders: true,
    rl: _lastKnownRL.remaining !== null ? _lastKnownRL : null,
    cached: prListCache.rateInfo || null,
  });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/api/version', (req, res) => {
  const version = process.env.APP_VERSION || require('./package.json').version;
  res.json({ version });
});

// SSE endpoint for PR list refresh — now uses concurrent GraphQL instead of ghreport binary
app.get('/api/refresh-ghreport-stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const sendEvent = (data) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  const sendProgress = (percent, message) => sendEvent({ progress: percent, message });

  let aborted = false;
  req.on('close', () => { aborted = true; });

  try {
    const { repos } = await getSubscribedRepos();
    if (repos.length === 0) {
      sendEvent({ error: true, message: 'No repos configured in ghreport config.' });
      res.end();
      return;
    }

    sendProgress(2, `Querying ${repos.length} repos via GitHub GraphQL...`);

    const { prs, listHits, listMisses } = await fetchAllOpenPRsFromGitHub(repos, (done, total) => {
      if (!aborted) {
        const pct = Math.round(2 + (done / total) * 93);
        sendProgress(pct, `${done}/${total} repos fetched...`);
      }
    });

    if (aborted) return;

    // Use last-known rate limit from response headers (GH Support: more accurate than /rate_limit endpoint)
    const restRL = _lastKnownRL.remaining !== null ? { ..._lastKnownRL } : null;

    // Guard: don't overwrite a healthy cache with an empty result — GitHub network blip
    if (prs.length === 0 && prListCache.prs && prListCache.prs.length > 0) {
      log.warn(`Refresh returned 0 PRs but cache has ${prListCache.prs.length}; keeping old cache`);
      sendProgress(100, `Refresh returned 0 PRs — keeping previous ${prListCache.prs.length} PRs`);
      res.write(`data: ${JSON.stringify({ complete: true, prCount: prListCache.prs.length, warn: 'zero_prs_rejected' })}\n\n`);
      res.end();
      return;
    }

    // Update in-memory cache and persist so restarts don't force an immediate GitHub fetch
    prListCache.prs = prs;
    prListCache.fetchedAt = Date.now();
    prListCache.rateInfo = { listHits, listMisses, rest: restRL, fetchedAt: Date.now() };
    savePrListCacheToDisk();

    // Write ghreport-format file for any external tooling that reads it
    const outputPath = process.env.GHREPORT_OUTPUT;
    if (outputPath) {
      const content = prs.map(pr =>
        `${pr.url}: createdAt ${new Date(pr.createdAt).toISOString()}`
      ).join('\n') + '\n';
      await fs.writeFile(outputPath, content, 'utf-8').catch(e =>
        log.warn('Could not write ghreport output file:', e.message)
      );
    }

    const coldLabel = listHits === 0 ? ' (cold start)' : '';
    log.info(`PR list fetch complete. Found ${prs.length} open PRs across ${repos.length} repos (${listHits} cached / ${listMisses} fetched${coldLabel}).`);
    sendProgress(100, `Complete! Found ${prs.length} open PRs (${listHits}/${repos.length} repos unchanged).`);
    sendEvent({ success: true, prCount: prs.length, complete: true });

  } catch (error) {
    log.error('GitHub GraphQL fetch failed:', error.message);
    sendEvent({ error: true, message: error.message });
    res.end();
  }
});


const server = process.env.NODE_ENV !== 'test' ? app.listen(PORT, '0.0.0.0', () => {
  const version = process.env.APP_VERSION || require('./package.json').version;
  log.info(`PR Dashboard v${version} running on http://localhost:${PORT}`);
  log.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
  loadCacheFromDisk();
}) : null;

function shutdown(signal) {
  log.info(`${signal} received — shutting down gracefully`);
  server.close(() => {
    log.info('HTTP server closed');
    process.exit(0);
  });
  // Force-exit if connections don't drain within 10s
  setTimeout(() => { log.error('Shutdown timeout — forcing exit'); process.exit(1); }, 10000);
}
if (process.env.NODE_ENV !== 'test') {
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

// Export utilities for testing (no-op in production)
if (typeof module !== 'undefined') {
  module.exports = { parseCiStatus, parseNextLink, app };
}
