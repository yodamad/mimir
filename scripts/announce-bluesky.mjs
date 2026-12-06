// Posts to Bluesky for every entity or mythology added between two commits.
//
// Every post is written under a deterministic record key, so re-running this job
// (or retrying it after a mid-sequence failure) skips what was already announced
// instead of posting it a second time. The post record *is* that marker: deleting
// a post on Bluesky frees its key, and a later re-run would publish it again.
//
// Re-running only covers a run that was started; a run cancelled by the
// `pages` concurrency group never retries, and its additions fall out of every
// later diff. See the note in .github/workflows/deploy.yml.
//
// Usage: node scripts/announce-bluesky.mjs <before-sha> <after-sha>
// Env:   BLUESKY_HANDLE, BLUESKY_APP_PASSWORD (skips posting when unset)
//        DRY_RUN=1 prints the posts instead of sending them.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'

const SITE_URL = 'https://mimir.yodamad.fr/'
const PDS_URL = 'https://bsky.social'
const COLLECTION = 'app.bsky.feed.post'
const MAX_ENTITY_POSTS = 5
const MAX_POST_GRAPHEMES = 300

const [before, after] = process.argv.slice(2)
const dryRun = process.env.DRY_RUN === '1'

function gitShow(sha, path) {
  try {
    return execFileSync('git', ['show', `${sha}:${path}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

/**
 * True when the diff `before..after` is meaningful. Without this check a missing
 * `before` (force-pushed, garbage-collected) makes every gitShow() return null,
 * which reads as "every mythology is new". Ancestry rather than mere existence,
 * because a force-pushed tip often survives on some other branch and comparing
 * across unrelated lineages is just as wrong.
 */
function isAncestor(sha, descendant) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', sha, descendant], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Full sha for `rev`, so a key derived from it doesn't depend on how it was typed. */
function resolveSha(rev) {
  try {
    return execFileSync('git', ['rev-parse', rev], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return rev
  }
}

function mythologyNames(sha) {
  const source = gitShow(sha, 'src/data/mythologies.ts') ?? ''
  const block = source.match(/MYTHOLOGY_NAMES[^{]*\{([\s\S]*?)\}/)?.[1] ?? ''
  return Object.fromEntries([...block.matchAll(/(\w+)\s*:\s*'([^']*)'/g)].map(([, id, name]) => [id, name]))
}

function findAdditions() {
  const names = mythologyNames(after)
  const newMythologies = []
  const newEntities = []

  for (const id of readdirSync('src/data', { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    const path = `src/data/${id}/entities.json`
    const current = gitShow(after, path)
    if (!current) continue
    const entities = JSON.parse(current)
    const mythology = { id, name: names[id] ?? id }
    const previous = gitShow(before, path)

    if (!previous) {
      newMythologies.push({ ...mythology, count: entities.length })
      continue
    }
    const previousIds = new Set(JSON.parse(previous).map((e) => e.id))
    for (const entity of entities) {
      if (!previousIds.has(entity.id)) newEntities.push({ entity, mythology })
    }
  }
  return { newMythologies, newEntities }
}

function truncate(text, max) {
  if (max <= 0) return ''
  const graphemes = [...new Intl.Segmenter().segment(text)].map((s) => s.segment)
  return graphemes.length <= max ? text : graphemes.slice(0, max - 1).join('').trimEnd() + '…'
}

/**
 * Record keys allow only `A-Za-z0-9.-_:~`, so fold anything else into a dash.
 * Folding can map two distinct ids onto one key — which would silently drop the
 * second post as "already announced" — so a folded key carries a digest of the
 * original parts. Ids that need no folding keep a readable key.
 */
function recordKey(...parts) {
  const raw = parts.join('-')
  const folded = raw.replace(/[^A-Za-z0-9._~-]/g, '-')
  if (folded === raw) return folded.slice(0, 512)
  const digest = createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 8)
  return `${folded.slice(0, 503)}-${digest}`
}

function graphemeLength(text) {
  return [...new Intl.Segmenter().segment(text)].length
}

/**
 * Builds post text ending with `url`, shortening `body` so the whole post fits
 * Bluesky's limit. `key` is the record key that makes the post idempotent.
 */
function buildPost(key, headline, body, url, card) {
  const tail = `\n\n\n\n${url}`
  // Clamp the headline too: an over-long one would otherwise push the post past
  // the limit, and the API would then reject it on every retry, for good.
  const head = truncate(headline, MAX_POST_GRAPHEMES - graphemeLength(tail))
  const shortBody = truncate(body, MAX_POST_GRAPHEMES - graphemeLength(`${head}${tail}`))
  return { key, text: `${head}\n\n${shortBody}\n\n${url}`, url, card }
}

function mythologyPost({ id, name, count }) {
  const url = `${SITE_URL}?${id}`
  return buildPost(
    recordKey('myth', id),
    `🌳 New mythology on Mímir: ${name}`,
    `Explore ${count} entities and how they are connected.`,
    url,
    { title: `${name} — Mímir`, description: `Explore the ${name} family tree on Mímir.` },
  )
}

function entityPost({ entity, mythology }) {
  const url = `${SITE_URL}?${mythology.id}&entity=${encodeURIComponent(entity.id)}`
  const title = entity.title ? `${entity.name}, ${entity.title}` : entity.name
  return buildPost(
    recordKey('entity', mythology.id, entity.id),
    `✨ New in ${mythology.name}: ${title}`,
    entity.description ?? '',
    url,
    {
      title: `${entity.name} — ${mythology.name} | Mímir`,
      description: entity.description ?? '',
    },
  )
}

function summaryPost(newEntities, afterSha) {
  const byMythology = new Map()
  for (const { entity, mythology } of newEntities) {
    byMythology.set(mythology.id, [...(byMythology.get(mythology.id) ?? []), entity.name])
  }
  const [firstId] = byMythology.keys()
  const lines = [...byMythology].map(([id, names]) => {
    const mythology = newEntities.find((e) => e.mythology.id === id).mythology
    return `${mythology.name}: ${names.join(', ')}`
  })
  const url = `${SITE_URL}?${firstId}`
  // Keyed by the pushed commit: one summary per push, however often this re-runs.
  return buildPost(
    recordKey('batch', afterSha.slice(0, 12)),
    `✨ ${newEntities.length} new entities on Mímir`,
    lines.join('\n'),
    url,
    { title: 'Mímir', description: `${newEntities.length} new entities added.` },
  )
}

async function xrpc(method, body, accessJwt) {
  const response = await fetch(`${PDS_URL}/xrpc/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(accessJwt && { Authorization: `Bearer ${accessJwt}` }) },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${method} failed: ${response.status} ${await response.text()}`)
  return response.json()
}

/**
 * Whether this post went out already. A 400 from getRecord means the key is
 * free; any other status is a real failure and must not be read as "not posted".
 */
async function alreadyPosted(session, key) {
  const query = new URLSearchParams({ repo: session.did, collection: COLLECTION, rkey: key })
  const response = await fetch(`${PDS_URL}/xrpc/com.atproto.repo.getRecord?${query}`)
  if (response.ok) return true
  if (response.status === 400) return false
  throw new Error(`getRecord failed: ${response.status} ${await response.text()}`)
}

async function publish(session, { key, text, url, card }) {
  // Facet offsets are UTF-8 byte offsets, not string indices.
  const byteStart = Buffer.byteLength(text.slice(0, text.lastIndexOf(url)))
  await xrpc(
    'com.atproto.repo.createRecord',
    {
      repo: session.did,
      collection: COLLECTION,
      rkey: key,
      record: {
        $type: 'app.bsky.feed.post',
        text,
        createdAt: new Date().toISOString(),
        langs: ['en'],
        facets: [
          {
            index: { byteStart, byteEnd: byteStart + Buffer.byteLength(url) },
            features: [{ $type: 'app.bsky.richtext.facet#link', uri: url }],
          },
        ],
        embed: { $type: 'app.bsky.embed.external', external: { uri: url, ...card } },
      },
    },
    session.accessJwt,
  )
}

if (!before || !after || /^0+$/.test(before)) {
  console.log('No previous commit to compare against, nothing to announce.')
  process.exit(0)
}

if (!isAncestor(before, after)) {
  console.log(`${before} is not an ancestor of ${after} (force-push or shallow fetch), nothing to announce.`)
  process.exit(0)
}

const { newMythologies, newEntities } = findAdditions()
const posts = [
  ...newMythologies.map(mythologyPost),
  ...(newEntities.length > MAX_ENTITY_POSTS
    ? [summaryPost(newEntities, resolveSha(after))]
    : newEntities.map(entityPost)),
]

if (posts.length === 0) {
  console.log('No new entities or mythologies, nothing to announce.')
  process.exit(0)
}

if (dryRun || !process.env.BLUESKY_HANDLE || !process.env.BLUESKY_APP_PASSWORD) {
  if (!dryRun) console.log('BLUESKY_HANDLE / BLUESKY_APP_PASSWORD not set, printing posts instead.')
  for (const post of posts) console.log(`--- ${post.key}\n${post.text}\n`)
  process.exit(0)
}

const session = await xrpc('com.atproto.server.createSession', {
  identifier: process.env.BLUESKY_HANDLE,
  password: process.env.BLUESKY_APP_PASSWORD,
})

// One post failing must not take the others down with it: each key is
// independent, so a re-run retries only what is still missing.
let failed = 0
for (const post of posts) {
  try {
    if (await alreadyPosted(session, post.key)) {
      console.log(`Already announced, skipping: ${post.key}`)
      continue
    }
    await publish(session, post)
    console.log(`Posted ${post.key}: ${post.text.split('\n')[0]}`)
  } catch (error) {
    // A create that lost a race to another run is refused by the repo layer, but
    // the PDS hides 5xx details, so the error text can't say so — ask the repo.
    if (await alreadyPosted(session, post.key).catch(() => false)) {
      console.log(`Already announced, skipping: ${post.key}`)
      continue
    }
    failed += 1
    console.error(`Failed ${post.key}:`, error)
  }
}

if (failed > 0) {
  console.error(`${failed} of ${posts.length} post(s) failed; re-running this job retries only those.`)
  process.exitCode = 1
}
