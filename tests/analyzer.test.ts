import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  analyzePlugin,
  classifyMaintenanceStatus,
  isTestedVersionCurrent,
  parseWpDateToIso
} from '../src/analyzer.js';
import {
  buildChargeIdempotencyKey,
  normalizeActorInput,
  runIntelligencePipeline
} from '../src/main.js';
import type { PluginIntelligenceRecord, WpOrgRawPlugin } from '../src/types.js';
import {
  buildPluginInformationUrl,
  buildQueryPluginsUrl,
  WpOrgApiClient
} from '../src/wp-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const FIXED_NOW_MS = Date.parse('2026-12-22T00:00:00.000Z');

describe('WordPress Plugin Intelligence & Acquisition Auditor', () => {
  it('validates .actor/actor.json (<= 250 chars, 256 MB) and Draft-07 dataset_schema.json', () => {
    const actorJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, '.actor/actor.json'), 'utf8')
    );
    expect(actorJson.defaultMemoryMbytes).toBe(256);
    expect(actorJson.minMemoryMbytes).toBe(256);
    expect(actorJson.maxMemoryMbytes).toBe(1024);
    expect(actorJson.description.length).toBeLessThanOrEqual(250);
    expect(actorJson.input).toBe('./input_schema.json');
    expect(actorJson.output).toBe('./output_schema.json');
    expect(actorJson.storages?.dataset).toBe('./dataset_schema.json');

    const outputSchema = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, '.actor/output_schema.json'), 'utf8')
    );
    expect(outputSchema.properties.results.template).toBe('{{links.apiDefaultDatasetUrl}}/items');
    expect(outputSchema.properties.summary.template).toBe(
      '{{links.apiDefaultKeyValueStoreUrl}}/records/SUMMARY'
    );

    const datasetSchema = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, '.actor/dataset_schema.json'), 'utf8')
    );
    expect(datasetSchema.fields.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(datasetSchema.fields.type).toBe('object');
    expect(datasetSchema.fields.additionalProperties).toBe(true);
    expect(datasetSchema.fields.properties.version.type).toEqual(['string', 'null']);
    expect(datasetSchema.fields.properties.supportResolutionRatePct.type).toEqual([
      'number',
      'null'
    ]);
    expect(Object.keys(datasetSchema.views)).toEqual([
      'overview',
      'maintenance_risk',
      'acquisition_signals'
    ]);

    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
    expect((dockerfile.match(/WORKDIR \/usr\/src\/app/g) || []).length).toBe(2);
    expect(dockerfile).toContain(
      'COPY --chown=myuser:myuser --from=builder /usr/src/app/dist ./dist'
    );
  });

  it('builds WP.org API v1.2 URLs properly and ignores tag when search is set', () => {
    const infoUrl = buildPluginInformationUrl('WooCommerce');
    expect(infoUrl).toContain('action=plugin_information');
    expect(infoUrl).toContain('request%5Bslug%5D=woocommerce');
    expect(infoUrl).toContain('request%5Bfields%5D%5Bactive_installs%5D=1');
    expect(infoUrl).toContain('request%5Bfields%5D%5Bsupport_threads_resolved%5D=1');

    const searchUrl = buildQueryPluginsUrl(
      { search: 'seo', tag: 'ignored-tag', author: undefined, browse: 'popular' },
      2,
      100
    );
    expect(searchUrl).toContain('action=query_plugins');
    expect(searchUrl).toContain('request%5Bsearch%5D=seo');
    expect(searchUrl).not.toContain('ignored-tag');
    expect(searchUrl).not.toContain('request%5Bbrowse%5D');
    expect(searchUrl).toContain('request%5Bpage%5D=2');

    const browseUrl = buildQueryPluginsUrl(
      { search: undefined, tag: undefined, author: undefined, browse: 'top-rated' },
      1,
      50
    );
    expect(browseUrl).toContain('request%5Bbrowse%5D=top-rated');
  });

  it('parses WP.org GMT dates, computes maintenanceStatus thresholds, and compares WP major.minor versions', () => {
    expect(parseWpDateToIso('2025-11-18 4:12pm GMT')).toBe('2025-11-18T16:12:00.000Z');
    expect(parseWpDateToIso('2024-01-02')).toBe('2024-01-02T00:00:00.000Z');
    expect(parseWpDateToIso(false)).toBeNull();

    expect(classifyMaintenanceStatus(null)).toBe('UNKNOWN');
    expect(classifyMaintenanceStatus(0)).toBe('ACTIVE');
    expect(classifyMaintenanceStatus(179)).toBe('ACTIVE');
    expect(classifyMaintenanceStatus(180)).toBe('AGING');
    expect(classifyMaintenanceStatus(364)).toBe('AGING');
    expect(classifyMaintenanceStatus(365)).toBe('STALE_1Y');
    expect(classifyMaintenanceStatus(729)).toBe('STALE_1Y');
    expect(classifyMaintenanceStatus(730)).toBe('ABANDONED_2Y_PLUS');

    expect(isTestedVersionCurrent('6.8.1', '6.8')).toBe(true);
    expect(isTestedVersionCurrent('6.9', '6.8')).toBe(true);
    expect(isTestedVersionCurrent('7.0', '6.8')).toBe(true);
    expect(isTestedVersionCurrent('6.7.2', '6.8')).toBe(false);
    expect(isTestedVersionCurrent('5.9', '6.8')).toBe(false);
    expect(isTestedVersionCurrent(null, '6.8')).toBe(false);
  });

  it('computes supportResolutionRatePct, riskFlags, and acquisitionSignal accurately', () => {
    const abandonedTarget: WpOrgRawPlugin = {
      slug: 'legacy-seo-tool',
      name: 'Legacy SEO &amp; Schema',
      version: '1.4.2',
      author: '<a href="https://profiles.wordpress.org/dev/">Jane Dev</a>',
      author_profile: 'https://profiles.wordpress.org/dev/',
      homepage: 'https://legacyseo.example/',
      short_description: 'Old <b>SEO</b> plugin.',
      tags: { seo: 'SEO', schema: 'Schema' },
      active_installs: 25_000,
      downloaded: 450_000,
      rating: 62,
      num_ratings: 40,
      support_threads: 20,
      support_threads_resolved: 4,
      requires: '5.0',
      tested: '6.3',
      requires_php: '7.2',
      added: '2018-05-01',
      last_updated: '2024-11-01 10:00am GMT' // ~781 days before 2026-12-22
    };
    const rec = analyzePlugin(abandonedTarget, '6.8', FIXED_NOW_MS);
    expect(rec.name).toBe('Legacy SEO & Schema');
    expect(rec.author).toBe('Jane Dev');
    expect(rec.shortDescription).toBe('Old SEO plugin.');
    expect(rec.tags).toEqual(['seo', 'schema']);
    expect(rec.ratingStars).toBe(3.1);
    expect(rec.supportResolutionRatePct).toBe(20);
    expect(rec.daysSinceLastUpdate).toBeGreaterThanOrEqual(730);
    expect(rec.maintenanceStatus).toBe('ABANDONED_2Y_PLUS');
    expect(rec.isTestedOnCurrentWp).toBe(false);
    expect(rec.acquisitionSignal).toBe(true);
    expect(rec.riskFlags).toEqual(
      expect.arrayContaining([
        'ABANDONED_2Y_PLUS',
        'UNTESTED_CURRENT_WP',
        'LOW_SUPPORT_RESOLUTION',
        'LOW_RATING'
      ])
    );

    const healthyPlugin: WpOrgRawPlugin = {
      slug: 'fresh-plugin',
      name: 'Fresh Plugin',
      active_installs: 100_000,
      rating: 96,
      num_ratings: 500,
      support_threads: 0,
      support_threads_resolved: 0,
      tested: '6.8.2',
      last_updated: '2026-12-01 1:00pm GMT'
    };
    const healthyRec = analyzePlugin(healthyPlugin, '6.8', FIXED_NOW_MS);
    expect(healthyRec.supportResolutionRatePct).toBeNull();
    expect(healthyRec.maintenanceStatus).toBe('ACTIVE');
    expect(healthyRec.isTestedOnCurrentWp).toBe(true);
    expect(healthyRec.acquisitionSignal).toBe(false);
    expect(healthyRec.riskFlags).toEqual([]);
  });

  it('preserves rows in non-PPE mode, enforces push-before-charge, and stops concurrent workers at PPE spending cap', async () => {
    expect(buildChargeIdempotencyKey('WooCommerce')).toBe(
      buildChargeIdempotencyKey('woocommerce')
    );
    expect(buildChargeIdempotencyKey('woocommerce')).not.toBe(
      buildChargeIdempotencyKey('akismet')
    );

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      const slug = u.searchParams.get('request[slug]') || 'unknown';
      await new Promise((r) => setTimeout(r, 10));
      return new Response(
        JSON.stringify({
          slug,
          name: `Plugin ${slug}`,
          version: '1.0.0',
          active_installs: 20_000,
          rating: 90,
          num_ratings: 10,
          support_threads: 10,
          support_threads_resolved: 2,
          tested: '6.8',
          last_updated: '2026-12-10 12:00pm GMT'
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    // 1. Non-PPE mode: chargedCount=0 & eventChargeLimitReached=false MUST save all rows
    const order: string[] = [];
    const freeRows: PluginIntelligenceRecord[] = [];
    const freeSummary = await runIntelligencePipeline(
      normalizeActorInput({ mode: 'slugs', slugs: ['a', 'b', 'c'], maxPlugins: 5 }),
      {
        client: new WpOrgApiClient({ fetchImpl: mockFetch, maxRetries: 0 }),
        pushData: async (r) => {
          order.push(`push:${r.slug}`);
          freeRows.push(r);
        },
        chargePluginAudited: async (key) => {
          order.push(`charge:${key}`);
          return { eventChargeLimitReached: false, chargedCount: 0 };
        },
        setSummary: async () => {},
        nowMs: FIXED_NOW_MS
      }
    );
    expect(freeRows.length).toBe(3);
    expect(freeSummary.totalPluginsAudited).toBe(3);
    expect(freeSummary.totalChargedEvents).toBe(0);
    expect(freeSummary.stoppedByChargeLimit).toBe(false);
    expect(order[0].startsWith('push:')).toBe(true);
    expect(order[1].startsWith('charge:')).toBe(true);

    // 2. Push failure MUST prevent charging
    const chargeAfterPushError = vi.fn(async () => ({
      eventChargeLimitReached: false,
      chargedCount: 1
    }));
    await expect(
      runIntelligencePipeline(
        normalizeActorInput({ mode: 'slugs', slugs: ['a'], maxPlugins: 5 }),
        {
          client: new WpOrgApiClient({ fetchImpl: mockFetch, maxRetries: 0 }),
          pushData: async () => {
            throw new Error('PUSH_FAILED');
          },
          chargePluginAudited: chargeAfterPushError,
          setSummary: async () => {},
          nowMs: FIXED_NOW_MS
        }
      )
    ).rejects.toThrow('PUSH_FAILED');
    expect(chargeAfterPushError).not.toHaveBeenCalled();

    // 3. Concurrent PPE cap: 6 slugs with concurrency 5 stops cleanly at charge #2
    const cappedRows: PluginIntelligenceRecord[] = [];
    const charges: string[] = [];
    const cappedSummary = await runIntelligencePipeline(
      normalizeActorInput({
        mode: 'slugs',
        slugs: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'],
        maxPlugins: 10
      }),
      {
        client: new WpOrgApiClient({ fetchImpl: mockFetch, maxRetries: 0 }),
        pushData: async (r) => {
          cappedRows.push(r);
        },
        chargePluginAudited: async (key) => {
          charges.push(key);
          return {
            eventChargeLimitReached: charges.length >= 2,
            chargedCount: 1
          };
        },
        setSummary: async () => {},
        nowMs: FIXED_NOW_MS
      }
    );
    expect(cappedRows.length).toBe(2);
    expect(charges.length).toBe(2);
    expect(cappedSummary.totalChargedEvents).toBe(2);
    expect(cappedSummary.stoppedByChargeLimit).toBe(true);
  });
});
