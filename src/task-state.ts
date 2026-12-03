/**
 * The working-memory slot: a small TASK-STATE block injected before the
 * model every turn.
 *
 * WHY: after a fold, task state (open jobs, next step, standing constraints)
 * disperses into mid-tier memories that retrieval reaches by EMBEDDING
 * SIMILARITY — and similarity structurally misses open-loop state, because
 * the next user message is rarely similar to a fifty-turn-old pending job.
 * Production agreed: memory_search was never called directly, so nothing
 * pulled that state back. The block makes the loop's working set ALWAYS
 * visible: it is rebuilt from every fold's structured checkpoint
 * (`Primary Request and Intent` / `Pending Jobs` / `Next Step` /
 * `Critical Context` — the compaction-basic summarizer's fixed sections),
 * carried across folds, and spliced into the pre-step message list fresh
 * each turn — never durable, so it adds no per-turn messages and invalidates
 * no prefix beyond what any injected background already does.
 *
 * Deliberately NOT here: an LLM judge (cost/latency), session-log writes
 * (per-turn bloat), and changes to the summarizer's input (its prompt is a
 * genuine prefix of the last routed request for cache reuse; editing it
 * would repay the whole replay, and splicing messages into it would corrupt
 * the folded_ranges archive, which stores the input verbatim).
 *
 * @module dsh-infinite-context/task-state
 */

import { estimateTokens } from './token-budget.ts'
import { redactCredentials } from './redact.ts'

/** Marker for the injected block; mirrors the conciseness directive's style. */
export const TASK_STATE_MARKER = 'scope="dsh-infinite-context:task-state"'

/** Block budget in code points (≈400 tokens; the injectionBudget covers it). */
export const TASK_STATE_MAX_CHARS = 1200
/**
 * Token ceiling. The char cap only bounds Latin prose (≈3 chars/token):
 * CJK burns ≈1 token per code point, so a CJK task state at the char cap
 * costs ~3× what the token-metered injection budget reserves for it. The
 * real budget is in tokens — enforce it in tokens too.
 */
export const TASK_STATE_MAX_TOKENS = 400
/** Longest single bullet. */
const MAX_BULLET_CHARS = 160
/** Bullets kept per section. */
const MAX_BULLETS = 6

/** One bounded bullet list. */
type Section = readonly string[]

/** The checkpoint sections the block carries, in display order. */
const SECTIONS = [
  { key: 'primary', heading: 'Primary Request and Intent', label: 'Primary request' },
  { key: 'pending', heading: 'Pending Jobs', label: 'Pending jobs' },
  { key: 'next', heading: 'Next Step', label: 'Next step' },
  { key: 'critical', heading: 'Critical Context', label: 'Critical context' },
] as const

type SectionKey = (typeof SECTIONS)[number]['key']

/** Unicode-code-point slice (surrogate-pair safe). */
function clip(text: string, maxChars: number): string {
  const points = Array.from(text)
  return points.length <= maxChars ? text : points.slice(0, maxChars).join('') + '…'
}

/** Fence opener/closer lines (``` or ~~~): a quoted checkpoint inside a
 * code block carries every heading shape verbatim. */
const FENCE_LINE = /^\s*(?:```|~~~)/

/** Section headings in template order (index doubles as the rank). */
const SECTION_HEADINGS: readonly string[] = SECTIONS.map(section => section.heading)

/**
 * Locate the BEST occurrence of every section heading in a checkpoint body.
 *
 * A checkpoint may quote conversation content verbatim, and quoted content
 * can carry the same `## <section>` shape — earlier OR later than the real
 * section (the summarizer quoting an old checkpoint inside `## Critical
 * Context` puts fake `## Next Step` headings AFTER the real one). Taking the
 * first or last occurrence is therefore hijackable from both sides.
 * Selection is structural: the template's headings appear in a fixed order,
 * so each occurrence is scored by how long an order-consistent (strictly
 * increasing) heading run passes through it — the real section belongs to the
 * full template run, a stray quote does not. Ties go to the later occurrence
 * (template glitches repeat the real heading; duplicates should resolve to
 * the newest). Occurrences inside fenced code blocks are never candidates.
 *
 * The scoring runs as an O(n²) DP over the occurrence list. The earlier
 * un-memoized recursion was exponential in the number of quoted headings —
 * and this parser faces ADVERSARIAL quoted content by design, so its scan
 * must be bounded. Fence pairing is lenient the same way: an ODD number of
 * fence markers means the last opener never closed (a summarizer truncating
 * a quoted block), and an unclosed opener must not swallow every real
 * heading after it — the stray marker is treated as plain text.
 * @param lines - the checkpoint body split into lines.
 * @returns heading → best line index (headings absent from the body omitted).
 */
function locateSectionHeadings(lines: string[]): Map<string, number> {
  const fenceAt: number[] = []
  for (let i = 0; i < lines.length; i += 1) {
    if (FENCE_LINE.test(lines[i] ?? '')) fenceAt.push(i)
  }
  // Markers pair in order; everything from an opener through its closer is
  // quoted material and never yields heading candidates.
  const fenceMarkers = fenceAt.length % 2 === 1 ? fenceAt.slice(0, -1) : fenceAt
  const fenced = new Uint8Array(lines.length)
  for (let f = 0; f + 1 < fenceMarkers.length; f += 2) {
    const open = fenceMarkers[f] ?? 0
    const close = fenceMarkers[f + 1] ?? 0
    fenced.fill(1, open, close + 1)
  }
  interface Occ { heading: string; at: number; rank: number }
  const occurrences: Occ[] = []
  for (let i = 0; i < lines.length; i += 1) {
    if (fenced[i] === 1) continue
    const rank = SECTION_HEADINGS.findIndex(heading => (lines[i] ?? '').trim() === '## ' + heading)
    if (rank >= 0) occurrences.push({ heading: SECTION_HEADINGS[rank] ?? '', at: i, rank })
  }
  // Longest order-consistent run ending at each occurrence (from the left)
  // and starting at it (to the right). Occurrences are collected in
  // ascending `at`, so index order IS line order.
  const n = occurrences.length
  const leftLen = new Array<number>(n).fill(1)
  const rightLen = new Array<number>(n).fill(1)
  for (let i = 0; i < n; i += 1) {
    const o = occurrences[i]
    if (o === undefined) continue
    for (let j = 0; j < i; j += 1) {
      const p = occurrences[j]
      if (p === undefined || p.rank >= o.rank) continue
      const cand = (leftLen[j] ?? 1) + 1
      if (cand > (leftLen[i] ?? 1)) leftLen[i] = cand
    }
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    const o = occurrences[i]
    if (o === undefined) continue
    for (let j = n - 1; j > i; j -= 1) {
      const x = occurrences[j]
      if (x === undefined || x.rank <= o.rank) continue
      const cand = (rightLen[j] ?? 1) + 1
      if (cand > (rightLen[i] ?? 1)) rightLen[i] = cand
    }
  }
  const chosen = new Map<string, number>() // heading → chosen occurrence index
  const score = (i: number): number => (leftLen[i] ?? 1) + (rightLen[i] ?? 1) - 1
  for (let i = 0; i < n; i += 1) {
    const o = occurrences[i]
    if (o === undefined) continue
    const incumbent = chosen.get(o.heading)
    if (incumbent === undefined) { chosen.set(o.heading, i); continue }
    // Strictly higher score wins; on a tie the LATER occurrence wins, and
    // since iteration follows line order, `>=` implements exactly that.
    if (score(i) >= score(incumbent)) chosen.set(o.heading, i)
  }
  const heads = new Map<string, number>()
  for (const [heading, index] of chosen) {
    const at = occurrences[index]?.at
    if (at !== undefined) heads.set(heading, at)
  }
  return heads
}

/**
 * Harvest the bullets of the section starting at `start` (stops at the next
 * heading, the checkpoint tag, or the first fence — a fence inside a section
 * body means quoted material, not the summarizer's own bullets).
 */
function harvestSectionBullets(lines: string[], start: number): Section {
  const bullets: string[] = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (FENCE_LINE.test(line)) break
    if (/^##\s/.test(line.trim()) || line.includes('<compacted-summary>')) break
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    if (!trimmed.startsWith('- ')) continue
    const body = trimmed.slice(2).trim()
    if (body.length === 0 || body === '(none)') continue
    bullets.push(clip(body, MAX_BULLET_CHARS))
    if (bullets.length >= MAX_BULLETS) break
  }
  return bullets
}

/**
 * Parse every checkpoint section at once (shared heading-location pass —
 * sections compete for the same quoted-heading candidates, so they must be
 * located together).
 * @param text - the summary text to scan.
 * @returns each template section's bullets (possibly empty, never missing).
 */
function parseCheckpointSections(text: string): Record<SectionKey, Section> {
  const lines = text.split(/\r?\n/)
  const heads = locateSectionHeadings(lines)
  const out = {} as Record<SectionKey, Section>
  for (const section of SECTIONS) {
    const at = heads.get(section.heading)
    out[section.key] = at === undefined ? [] : harvestSectionBullets(lines, at)
  }
  return out
}

/**
 * Extract the bullets of one `## heading` section from a checkpoint summary
 * (the compaction-basic summarizer's fixed Markdown structure). Stops at the
 * next heading or the checkpoint tag; keeps only bullet lines, drops "(none)"
 * placeholders, clips each bullet and caps the count. When the heading
 * appears multiple times (quoted content), the order-consistent template
 * occurrence wins — see {@link locateSectionHeadings}.
 * @param text - the summary text to scan.
 * @param heading - the exact `## ` heading line content (case-sensitive;
 *   the summarizer emits it verbatim from its template).
 * @returns the section's bullets (possibly empty).
 */
export function parseCheckpointSection(text: string, heading: string): Section {
  const lines = text.split(/\r?\n/)
  const at = locateSectionHeadings(lines).get(heading)
  if (at === undefined) return []
  return harvestSectionBullets(lines, at)
}

/**
 * Parse a PREVIOUS block back into its sections, so a fold whose summary
 * lacks a section can carry the section forward. Reads the labels this
 * module writes; unknown lines are ignored.
 * @param block - a previously built task-state block.
 * @returns the section map (missing sections absent).
 */
function parseBlockSections(block: string): Partial<Record<SectionKey, Section>> {
  const sections: Partial<Record<SectionKey, Section>> = {}
  const lines = block.split(/\r?\n/)
  let current: SectionKey | undefined
  let collected: string[] = []
  const flush = (): void => {
    if (current !== undefined && collected.length > 0) sections[current] = collected
    collected = []
  }
  for (const line of lines) {
    const match = SECTIONS.find(section => line.trim() === section.label + ':')
    if (match !== undefined) {
      flush()
      current = match.key
      continue
    }
    if (current !== undefined && line.startsWith('- ')) {
      collected.push(line.slice(2))
    }
  }
  flush()
  return sections
}

/** Inputs for {@link buildTaskStateBlock}. */
export interface TaskStateInput {
  /** The fold's summary text (compaction-basic checkpoint structure). */
  readonly summary?: string | undefined
  /** The previously injected block (carries sections the new fold lacks). */
  readonly previous?: string | undefined
  /** The session's goal line, when the harness exposes one. */
  readonly goal?: string | undefined
}

/**
 * Build the block to inject this turn.
 *
 * Merge policy: the newest fold wins each section, EXCEPT `primary` and
 * `critical` fall back to the previous block when the new summary has none —
 * goals and standing constraints persist, while pending jobs and the next
 * step go stale fast and are deliberately NOT carried. A summary that parses
 * to nothing (the extractive fallback's shape) therefore degrades to
 * previous-block-minus-stale-sections rather than an empty block.
 * @param input - the new summary, the previous block, and the session goal.
 * @returns the block text, or `undefined` when there is nothing to carry.
 */
export function buildTaskStateBlock(input: TaskStateInput): string | undefined {
  const summary = input.summary ?? ''
  const previous = input.previous ?? ''
  const current: Partial<Record<SectionKey, Section>> = parseCheckpointSections(summary)
  const prior = parseBlockSections(previous)

  const lines: string[] = [
    `[TASK STATE — carried from folded history; refreshed on every fold (${TASK_STATE_MARKER})]`,
  ]
  const goal = input.goal === undefined ? '' : clip(input.goal.trim(), 200)
  if (goal.length > 0) lines.push('Goal: ' + goal)
  let used = Array.from(lines.join('\n')).length
  let usedTokens = estimateTokens(lines.join('\n'))
  for (const section of SECTIONS) {
    const fresh = current[section.key] ?? []
    const carried = section.key === 'pending' || section.key === 'next' ? [] : (prior[section.key] ?? [])
    const bullets = fresh.length > 0 ? fresh : carried
    if (bullets.length === 0) continue
    const body = bullets.map(bullet => '- ' + bullet)
    const sectionText = section.label + ':\n' + body.join('\n')
    const cost = Array.from(sectionText).length + 1
    const tokenCost = estimateTokens(sectionText) + 1
    if (used + cost > TASK_STATE_MAX_CHARS || usedTokens + tokenCost > TASK_STATE_MAX_TOKENS) break
    lines.push(section.label + ':', ...body)
    used += cost
    usedTokens += tokenCost
  }
  // Secrets typed mid-session (the production case: a sudo password) must
  // not be re-injected into every later turn via the task-state block.
  const text = redactCredentials(lines.join('\n'))
  // The marker line alone carries no state.
  return lines.length > 1 ? text : undefined
}
