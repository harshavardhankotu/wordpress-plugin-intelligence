import { z } from 'zod';

export type AuditMode = 'discovery' | 'slugs';
export type BrowsePreset = 'popular' | 'new' | 'updated' | 'top-rated' | 'featured';
export type MaintenanceStatus =
  | 'ACTIVE'
  | 'AGING'
  | 'STALE_1Y'
  | 'ABANDONED_2Y_PLUS'
  | 'UNKNOWN';

export const ActorInputSchema = z.object({
  mode: z.enum(['discovery', 'slugs']).default('discovery'),
  slugs: z.array(z.string()).optional(),
  search: z.string().optional(),
  tag: z.string().optional(),
  author: z.string().optional(),
  browse: z.enum(['popular', 'new', 'updated', 'top-rated', 'featured']).default('popular'),
  minActiveInstalls: z.coerce.number().int().min(0).default(0),
  onlyStaleOrAbandoned: z.boolean().default(false),
  maxPlugins: z.coerce.number().int().min(1).max(2000).default(50),
  currentWpVersion: z.string().trim().min(1).default('6.8')
});

export type ActorInput = z.input<typeof ActorInputSchema>;

export interface NormalizedActorInput {
  mode: AuditMode;
  slugs: string[];
  search?: string;
  tag?: string;
  author?: string;
  browse: BrowsePreset;
  minActiveInstalls: number;
  onlyStaleOrAbandoned: boolean;
  maxPlugins: number;
  currentWpVersion: string;
}

/** Raw shape returned by WordPress.org Plugins API v1.2 */
export interface WpOrgRawPlugin {
  slug?: string;
  name?: string;
  version?: string | false;
  author?: string | false;
  author_profile?: string | false;
  homepage?: string | false;
  donate_link?: string | false;
  short_description?: string | false;
  description?: string | false;
  tags?: Record<string, string> | string[] | false;
  active_installs?: number | string;
  downloaded?: number | string | null;
  rating?: number | string | null;
  num_ratings?: number | string;
  support_threads?: number | string | null;
  support_threads_resolved?: number | string | null;
  requires?: string | false;
  tested?: string | false;
  requires_php?: string | false;
  added?: string | false;
  last_updated?: string | false;
}

export interface WpOrgQueryResponse {
  info?: {
    page?: number;
    pages?: number;
    results?: number;
  };
  plugins?: WpOrgRawPlugin[];
}

export interface PluginIntelligenceRecord {
  // Identity
  slug: string;
  name: string;
  version: string | null;
  author: string | null;
  authorProfile: string | null;
  homepage: string | null;
  pluginUrl: string;
  shortDescription: string | null;
  tags: string[];

  // Adoption & Quality
  activeInstalls: number;
  downloaded: number | null;
  ratingPct: number | null;
  ratingStars: number | null;
  numRatings: number;
  supportThreads: number | null;
  supportThreadsResolved: number | null;
  supportResolutionRatePct: number | null;

  // Compatibility & Freshness
  requiresWp: string | null;
  testedUpToWp: string | null;
  requiresPhp: string | null;
  addedDate: string | null;
  lastUpdatedIso: string | null;
  daysSinceLastUpdate: number | null;
  isTestedOnCurrentWp: boolean;

  // Actionable Signals
  maintenanceStatus: MaintenanceStatus;
  riskFlags: string[];
  acquisitionSignal: boolean;
}

export interface RunSummary {
  startedAt: string;
  completedAt: string;
  durationMs: number;
  mode: AuditMode;
  totalPluginsEvaluated: number;
  totalPluginsAudited: number;
  totalChargedEvents: number;
  stoppedByChargeLimit: boolean;
  missingOrFailedSlugs: string[];
  abandonedCount: number;
  staleCount: number;
  untestedCurrentWpCount: number;
  acquisitionSignalCount: number;
}

export const WP_ORG_API_BASE_URL = 'https://api.wordpress.org/plugins/info/1.2/';
export const DEFAULT_USER_AGENT =
  'WordPressPluginIntelligence/1.0 (+https://apify.com/store)';
export const MAX_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_SLUGS_CONCURRENCY = 5;
export const WP_QUERY_PAGE_SIZE = 100;
export const MAX_DISCOVERY_PAGES = 25;
