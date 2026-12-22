import crypto from 'node:crypto';
import { Actor, log } from 'apify';
import { analyzePlugin, buildRunSummary } from './analyzer.js';
import {
  ActorInputSchema,
  DEFAULT_SLUGS_CONCURRENCY,
  MAX_DISCOVERY_PAGES,
  WP_QUERY_PAGE_SIZE,
  type ActorInput,
  type NormalizedActorInput,
  type PluginIntelligenceRecord,
  type RunSummary
} from './types.js';
import { WpOrgApiClient } from './wp-client.js';

export function buildChargeIdempotencyKey(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 24);
  return `plugin-audited:${hash}`;
}

export function normalizeActorInput(raw: ActorInput | null | undefined): NormalizedActorInput {
  const parsed = ActorInputSchema.parse(raw && typeof raw === 'object' ? raw : {});
  const seenSlugs = new Set<string>();
  const slugs: string[] = [];
  for (const s of parsed.slugs ?? []) {
    const clean = s.trim().toLowerCase();
    if (!clean || seenSlugs.has(clean)) continue;
    seenSlugs.add(clean);
    slugs.push(clean);
  }

  const search = parsed.search?.trim() || undefined;
  const tag = search ? undefined : parsed.tag?.trim() || undefined;
  const author = parsed.author?.trim() || undefined;

  return {
    mode: parsed.mode,
    slugs,
    search,
    tag,
    author,
    browse: parsed.browse,
    minActiveInstalls: parsed.minActiveInstalls,
    onlyStaleOrAbandoned: parsed.onlyStaleOrAbandoned,
    maxPlugins: parsed.maxPlugins,
    currentWpVersion: parsed.currentWpVersion.trim()
  };
}

export function passesOutputFilters(
  record: PluginIntelligenceRecord,
  input: Pick<NormalizedActorInput, 'minActiveInstalls' | 'onlyStaleOrAbandoned'>
): boolean {
  if (record.activeInstalls < input.minActiveInstalls) return false;
  if (
    input.onlyStaleOrAbandoned &&
    (record.daysSinceLastUpdate === null || record.daysSinceLastUpdate < 365)
  ) {
    return false;
  }
  return true;
}

export interface RunPipelineDependencies {
  client: WpOrgApiClient;
  pushData: (record: PluginIntelligenceRecord) => Promise<void>;
  chargePluginAudited: (idempotencyKey: string) => Promise<{
    eventChargeLimitReached: boolean;
    chargedCount?: number;
  }>;
  setSummary: (summary: RunSummary) => Promise<void>;
  nowMs?: number;
}

export async function runIntelligencePipeline(
  input: NormalizedActorInput,
  deps: RunPipelineDependencies
): Promise<RunSummary> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const referenceNowMs = deps.nowMs ?? startedAtMs;

  const records: PluginIntelligenceRecord[] = [];
  const missingOrFailedSlugs: string[] = [];
  const emittedSlugs = new Set<string>();
  let totalPluginsEvaluated = 0;
  let totalChargedEvents = 0;
  let stoppedByChargeLimit = false;
  const abortController = new AbortController();

  // Single-flight commit mutex: ALWAYS pushData BEFORE calling charge().
  // Preserves 100% of rows in non-PPE mode (chargedCount === 0 && !eventChargeLimitReached)
  // and immediately halts all remaining workers once eventChargeLimitReached is observed.
  let commitQueue: Promise<void> = Promise.resolve();
  const runCommitExclusive = async (fn: () => Promise<void>): Promise<void> => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = commitQueue;
    commitQueue = prev.then(() => gate);
    await prev;
    try {
      await fn();
    } finally {
      release();
    }
  };

  const commitRecord = async (record: PluginIntelligenceRecord): Promise<boolean> => {
    let committed = false;
    await runCommitExclusive(async () => {
      if (stoppedByChargeLimit || abortController.signal.aborted) return;
      if (records.length >= input.maxPlugins) return;
      if (emittedSlugs.has(record.slug)) return;

      await deps.pushData(record);
      records.push(record);
      emittedSlugs.add(record.slug);
      committed = true;

      const chargeResult = await deps.chargePluginAudited(buildChargeIdempotencyKey(record.slug));
      const charged =
        typeof chargeResult.chargedCount === 'number' ? chargeResult.chargedCount : 1;
      if (charged > 0) {
        totalChargedEvents += charged;
      }

      if (chargeResult.eventChargeLimitReached) {
        stoppedByChargeLimit = true;
        abortController.abort(new Error('EVENT_CHARGE_LIMIT_REACHED'));
        log.info('Pay-per-event spending cap reached; stopping remaining plugins gracefully.', {
          auditedSoFar: records.length
        });
      }
    });
    return committed;
  };

  if (input.mode === 'slugs') {
    const queue = input.slugs.slice(0, input.maxPlugins);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (!stoppedByChargeLimit && !abortController.signal.aborted) {
        const idx = nextIndex++;
        if (idx >= queue.length) break;
        const slug = queue[idx];

        let raw = null;
        try {
          raw = await deps.client.fetchPluginBySlug(slug, abortController.signal);
        } catch (err) {
          if (stoppedByChargeLimit || abortController.signal.aborted) break;
          missingOrFailedSlugs.push(slug);
          log.warning('Failed to fetch plugin by slug', {
            slug,
            error: err instanceof Error ? err.message : String(err)
          });
          continue;
        }

        if (stoppedByChargeLimit || abortController.signal.aborted) break;
        if (!raw) {
          missingOrFailedSlugs.push(slug);
          continue;
        }

        totalPluginsEvaluated += 1;
        const record = analyzePlugin(raw, input.currentWpVersion, referenceNowMs);
        if (!passesOutputFilters(record, input)) continue;
        await commitRecord(record);
      }
    };

    const workerCount = Math.min(DEFAULT_SLUGS_CONCURRENCY, Math.max(1, queue.length));
    if (queue.length > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }
  } else {
    let page = 1;
    let totalPages = 1;
    while (
      page <= totalPages &&
      page <= MAX_DISCOVERY_PAGES &&
      records.length < input.maxPlugins &&
      !stoppedByChargeLimit &&
      !abortController.signal.aborted
    ) {
      const perPage = Math.min(
        WP_QUERY_PAGE_SIZE,
        !input.onlyStaleOrAbandoned && input.minActiveInstalls === 0
          ? Math.max(1, input.maxPlugins - records.length)
          : WP_QUERY_PAGE_SIZE
      );
      const res = await deps.client.queryPluginsPage(
        input,
        page,
        perPage,
        abortController.signal
      );
      const plugins = res.plugins ?? [];
      if (plugins.length === 0) break;

      totalPages = Math.max(page, Number(res.info?.pages ?? page));
      for (const raw of plugins) {
        if (stoppedByChargeLimit || abortController.signal.aborted) break;
        if (records.length >= input.maxPlugins) break;
        if (!raw.slug) continue;

        totalPluginsEvaluated += 1;
        const record = analyzePlugin(raw, input.currentWpVersion, referenceNowMs);
        if (!passesOutputFilters(record, input)) continue;
        await commitRecord(record);
      }

      page += 1;
    }
  }

  const summary = buildRunSummary({
    startedAt,
    completedAtMs: Date.now(),
    startedAtMs,
    mode: input.mode,
    totalPluginsEvaluated,
    records,
    totalChargedEvents,
    stoppedByChargeLimit,
    missingOrFailedSlugs
  });

  await deps.setSummary(summary);
  return summary;
}

const isMainModule =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('main.js');

if (isMainModule) {
  await Actor.init();
  try {
    const rawInput = (await Actor.getInput<ActorInput>()) ?? {};
    const input = normalizeActorInput(rawInput);

    if (input.mode === 'slugs' && input.slugs.length === 0) {
      throw new Error("Mode 'slugs' requires at least one WordPress.org plugin slug in 'slugs'.");
    }

    log.info('Starting WordPress Plugin Intelligence Auditor', {
      mode: input.mode,
      slugsCount: input.slugs.length,
      search: input.search ?? null,
      tag: input.tag ?? null,
      author: input.author ?? null,
      browse: input.browse,
      minActiveInstalls: input.minActiveInstalls,
      onlyStaleOrAbandoned: input.onlyStaleOrAbandoned,
      maxPlugins: input.maxPlugins,
      currentWpVersion: input.currentWpVersion
    });

    const summary = await runIntelligencePipeline(input, {
      client: new WpOrgApiClient(),
      pushData: async (record) => {
        await Actor.pushData(record);
      },
      chargePluginAudited: async (idempotencyKey) => {
        const res = await Actor.charge({
          eventName: 'plugin-audited',
          count: 1,
          idempotencyKey
        });
        return {
          eventChargeLimitReached: Boolean(res?.eventChargeLimitReached),
          chargedCount: typeof res?.chargedCount === 'number' ? res.chargedCount : 1
        };
      },
      setSummary: async (runSummary) => {
        await Actor.setValue('SUMMARY', runSummary);
      }
    });

    log.info('Audit run completed', summary);

    if (summary.stoppedByChargeLimit) {
      await Actor.exit('Reached pay-per-event spending cap; exiting gracefully.');
    } else {
      await Actor.exit();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error('Actor failed', { error: message });
    await Actor.fail(message);
  }
}
