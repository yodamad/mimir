// Posts to Bluesky for every entity or mythology added between two commits.
//
// Re-running this job (or retrying it after a mid-sequence failure) must not
// post anything twice, so it first asks the account what it has already said and
// skips any post whose exact text is already there. Each post text ends with a
// URL unique to the thing being announced, so identical text means a repeat.
// A post that still fails leaves the job red, and a re-run then retries only
// what is genuinely missing. The published post *is* the marker: delete one on
// Bluesky and a later re-run will publish it again.
//
// Dedup deliberately does not use a deterministic record key: app.bsky.feed.post
// is a `tid`-keyed collection and the PDS validates a supplied rkey against that
// key schema, so custom keys are not dependable here.
//
// Nothing is announced at all when `before` is not an ancestor of `after` — a
// force-push, a shallow clone — because that diff would be meaningless. Those
// additions are never announced by anything later, and neither are a cancelled
// run's: see the `concurrency` note in .github/workflows/deploy.yml.
//
// Usage: node scripts/announce-bluesky.mjs <before-sha> <after-sha>
// Env:   BLUESKY_HANDLE, BLUESKY_APP_PASSWORD (skips posting when unset)
//        DRY_RUN=1 prints the posts instead of sending them.

import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

const SITE_URL = 'https://mimir.yodamad.fr/'
const PDS_URL = 'https://bsky.social'
const COLLECTION = 'app.bsky.feed.post'
const MAX_ENTITY_POSTS = 5
const MAX_POST_GRAPHEMES = 300
const DEDUP_PAGES = 3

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

function graphemeLength(text) {
  return [...new Intl.Segmenter().segment(text)].length
}

/** Builds post text ending with `url`, shortening `body` so the whole post fits Bluesky's limit. */
function buildPost(headline, body, url, card) {
  const tail = `\n\n\n\n${url}`
  // Clamp the headline too: an over-long one would otherwise push the post past
  // the limit, and the API would then reject it on every retry, for good.
  const head = truncate(headline, MAX_POST_GRAPHEMES - graphemeLength(tail))
  const shortBody = truncate(body, MAX_POST_GRAPHEMES - graphemeLength(`${head}${tail}`))
  return { text: `${head}\n\n${shortBody}\n\n${url}`, url, card }
}

function mythologyPost({ id, name, count }) {
  const url = `${SITE_URL}?${id}`
  return buildPost(
    `🌳 New mythology on Mímir: ${name}`,
    `Explore ${count} entities and how they are connected.`,
    url,
    { title: `${name} — Mímir`, description: `Explore the ${name} family tree on Mímir.` },
  )
}

function entityPost({ entity, mythology }) {
  const url = `${SITE_URL}?${mythology.id}&entity=${encodeURIComponent(entity.id)}`
  const title = entity.title ? `${entity.name}, ${entity.title}` : entity.name
  return buildPost(`✨ New in ${mythology.name}: ${title}`, entity.description ?? '', url, {
    title: `${entity.name} — ${mythology.name} | Mímir`,
    description: entity.description ?? '',
  })
}

function summaryPost(newEntities) {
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
  // The text lists every name, so two batches only collide when they announce
  // exactly the same entities — which is the repeat that dedup should catch.
  return buildPost(`✨ ${newEntities.length} new entities on Mímir`, lines.join('\n'), url, {
    title: 'Mímir',
    description: `${newEntities.length} new entities added.`,
  })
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
 * The exact text of every recent post on the account, as the dedup set. Reads a
 * bounded window — far more than any plausible backlog — and fails loudly rather
 * than returning a partial set, since a short read would read as "never posted".
 */
async function announcedTexts(session) {
  const texts = new Set()
  let cursor
  for (let page = 0; page < DEDUP_PAGES; page += 1) {
    const query = new URLSearchParams({ repo: session.did, collection: COLLECTION, limit: '100' })
    if (cursor) query.set('cursor', cursor)
    const response = await fetch(`${PDS_URL}/xrpc/com.atproto.repo.listRecords?${query}`)
    if (!response.ok) throw new Error(`listRecords failed: ${response.status} ${await response.text()}`)
    const { records, cursor: next } = await response.json()
    for (const { value } of records) texts.add(value?.text)
    if (!next || records.length === 0) break
    cursor = next
  }
  return texts
}

async function publish(session, { text, url, card }) {
  // Facet offsets are UTF-8 byte offsets, not string indices.
  const byteStart = Buffer.byteLength(text.slice(0, text.lastIndexOf(url)))
  await xrpc(
    'com.atproto.repo.createRecord',
    {
      repo: session.did,
      collection: COLLECTION,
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
  ...(newEntities.length > MAX_ENTITY_POSTS ? [summaryPost(newEntities)] : newEntities.map(entityPost)),
]

if (posts.length === 0) {
  console.log('No new entities or mythologies, nothing to announce.')
  process.exit(0)
}

// The PDS reads any identifier containing '@' as an email address, so a handle stored as
// '@name.bsky.social' is rejected with "Address local part cannot be empty". Accept that
// form too. An email identifier passes through untouched: its local part is never empty.
const identifier = process.env.BLUESKY_HANDLE?.trim().replace(/^@+/, '')

if (dryRun || !process.env.BLUESKY_HANDLE || !process.env.BLUESKY_APP_PASSWORD) {
  if (!dryRun) console.log('BLUESKY_HANDLE / BLUESKY_APP_PASSWORD not set, printing posts instead.')
  for (const post of posts) console.log(`---\n${post.text}\n`)
  process.exit(0)
}

// Fail loudly rather than skipping: the secret is configured, it just isn't usable.
if (!identifier) throw new Error('BLUESKY_HANDLE is set but empty once normalized.')

const session = await xrpc('com.atproto.server.createSession', {
  identifier,
  password: process.env.BLUESKY_APP_PASSWORD,
})
const announced = await announcedTexts(session)

// One post failing must not take the others down with it: each is independent,
// so a re-run retries only what is still missing.
let failed = 0
for (const post of posts) {
  const headline = post.text.split('\n')[0]
  if (announced.has(post.text)) {
    console.log(`Already announced, skipping: ${headline}`)
    continue
  }
  try {
    await publish(session, post)
    announced.add(post.text)
    console.log(`Posted: ${headline}`)
  } catch (error) {
    failed += 1
    console.error(`Failed: ${headline}`, error)
  }
}

if (failed > 0) {
  console.error(`${failed} of ${posts.length} post(s) failed; re-running this job retries only those.`)
  process.exitCode = 1
}
