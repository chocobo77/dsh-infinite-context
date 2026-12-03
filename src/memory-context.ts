/**
 * The `memoryContext` Cordis service: owns the persistent multi-tier memory
 * store, the embedder, the vector index, the token budget, and the forgetting
 * policy, and exposes the {@link MemoryEngine} to the rest of the app.
 *
 * Load this entry before `memory-compaction`; the compaction engine injects
 * this service and supplies the summarizer for pyramid consolidation.
 *
 * @module dsh-infinite-context/memory-context
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  IN_MEMORY_STORE,
  MemoryContextConfigSchema,
  resolveMemoryContextConfig,
  type MemoryContextConfig,
  type ResolvedMemoryContextConfig,
} from './config.ts'
import { createEmbedder, type Embedder } from './embedder.ts'
import { VectorIndex } from './vector-index.ts'
import {
  FOLDED_REF_PREFIX,
  MemoryStore,
  type FoldAttachmentInsert,
  type FoldAttachmentRecord,
  type FoldedRangeMeta,
  type FoldedRangeRecord,
  type ToolResultMeta,
  type ToolResultRecord,
  type UsageDetailTotal,
  type UsageEventRecord,
  type UsageTotal,
} from './memory-store.ts'
import { TokenBudget } from './token-budget.ts'
import { ForgettingPolicy } from './forgetting.ts'
import { MemoryEngine, type StoreMemoryOptions, type SummarizeFn, type SummarizationTarget } from './memory-engine.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  isLocalBaseURL,
  probeModelContext,
  providerProfile,
  type ConfigurableProviderSettings,
  type SettingsNamespaceEntry,
} from './model-probe.ts'
import { ModelContextTracker } from './model-context.ts'
import type { SanitizerConfig } from './OutputSanitizer.ts'
import type { MemoryKind, ModelContextInfo, ModelContextSource, RetrievalHit, Tier } from './types.ts'
import { USAGE_KIND } from './usage-ledger.ts'
import type { UsageSummary } from './usage-ledger.ts'

/** Register `ctx.memoryContext` for typed access elsewhere. */
declare module '@deepseek-ai/cordis' {
  interface Context {
    memoryContext: MemoryContext
  }
}

/** One successful `memory_expand` read-back, as the usage ledger records it. */
export interface ExpandRestoreEvent {
  /** The archive ref that was expanded (`tr_…` tool result, `fl_…` folded range). */
  readonly ref: string
  /** Code points of archived text handed back by this call. */
  readonly returnedChars: number
  /** Whether the read stopped before the end of the archived text. */
  readonly truncated: boolean
  /** Owning session of the archived text, when the archive row knows it. */
  readonly sessionId?: string | undefined
}

/**
 * The link-by-link trail of one provider's baseURL lookup (see
 * `resolveBaseURLEvidence`): which host-service hop answered and which one
 * came back empty.
 */
interface BaseURLEvidence {
  readonly baseURL: string
  readonly directoryEntry: boolean
  readonly settingsNs: string | undefined
  readonly namespaceDescribed: boolean
  readonly profilePresent: boolean
}

/** Human-readable first broken link of a failed baseURL lookup. */
function describeBaseURLFailure(evidence: BaseURLEvidence): string {
  if (!evidence.directoryEntry) return 'the llm configurable-provider directory has no entry for it'
  if (!evidence.namespaceDescribed) {
    return 'settings namespace "' + (evidence.settingsNs ?? '?')
      + '" is not described (its entry has no schema or is not ACTIVE)'
  }
  if (!evidence.profilePresent) return 'no provider profile at the directory\'s settingsPath'
  return 'the profile carries no usable baseURL'
}

/**
 * Where a `/compact-force` request landed. The host compaction contract only
 * permits standalone manual transactions on an idle session (and the base
 * `compactNow` opens those with its own retain-0 range), while the plugin fold
 * rides `compactRegion`'s turn envelope — so on an idle session the forced
 * fold is queued (persisted) to the next pre-step, where the fold lane runs
 * inside a real turn, before the next model request.
 */
export interface ForcedFoldOutcome {
  /** `'ran'`: the fold attempted now; `'queued'`: it runs at the next pre-step. */
  readonly lane: 'ran' | 'queued'
  /** The fold result when `lane === 'ran'`; `null` means nothing foldable. */
  readonly result: CompactionResult | null
}

/** The `memoryContext` service. */
export class MemoryContext extends Service {
  static Config: z<MemoryContextConfig> = MemoryContextConfigSchema

  private readonly resolved: ResolvedMemoryContextConfig
  private store: MemoryStore | null = null
  private engine: MemoryEngine | null = null
  private embedder: Embedder | null = null
  private readonly context: Context
  /**
   * Cumulative fl_ read-back count per session (in-memory; the durable truth
   * lives in the expand_restore ledger events). Telemetry for the fold
   * quality signal: a fold whose fl_ ref gets read back later is a fold the
   * agent had to HUNT for - the summary did not carry enough.
   */
  private readonly flRecalls = new Map<string, number>()
  /** Providers already warned about unresolvable locality (once per process). */
  private readonly localityWarned = new Set<string>()
  /** Tracks the adopted model context window and probe-once-per-model state. */
  private readonly modelTracker: ModelContextTracker

  /**
   * @param ctx - the plugin context.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, config: MemoryContextConfig) {
    super(ctx, 'memoryContext')
    this.context = ctx
    this.resolved = resolveMemoryContextConfig(config)
    this.modelTracker = new ModelContextTracker(
      this.resolved.contextWindow,
      this.resolved.modelProbe.enabled,
    )
    // Apply explicit per-model window overrides (config-declared truth, e.g. a
    // local model the catalog misdeclares, or a remote model whose real window
    // differs from the declaration). These feed the per-model registry that
    // compaction triggering and per-session budgets read.
    for (const { model, contextWindow } of this.resolved.modelWindows) {
      this.modelTracker.setModelWindow({ model, contextWindow, source: 'config' })
    }
  }

  /**
   * Asynchronously bring up the store, embedder, index, budget, and engine.
   *
   * Note: the TokenBudget is constructed with the *configured* context window
   * (this.resolved.contextWindow) as a static baseline for `validate()` and
   * `status()`. The actual compression/truncation decisions use the *dynamic*
   * context window from `modelTracker.effectiveWindow` (adopted from DSH's
   * request context or a live probe). This is by design: the budget validates
   * config feasibility; the dynamic window drives runtime behaviour.
   */
  protected async [Service.init](): Promise<void> {
    const embedder = await createEmbedder(this.resolved.memory.embedder)
    const storePath = this.resolved.storePath
    if (storePath !== IN_MEMORY_STORE && !existsSync(storePath)) {
      // Upgrade hazard: earlier builds resolved a relative storePath against
      // the process cwd, so an existing store may still sit there. Say so
      // loudly instead of silently starting from an empty memory store.
      const legacy = resolve(process.cwd(), basename(storePath))
      if (existsSync(legacy)) {
        this.context.logger.warn(
          `[memoryContext] store ${storePath} does not exist yet, but a legacy cwd-relative store `
          + `is present at ${legacy}; move it (with its -wal/-shm siblings) to the resolved path `
          + `to keep those memories`,
        )
      }
    }
    const store = new MemoryStore(storePath)
    const budget = new TokenBudget(
      this.resolved.memory.budget,
      this.resolved.contextWindow,
      this.resolved.headroomRatio,
    )
    budget.validate()
    this.store = store
    // Close the SQLite handle when this service fiber unloads (hot reload /
    // plugin update). Without this, the db/WAL files stay locked on Windows
    // and block replacing the plugin directory. This cordis version has no
    // `Service.disconnect` symbol — `ctx.effect` is the lifecycle-sanctioned
    // way to register a disposer that runs during UNLOADING.
    this.context.effect(() => () => store.close(), 'close memory store')
    const index = new VectorIndex()
    this.embedder = embedder
    this.engine = new MemoryEngine({
      store,
      embedder,
      index,
      budget,
      forgetting: new ForgettingPolicy(this.resolved.memory.forgetting),
      config: this.resolved.memory,
      onWarn: (message) => this.context.logger.warn(`[memoryContext] ${message}`),
    })
    // Hydrate the in-memory index from previously persisted memories so that
    // retrieval works across restarts (not only for memories stored in this
    // process).
    const loaded = this.engine.loadFromStore()
    // A signature mismatch left the index empty: rebuild the embeddings in
    // the background (retrieval degrades gracefully until it finishes).
    if (this.engine.needsEmbedderMigration) void this.engine.migrateEmbeddings()
    this.context.logger.info(
      `memoryContext ready: embedder=${embedder.name}(${embedder.dimension}) `
      + `store=${this.resolved.storePath} budget=${budget.total}/${budget.maxTotal} `
      + `loaded=${loaded} memories from disk`,
    )
  }

  private requireEngine(): MemoryEngine {
    if (this.engine === null) {
      throw new Error('memoryContext is not initialized yet')
    }
    return this.engine
  }

  /** The resolved model context window for budget checks. */
  get contextWindow(): number {
    return this.modelTracker.effectiveWindow
  }

  /** The resolved headroom ratio (fraction reserved for system/tools/output). */
  get headroomRatio(): number {
    return this.resolved.headroomRatio
  }

  /** The currently adopted model context info, or null. */
  get modelInfo(): ModelContextInfo | null {
    return this.modelTracker.info
  }

  /**
   * The narrowed window recorded for one specific model (probe / per-model
   * override), or undefined when nothing has been observed for it. Callers
   * fall back to the global effective window when undefined.
   */
  windowForModel(model: string | undefined): number | undefined {
    return this.modelTracker.windowFor(model)
  }

  /**
   * The routed model's window for budget math, refusing the global "last
   * observed" slot when it belongs to a DIFFERENT model: the slot follows the
   * most recently observed model by design, so on a multi-model deployment a
   * plain `?? contextWindow` fallback budgets one model off another's window.
   */
  windowForModelOrDeclared(model: string | undefined): number {
    const own = this.modelTracker.windowFor(model)
    if (own !== undefined) return own
    const info = this.modelTracker.info
    if (info !== null && model !== undefined && model.length > 0 && info.model === model) {
      return info.contextWindow
    }
    return this.resolved.contextWindow
  }

  /** All per-model windows currently known (for observability). */
  perModelWindows(): readonly ModelContextInfo[] {
    return this.modelTracker.perModel()
  }

  /**
   * Adopt a model context window resolved from DSH's request context (the
   * model catalog / `/models` listing). Invalid windows are ignored; repeated
   * identical observations are no-ops.
   */
  updateModelContext(info: {
    provider?: string
    model?: string
    contextWindow: number
    source: Exclude<ModelContextSource, 'config'>
  }): void {
    this.modelTracker.adopt(info)
  }

  /**
   * Observe the current request's resolved route metadata. Called by the
   * compaction hook on every step. When DSH resolved a context window, adopt
   * it immediately; otherwise, if a live probe is configured and this model
   * is LOCAL (routed to a loopback/private server, per `llm-pi-ai` settings),
   * kick off a background probe (never blocks the step). Online models are
   * never probed — they are trusted at the window settings/DSH declared.
   */
  observeRequestContext(route: { provider?: string; model?: string; contextWindow?: number }): void {
    const probeModel = this.modelTracker.observe(route, { probe: this.isLocalRoute(route.provider) })
    if (probeModel !== undefined) {
      // Thread the route's declared window down as the probe ceiling: the
      // config default must not cap a genuinely wider server.
      void this.runProbe(probeModel, route.provider, route.contextWindow)
    }
  }

  /**
   * Whether the routed provider points at a LOCAL server. Resolves the
   * provider's configured `baseURL` through the host services (see
   * `resolveProviderBaseURL`) and treats loopback / private-LAN hosts as local.
   * Only local models get a live context probe; online models are trusted at the
   * window they declared. A provider with no readable baseURL is treated as
   * non-local (no probe) — the safe default.
   *
   * Public because routing decisions beyond probing depend on it: the
   * local-model conciseness directive is injected only on local routes.
   */
  isLocalRoute(provider: string | undefined): boolean {
    const evidence = this.resolveBaseURLEvidence(provider)
    if (evidence.baseURL.length > 0) return isLocalBaseURL(evidence.baseURL)
    // Fallback evidence: probes are only ever launched for local routes, and
    // an overflow bound is adopted from the route server's own rejection —
    // either record proves the route's locality even when the settings lookup
    // cannot resolve the baseURL (host service shape changes - the silent
    // demotion to cloud treatment that kept the 90s summarizer deadline on a
    // local model). Unknown either way stays non-local (safe default).
    const hasEvidence = this.modelTracker.hasRouteWindowEvidence(provider)
    if (hasEvidence) return true
    if (provider !== undefined && provider.length > 0 && !this.localityWarned.has(provider)) {
      this.localityWarned.add(provider)
      this.context.logger.warn(
        '[memoryContext] locality unknown for provider "' + provider
          + '": ' + describeBaseURLFailure(evidence)
          + ' and no probe/overflow record; treating as cloud',
      )
    }
    return false
  }

  /**
   * The locality BELIEF for one provider, as the probe/deadline policy sees
   * it — surfaced by `memory_status` so a silent demotion (a 127.0.0.1 server
   * treated as cloud) is visible without ledger forensics.
   */
  localityDiagnostics(provider: string | undefined): {
    provider: string | undefined
    treatedAs: 'local' | 'cloud' | 'no-provider'
    baseURL: string | undefined
    failureReason: string | undefined
    fallbackEvidence: boolean
  } {
    if (provider === undefined || provider.length === 0) {
      return { provider, treatedAs: 'no-provider', baseURL: undefined, failureReason: undefined, fallbackEvidence: false }
    }
    const evidence = this.resolveBaseURLEvidence(provider)
    const fallback = this.modelTracker.hasRouteWindowEvidence(provider)
    if (evidence.baseURL.length > 0) {
      return {
        provider,
        treatedAs: isLocalBaseURL(evidence.baseURL) ? 'local' : 'cloud',
        baseURL: evidence.baseURL,
        failureReason: undefined,
        fallbackEvidence: fallback,
      }
    }
    return {
      provider,
      treatedAs: fallback ? 'local' : 'cloud',
      baseURL: undefined,
      failureReason: describeBaseURLFailure(evidence),
      fallbackEvidence: fallback,
    }
  }

  /**
   * Run one background probe for a model's context window and adopt the
   * result. Resolves when the probe settles (success or failure).
   */
  private async runProbe(model: string, provider: string | undefined, declaredCeiling?: number): Promise<void> {
    try {
      const baseURL = this.resolveProbeBaseURL(provider)
      const window = await probeModelContext({ ...this.resolved.modelProbe, baseURL }, model)
      if (window !== undefined) {
        // A live probe reflects the server's REAL runtime context, which can
        // be far smaller than the declared catalog window. Cap the adoption at
        // the PROBED model's own declared window (per-model registry), else at
        // the ROUTE's declared window — the config default (94000) must not
        // silently cap a real 128k server 27% down. The ceiling is never the
        // global "last observed" slot, which may belong to another model (a
        // small local one could otherwise flatten this model's probe).
        //
        // Note: `adopt` also moves the global "last observed" slot to the
        // probed model, so the config-fallback window follows the most
        // recently probed model. That is intentional for single-model local
        // deployments (the fallback then reflects the REAL window, not a wrong
        // declaration); multi-model runtimes always read the per-model
        // registry via windowForModel, which this call also maintains.
        const ceiling = this.modelTracker.probeCeilingFor(model, declaredCeiling ?? this.resolved.contextWindow)
        const adopted = Math.min(window, ceiling)
        this.modelTracker.adopt({
          ...(provider === undefined ? {} : { provider }),
          model,
          contextWindow: adopted,
          source: 'probe',
        })
        this.modelTracker.markResolved(model)
        this.context.logger.info(
          `[memoryContext] Model probe adopted context window ${adopted} `
          + `(model=${model}, probed=${window}, ceiling=${ceiling}, source=probe)`,
        )
      } else {
        this.modelTracker.noteProbeFailure(model)
        this.context.logger.info(
          `[memoryContext] Model probe for "${model}" reported no context window (will retry)`,
        )
      }
    } catch (error) {
      this.context.logger.warn(
        `[memoryContext] Model probe failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /**
   * Resolve the base URL for a live model probe. The configured
   * `modelProbe.baseURL` wins when set; otherwise the probe targets the LOCAL
   * server the ROUTED provider points at (read from the DSH `llm-pi-ai`
   * settings), so enabling the probe requires no per-deployment baseURL config
   * — the plugin just probes whatever local model the session is using. An
   * unresolvable target returns `''` and the probe degrades to a no-op.
   */
  private resolveProbeBaseURL(provider: string | undefined): string {
    const configured = this.resolved.modelProbe.baseURL
    if (configured.length > 0) return configured
    return this.resolveProviderBaseURL(provider)
  }

  /**
   * The routed provider's configured `baseURL`, read through the host services:
   * `ctx.llm.listConfigurableProviders()` locates the provider's settings
   * namespace and path, and `ctx.settings.describe()` supplies the live values
   * (`ctx.settings` exposes no `get` — a namespace is read by describing it).
   * Returns '' when the provider or its URL cannot be resolved, which is the
   * safe default for both callers: remote ⇒ no live probe, no conciseness hint.
   */
  private resolveProviderBaseURL(provider: string | undefined): string {
    return this.resolveBaseURLEvidence(provider).baseURL
  }

  /**
   * Same lookup as {@link resolveProviderBaseURL} but keeping WHICH LINK
   * failed (directory entry / namespace described / profile / baseURL field).
   * A silent cloud demotion on a loopback route cost every fold its local
   * deadline policy; the reason must be nameable from the warn line and
   * `memory_status` alone.
   */
  private resolveBaseURLEvidence(provider: string | undefined): BaseURLEvidence {
    const miss = (partial: Partial<BaseURLEvidence>): BaseURLEvidence => ({
      baseURL: '',
      directoryEntry: false,
      settingsNs: undefined,
      namespaceDescribed: false,
      profilePresent: false,
      ...partial,
    })
    if (provider === undefined || provider.length === 0) return miss({})
    try {
      const context = this.context as {
        llm?: { listConfigurableProviders?: () => readonly ConfigurableProviderSettings[] }
        settings?: {
          describe?: (options?: { redactSecrets?: boolean }) => readonly SettingsNamespaceEntry[]
        }
      }
      const entry = context.llm?.listConfigurableProviders?.().find(candidate => candidate.provider === provider)
      if (entry === undefined) return miss({})
      const namespaces = context.settings?.describe?.()
      if (!Array.isArray(namespaces)) {
        return miss({ directoryEntry: true, settingsNs: entry.settingsNs })
      }
      const namespaceDescribed = namespaces.some(ns => ns.ns === entry.settingsNs)
      const profile = providerProfile(namespaces, entry)
      if (profile === undefined) {
        return miss({ directoryEntry: true, settingsNs: entry.settingsNs, namespaceDescribed })
      }
      const url = typeof profile.baseURL === 'string' ? profile.baseURL : ''
      return {
        baseURL: url.length > 0 ? url : '',
        directoryEntry: true,
        settingsNs: entry.settingsNs,
        namespaceDescribed,
        profilePresent: true,
      }
    } catch {
      return miss({})
    }
  }

  /**
   * Manually (re)probe the local server for a model's context window.
   * @param model - model id to probe; defaults to the last observed model.
   * @returns the current model context info after the probe attempt.
   */
  async probeModel(model?: string): Promise<ModelContextInfo | null> {
    const target = model ?? this.modelTracker.info?.model
    if (target === undefined) return this.modelInfo
    // Resolve the provider PER MODEL first: the global "last observed" slot may
    // belong to a different model, and probing through the wrong provider's
    // baseURL would query the wrong server.
    const provider = this.modelTracker.providerFor(target) ?? this.modelTracker.info?.provider
    // A manual probe is the operator's word: clear the auto-probe give-up
    // counter so this attempt always runs.
    this.modelTracker.clearProbeFailures(target)
    await this.runProbe(target, provider)
    return this.modelInfo
  }

  /**
   * Provide the summarizer used for pyramid consolidation. Called by the
   * compaction engine once it loads.
   * @param summarize - a summarizer folding several memory texts into one.
   */
  setSummarizer(summarize: SummarizeFn): void {
    this.requireEngine().setSummarizer(summarize)
  }

  /**
   * Store a new memory under a tier.
   * @param text - the summary text.
   * @param tier - the target tier.
   * @param options - optional importance and provenance.
   * @returns the stored document.
   */
  storeMemory(text: string, tier: Tier, options?: StoreMemoryOptions) {
    return this.requireEngine().storeMemory(text, tier, options)
  }

  /**
   * Supersede a memory family (see MemoryEngine.supersedePrior): the newest
   * checkpoint digest replaces every prior same-session digest in retrieval,
   * while the rows stay for audit.
   * @param sessionId - the session whose prior digests are replaced.
   * @param kind - the family kind.
   * @param keepId - the id of the NEW superseding memory.
   * @returns how many prior memories were marked superseded.
   */
  supersedePrior(sessionId: string, kind: MemoryKind, keepId: string): number {
    return this.requireEngine().supersedePrior(sessionId, kind, keepId)
  }

  /**
   * Retrieve the most relevant memories for a query.
   * @param query - the query text.
   * @param k - maximum hits.
   * @param minScore - optional per-call similarity floor.
   * @returns sorted, filtered hits.
   */
  retrieve(
    query: string,
    k?: number,
    minScore?: number,
    options?: {
      reinforce?: boolean
      currentSessionId?: string
      /** Semantic kinds that must NOT come back from this call. */
      kindsExclude?: readonly MemoryKind[]
      /** Memory ids that must NOT come back (pre-topK filtering). */
      excludeIds?: readonly string[]
    },
  ): Promise<RetrievalHit[]> {
    return this.requireEngine().retrieve(query, k, minScore, options)
  }

  /** Whether any stored memory has exactly this text (ingest dedup helper). */
  hasText(text: string): boolean {
    return this.requireEngine().hasText(text)
  }

  /**
   * Drop per-session fold-quality recall counters for evicted (idle) sessions
   * — bounded RAM alongside the engine's own per-session maps.
   */
  evictFlRecalls(stale: readonly string[]): void {
    for (const sessionId of stale) this.flRecalls.delete(sessionId)
  }

  /** Whether any stored memory has this text after fuzzy normalization (dedup helper). */
  hasTextNormalized(text: string): boolean {
    return this.requireEngine().hasTextNormalized(text)
  }

  /** Read plugin state from the persistent KV table (survives restarts). */
  kvGet(key: string): string | undefined {
    this.requireEngine()
    return this.store?.kvGet(key)
  }

  /** Write plugin state to the persistent KV table (survives restarts). */
  kvSet(key: string, value: string): void {
    this.requireEngine()
    this.store?.kvSet(key, value)
  }

  /** Delete plugin state from the persistent KV table. */
  kvDelete(key: string): void {
    this.requireEngine()
    this.store?.kvDelete(key)
  }

  /**
   * Delete prefixed KV keys whose last write is older than `cutoffMs`.
   * @param prefix - key prefix, e.g. `compression:`.
   * @param cutoffMs - epoch-ms cutoff.
   * @returns the number of rows deleted (0 without a store).
   */
  kvDeleteOlderThan(prefix: string, cutoffMs: number): number {
    this.requireEngine()
    return this.store?.kvDeleteOlderThan(prefix, cutoffMs) ?? 0
  }

  /**
   * Archive one oversized tool result verbatim (tool-result CCR).
   * @param record - the archived payload (content-addressed by ref).
   * @returns true when a new row was inserted.
   */
  archiveToolResult(record: ToolResultRecord): boolean {
    this.requireEngine()
    return this.store?.archiveToolResult(record) ?? false
  }

  /**
   * Read an archived tool result back by ref.
   * @param ref - the archive ref.
   * @returns the record, or `undefined` when unknown.
   */
  getToolResult(ref: string): ToolResultRecord | undefined {
    this.requireEngine()
    return this.store?.getToolResult(ref)
  }

  /**
   * Find the newest archived result for one tool call.
   * @param callId - the tool call id.
   * @returns the record, or `undefined` when the call was never archived.
   */
  findToolResultByCallId(callId: string): ToolResultRecord | undefined {
    this.requireEngine()
    return this.store?.findToolResultByCallId(callId)
  }

  /**
   * List archived tool results, newest first, without their full text.
   * @param limit - maximum rows to return.
   * @returns the listing.
   */
  listToolResults(limit?: number): ToolResultMeta[] {
    this.requireEngine()
    return this.store?.listToolResults(limit) ?? []
  }

  /**
   * Search archived tool-result text by substring.
   * @param query - the substring to look for.
   * @param limit - maximum rows to return.
   * @returns matching listings.
   */
  searchToolResults(query: string, limit?: number): ToolResultMeta[] {
    this.requireEngine()
    return this.store?.searchToolResults(query, limit) ?? []
  }

  // --- folded history ranges: reversible compaction (see fold-archive.ts) ---

  /**
   * Archive the exact messages one compression folded into a summary.
   * @param input - the folded payload.
   * @returns the archive ref, or `null` when the store is unavailable.
   */
  archiveFoldedRange(input: {
    readonly messages: number
    readonly chars: number
    readonly tokens: number
    readonly summary: string
    readonly original: string
    readonly sessionId?: string | undefined
    readonly attachments?: readonly FoldAttachmentInsert[] | undefined
    readonly embedding?: readonly number[] | undefined
  }): string | null {
    this.requireEngine()
    return this.store?.archiveFoldedRange(input) ?? null
  }

  /**
   * Read the non-text blocks (images, files) stored for one folded range.
   * @param ref - the archive ref.
   * @returns the attachment records in message order, empty when none.
   */
  getFoldAttachments(ref: string): FoldAttachmentRecord[] {
    this.requireEngine()
    return this.store?.getFoldAttachments(ref) ?? []
  }

  /**
   * The newest folded ranges of one session carrying a summary embedding —
   * the matching side of the implicit-recall scan.
   * @param sessionId - owning session.
   * @param limit - how many recent folds to consider.
   */
  recentFoldEmbeddings(sessionId: string, limit: number): { ref: string; embedding: number[] }[] {
    this.requireEngine()
    return this.store?.recentFoldEmbeddings(sessionId, limit) ?? []
  }

  /**
   * The superseded checkpoint texts of one session — idle-time
   * consolidation's raw material.
   * @param sessionId - owning session.
   * @param limit - how many newest superseded texts to return.
   */
  supersededCheckpointTexts(sessionId: string, limit?: number): { count: number; ids: string[]; texts: string[] } {
    this.requireEngine()
    return this.store?.supersededCheckpointTexts(sessionId, limit) ?? { count: 0, ids: [], texts: [] }
  }

  /**
   * Stamp checkpoints as consumed by an idle consolidation, so they never
   * re-qualify as consolidation input.
   * @param ids - the checkpoint ids merged into the long memory.
   */
  markCheckpointsConsolidated(ids: readonly string[]): void {
    this.requireEngine()
    this.store?.markCheckpointsConsolidated(ids)
  }

  /**
   * Back-fill one folded range's summary embedding AFTER the archive row
   * exists — the fold commit path must not wait on a possibly-slow embedder
   * (TransformersEmbedder inits/downloads its ONNX model on first use).
   * @param ref - the archive ref.
   * @param embedding - the summary embedding vector.
   */
  patchFoldEmbedding(ref: string, embedding: readonly number[]): void {
    this.requireEngine()
    this.store?.patchFoldEmbedding(ref, embedding)
  }

  /**
   * Count one IMPLICIT folded-range recall (the engine's semantic scan
   * matched the conversation against a fold summary) into the same
   * per-session counter an explicit `memory_expand` read bumps — both feed
   * one recall loop. The durable evidence stays in the engine's ledger row.
   * @param sessionId - the session whose fold was recalled.
   */
  noteFlRecall(sessionId: string): void {
    this.flRecalls.set(sessionId, (this.flRecalls.get(sessionId) ?? 0) + 1)
  }

  /**
   * Read a folded range back, exact text included.
   * @param ref - the archive ref.
   * @returns the record, or `undefined` when unknown.
   */
  getFoldedRange(ref: string): FoldedRangeRecord | undefined {
    this.requireEngine()
    return this.store?.getFoldedRange(ref)
  }

  /**
   * List folded ranges, newest first, without their original text.
   * @param limit - maximum rows to return.
   * @returns the listing.
   */
  listFoldedRanges(limit?: number): FoldedRangeMeta[] {
    this.requireEngine()
    return this.store?.listFoldedRanges(limit) ?? []
  }

  /**
   * Keyword-search folded ranges (summary and original text).
   * @param query - the substring to look for.
   * @param limit - maximum rows to return.
   * @returns matching listings.
   */
  searchFoldedRanges(query: string, limit?: number): FoldedRangeMeta[] {
    this.requireEngine()
    return this.store?.searchFoldedRanges(query, limit) ?? []
  }

  /** Record that a folded range was read back through `memory_expand`. */
  markFoldedRangeRestored(ref: string): void {
    this.requireEngine()
    this.store?.markFoldedRangeRestored(ref)
  }

  /** @returns the folded-range archive size (rows, chars, tokens). */
  foldedRangeStats(): { count: number; chars: number; tokens: number } {
    this.requireEngine()
    return this.store?.foldedRangeStats() ?? { count: 0, chars: 0, tokens: 0 }
  }

  /**
   * Delete folded ranges older than a timestamp.
   * @param beforeTs - epoch-millisecond cutoff (exclusive).
   * @returns the number of deleted rows.
   */
  pruneFoldedRanges(beforeTs: number): number {
    this.requireEngine()
    return this.store?.pruneFoldedRanges(beforeTs) ?? 0
  }

  /**
   * Keep only the newest N folded ranges.
   * @param maxEntries - the cap.
   * @returns the number of deleted rows.
   */
  trimFoldedRanges(maxEntries: number): number {
    this.requireEngine()
    return this.store?.trimFoldedRanges(maxEntries) ?? 0
  }

  /** @returns the number of archived tool results. */
  countToolResults(): number {
    this.requireEngine()
    return this.store?.countToolResults() ?? 0
  }

  /** @returns the total archived text size in code points. */
  toolResultChars(): number {
    this.requireEngine()
    return this.store?.toolResultChars() ?? 0
  }

  /**
   * Delete archived tool results older than a timestamp.
   * @param timestamp - epoch milliseconds cutoff (exclusive).
   * @returns the number of deleted rows.
   */
  deleteToolResultsBefore(timestamp: number): number {
    this.requireEngine()
    return this.store?.deleteToolResultsBefore(timestamp) ?? 0
  }

  /**
   * Keep only the newest N archived tool results.
   * @param maxEntries - the number of rows to keep.
   * @returns the number of deleted rows.
   */
  trimToolResults(maxEntries: number): number {
    this.requireEngine()
    return this.store?.trimToolResults(maxEntries) ?? 0
  }

  /**
   * Append one context-accounting event (see usage-ledger.ts).
   * @param record - the event to store.
   */
  recordUsageEvent(record: UsageEventRecord): void {
    this.requireEngine()
    this.store?.recordUsageEvent(record)
  }

  /**
   * Record one successful archive read-back (`memory_expand`) as a ledger
   * event: kind=expand_restore, value = code points returned, detail carrying
   * the ref (its `fl_`/`tr_` prefix distinguishes folded ranges from archived
   * tool results), the returned size, and whether the read was truncated.
   *
   * Written straight to the store rather than through `UsageLedger.record`:
   * the ledger instance is owned by the compaction engine, and the
   * `usage` back-reference below deliberately exposes only read paths. The
   * row lands in the same `usage_events` table, so the ledger summary reports
   * it and the retention sweep prunes it with everything else. Best-effort by
   * the ledger's own contract: a failure is logged, never thrown.
   *
   * @param input - the ref read back, how much text came back, and whether the
   *   read stopped before the end of the archived text.
   */
  recordExpandRestore(input: ExpandRestoreEvent): void {
    this.requireEngine()
    const store = this.store
    if (store === null) return
    const returned = Math.max(1, Math.round(input.returnedChars))
    try {
      store.recordUsageEvent({
        ts: Date.now(),
        kind: USAGE_KIND.expandRestore,
        value: returned,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        detail: 'ref=' + input.ref + ' chars=' + returned
          + ' truncated=' + (input.truncated ? 1 : 0),
      })
    } catch (error) {
      this.context.logger.warn(
        '[memoryContext] expand-restore ledger write failed for ' + input.ref + ': '
          + (error instanceof Error ? error.message : String(error)),
      )
    }
    // Fold-quality recall signal (track 3): an fl_ read-back means the agent
    // had to HUNT for what a fold removed.
    if (input.ref.startsWith(FOLDED_REF_PREFIX) && input.sessionId !== undefined) {
      this.flRecalls.set(input.sessionId, (this.flRecalls.get(input.sessionId) ?? 0) + 1)
    }
  }

  /**
   * Best-effort embed one text with the configured embedder. Used by the
   * compaction engine for goal-conditioned node importance (the task-state
   * block is the goal reference; candidate cut nodes are the inputs).
   * @param text - the text to embed (callers pre-clip the length).
   * @returns the embedding vector, or `undefined` when the embedder is
   *   unavailable or failed — callers must treat undefined as "not
   *   important" and fall back to their non-semantic behaviour.
   */
  async embedText(text: string): Promise<readonly number[] | undefined> {
    const embedder = this.embedder
    if (embedder === null) return undefined
    try {
      return await embedder.embed(text)
    } catch (error) {
      this.context.logger.warn(
        '[memoryContext] embed failed: ' + (error instanceof Error ? error.message : String(error)),
      )
      return undefined
    }
  }

  /**
   * Cumulative count of fl_ (folded-range) read-backs for one session —
   * the fold-quality recall signal. In-memory: a restart resets it to zero
   * together with the same counter's inputs; the durable truth stays in the
   * expand_restore ledger events.
   * @param sessionId - the session whose folded ranges are queried.
   */
  flRecallCount(sessionId: string): number {
    return this.flRecalls.get(sessionId) ?? 0
  }

  /**
   * Sum context-accounting events per kind.
   * @param sinceTs - epoch-millisecond lower bound (inclusive); omit for all time.
   * @returns the per-kind totals.
   */
  usageTotals(sinceTs?: number): UsageTotal[] {
    this.requireEngine()
    return this.store?.usageTotals(sinceTs) ?? []
  }

  /**
   * Read the newest context-accounting events.
   * @param limit - maximum rows.
   * @returns the events, newest first.
   */
  listUsageEvents(limit?: number): UsageEventRecord[] {
    this.requireEngine()
    return this.store?.listUsageEvents(limit) ?? []
  }

  /**
   * Delete context-accounting events older than a timestamp.
   * @param beforeTs - epoch-millisecond cutoff (exclusive).
   * @returns the number of deleted rows.
   */
  pruneUsageEvents(beforeTs: number): number {
    this.requireEngine()
    return this.store?.pruneUsageEvents(beforeTs) ?? 0
  }

  /**
   * Sum ledger values per kind and detail label (per provider/model buckets).
   * @param sinceTs - epoch-millisecond lower bound (inclusive).
   * @returns one row per (kind, detail) pair.
   */
  usageTotalsByDetail(sinceTs?: number): UsageDetailTotal[] {
    this.requireEngine()
    return this.store?.usageTotalsByDetail(sinceTs) ?? []
  }

  /** Run a forgetting sweep. */
  forget() {
    return this.requireEngine().forget()
  }

  /** Consolidate the pyramid (merge mid memories into long). */
  consolidate(target?: SummarizationTarget) {
    return this.requireEngine().consolidate(target)
  }

  /** Run forgetting then pyramid consolidation. */
  rebalance(target?: SummarizationTarget) {
    return this.requireEngine().rebalance(target)
  }

  /** A point-in-time status snapshot. */
  status() {
    return this.requireEngine().status()
  }

  /** Generate a compact structured index of the memory store. */
  generateIndex(limit?: number) {
    return this.requireEngine().generateIndex(limit)
  }

  /** Audit the store for duplicates, conflicts, and stale entries. */
  maintain() {
    return this.requireEngine().maintain()
  }

  /**
   * Back-reference to the compaction engine, set by MemoryCompactionEngine
   * after construction. Allows tools.ts to reach the compressor for force-
   * compress requests without injecting the compaction entry directly.
   *
   * The type mirrors the HistoryCompressor surface used by tools.ts; the full
   * class lives in memory-compaction.ts (avoiding a circular import here).
   */
  compactionEngine: {
    /** The Agent that last owned a session (manual surface compaction). */
    agentFor: (sessionId: string) => Agent | undefined
    /** Fold the session SURFACE to the unified fold target. */
    foldNow: (agent: Agent, signal: AbortSignal, force?: boolean) => Promise<CompactionResult | null>
    /**
     * `/compact-force` entry honoring the host compaction turn contract: with
     * an open turn the fold runs now (`lane: 'ran'`); on an idle session the
     * forced fold is queued (persisted) to the next pre-step (`lane: 'queued'`),
     * where it runs inside a real turn before the next model request.
     */
    requestForcedFold: (agent: Agent, signal: AbortSignal) => Promise<ForcedFoldOutcome>
    /** The compaction engine's sanitizer cap, reused by the memory_ingest tool. */
    sanitizerConfig: SanitizerConfig | null
    /** Summarizer route/deadline beliefs for `memory_status` diagnostics. */
    summarizerDiagnostics: () => {
      route: string | undefined
      locality: 'local' | 'cloud'
      emaMs: number | undefined
      timeoutMs: number
      retryMs: number
    } | undefined
  } | null = null

  /**
   * Back-reference to the compaction engine's VectorRetriever, set after
   * construction. Lets tools.ts reuse the engine's configured retriever
   * (rag_* config) instead of constructing a hard-coded one.
   */
  retriever: { ingest: (text: string, source: string) => Promise<void> } | null = null

  /**
   * Back-reference to the plugin context-accounting ledger, set by
   * MemoryCompactionEngine after construction. Lets `memory_status` report what
   * the plugin did to the context and how the provider billed it.
   */
  usage: {
    summary: (days?: number) => UsageSummary
    totals: (sinceTs?: number) => UsageTotal[]
    recent: (limit?: number) => UsageEventRecord[]
  } | null = null

  /**
   * Context-accounting summary over the last N days.
   * @param days - the window in days (default 7).
   * @returns the summary, or `undefined` when the ledger is not loaded.
   */
  usageSummary(days = 7): UsageSummary | undefined {
    return this.usage?.summary(days)
  }

  /** Hard reset: clear all memories and the index. */
  reset(): void {
    this.requireEngine().reset()
  }
}

export default MemoryContext
