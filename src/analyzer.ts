import type {
  AuditMode,
  MaintenanceStatus,
  PluginIntelligenceRecord,
  RunSummary,
  WpOrgRawPlugin
} from './types.js';

const MS_PER_DAY = 86_400_000;

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

export function cleanText(raw: string | false | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const stripped = raw.replace(/<[^>]+>/g, ' ');
  const decoded = decodeHtmlEntities(stripped).replace(/\s+/g, ' ').trim();
  return decoded.length > 0 ? decoded : null;
}

function cleanUrl(raw: string | false | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function toFiniteNumber(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

/**
 * Parses WordPress.org date strings including "2025-11-18 4:12pm GMT", ISO-8601,
 * and plain "YYYY-MM-DD" dates strictly into a UTC ISO string.
 */
export function parseWpDateToIso(raw: string | false | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Format: "2025-11-18 4:12pm GMT" or "2025-11-18 16:12 GMT"
  const wpMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?(?:\s+(GMT|UTC))?$/i
  );
  if (wpMatch) {
    const [, yStr, mStr, dStr, hStr, minStr, sStr, meridiem] = wpMatch;
    let hour = Number(hStr);
    if (meridiem) {
      const lower = meridiem.toLowerCase();
      if (lower === 'pm' && hour < 12) hour += 12;
      if (lower === 'am' && hour === 12) hour = 0;
    }
    const sec = sStr ? Number(sStr) : 0;
    const ms = Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr), hour, Number(minStr), sec);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }

  // Plain date: "YYYY-MM-DD"
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T00:00:00.000Z`);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }

  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function extractMajorMinor(version: string | null | undefined): [number, number] | null {
  if (!version) return null;
  const match = String(version).trim().match(/(\d+)\.(\d+)/);
  if (!match) {
    const majorOnly = String(version).trim().match(/^(\d+)$/);
    if (!majorOnly) return null;
    return [Number(majorOnly[1]), 0];
  }
  return [Number(match[1]), Number(match[2])];
}

/**
 * Compares major.minor of plugin `testedUpToWp` against `currentWpVersion`.
 */
export function isTestedVersionCurrent(
  testedUpToWp: string | null | undefined,
  currentWpVersion: string
): boolean {
  const tested = extractMajorMinor(testedUpToWp);
  const current = extractMajorMinor(currentWpVersion);
  if (!tested || !current) return false;
  if (tested[0] > current[0]) return true;
  if (tested[0] === current[0] && tested[1] >= current[1]) return true;
  return false;
}

export function classifyMaintenanceStatus(daysSinceLastUpdate: number | null): MaintenanceStatus {
  if (daysSinceLastUpdate === null || !Number.isFinite(daysSinceLastUpdate)) {
    return 'UNKNOWN';
  }
  if (daysSinceLastUpdate < 180) return 'ACTIVE';
  if (daysSinceLastUpdate < 365) return 'AGING';
  if (daysSinceLastUpdate < 730) return 'STALE_1Y';
  return 'ABANDONED_2Y_PLUS';
}

function normalizeTags(raw: WpOrgRawPlugin['tags']): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return Array.from(
      new Set(raw.map((t) => String(t).trim().toLowerCase()).filter(Boolean))
    );
  }
  if (typeof raw === 'object') {
    return Array.from(
      new Set(Object.keys(raw).map((k) => k.trim().toLowerCase()).filter(Boolean))
    );
  }
  return [];
}

export function analyzePlugin(
  raw: WpOrgRawPlugin,
  currentWpVersion: string,
  nowMs: number = Date.now()
): PluginIntelligenceRecord {
  const slug = String(raw.slug || '').trim().toLowerCase();
  const name = cleanText(raw.name) || slug;
  const version = cleanText(raw.version);
  const author = cleanText(raw.author);
  const authorProfile = cleanUrl(raw.author_profile);
  const homepage = cleanUrl(raw.homepage);
  const pluginUrl = `https://wordpress.org/plugins/${encodeURIComponent(slug)}/`;
  const shortDescription = cleanText(raw.short_description);
  const tags = normalizeTags(raw.tags);

  const activeInstalls = Math.max(0, Math.floor(toFiniteNumber(raw.active_installs) ?? 0));
  const downloadedRaw = toFiniteNumber(raw.downloaded);
  const downloaded = downloadedRaw !== null ? Math.max(0, Math.floor(downloadedRaw)) : null;

  const numRatings = Math.max(0, Math.floor(toFiniteNumber(raw.num_ratings) ?? 0));
  const rawRating = toFiniteNumber(raw.rating);
  const ratingPct = rawRating !== null && numRatings > 0
    ? Math.max(0, Math.min(100, rawRating))
    : (rawRating !== null && rawRating > 0 ? Math.max(0, Math.min(100, rawRating)) : null);
  const ratingStars = ratingPct !== null
    ? Number(((ratingPct / 100) * 5).toFixed(2))
    : null;

  const supportThreadsRaw = toFiniteNumber(raw.support_threads);
  const supportResolvedRaw = toFiniteNumber(raw.support_threads_resolved);
  const supportThreads = supportThreadsRaw !== null ? Math.max(0, Math.floor(supportThreadsRaw)) : null;
  const supportThreadsResolved =
    supportResolvedRaw !== null ? Math.max(0, Math.floor(supportResolvedRaw)) : null;
  const supportResolutionRatePct =
    supportThreads !== null && supportThreads > 0 && supportThreadsResolved !== null
      ? Number(Math.min(100, (supportThreadsResolved / supportThreads) * 100).toFixed(1))
      : null;

  const requiresWp = cleanText(raw.requires);
  const testedUpToWp = cleanText(raw.tested);
  const requiresPhp = cleanText(raw.requires_php);
  const addedDate = cleanText(raw.added);
  const lastUpdatedIso = parseWpDateToIso(raw.last_updated);

  const daysSinceLastUpdate = lastUpdatedIso
    ? Math.max(0, Math.floor((nowMs - Date.parse(lastUpdatedIso)) / MS_PER_DAY))
    : null;
  const isTestedOnCurrentWp = isTestedVersionCurrent(testedUpToWp, currentWpVersion);
  const maintenanceStatus = classifyMaintenanceStatus(daysSinceLastUpdate);

  const riskFlags: string[] = [];
  if (maintenanceStatus === 'ABANDONED_2Y_PLUS') {
    riskFlags.push('ABANDONED_2Y_PLUS');
  } else if (maintenanceStatus === 'STALE_1Y') {
    riskFlags.push('STALE_OVER_1Y');
  }
  if (!isTestedOnCurrentWp) {
    riskFlags.push('UNTESTED_CURRENT_WP');
  }
  if (supportResolutionRatePct !== null && supportThreads !== null && supportThreads >= 5 && supportResolutionRatePct < 35) {
    riskFlags.push('LOW_SUPPORT_RESOLUTION');
  } else if (supportResolutionRatePct !== null && supportResolutionRatePct < 35 && supportThreads !== null && supportThreads > 0) {
    riskFlags.push('LOW_SUPPORT_RESOLUTION');
  }
  if (ratingStars !== null && numRatings >= 5 && ratingStars < 3.5) {
    riskFlags.push('LOW_RATING');
  }

  const acquisitionSignal =
    activeInstalls >= 10_000 &&
    ((daysSinceLastUpdate !== null && daysSinceLastUpdate >= 365) ||
      (supportResolutionRatePct !== null && supportResolutionRatePct < 35));

  return {
    slug,
    name,
    version,
    author,
    authorProfile,
    homepage,
    pluginUrl,
    shortDescription,
    tags,
    activeInstalls,
    downloaded,
    ratingPct,
    ratingStars,
    numRatings,
    supportThreads,
    supportThreadsResolved,
    supportResolutionRatePct,
    requiresWp,
    testedUpToWp,
    requiresPhp,
    addedDate,
    lastUpdatedIso,
    daysSinceLastUpdate,
    isTestedOnCurrentWp,
    maintenanceStatus,
    riskFlags,
    acquisitionSignal
  };
}

export function buildRunSummary(params: {
  startedAt: string;
  completedAtMs: number;
  startedAtMs: number;
  mode: AuditMode;
  totalPluginsEvaluated: number;
  records: PluginIntelligenceRecord[];
  totalChargedEvents: number;
  stoppedByChargeLimit: boolean;
  missingOrFailedSlugs: string[];
}): RunSummary {
  const { records } = params;
  return {
    startedAt: params.startedAt,
    completedAt: new Date(params.completedAtMs).toISOString(),
    durationMs: params.completedAtMs - params.startedAtMs,
    mode: params.mode,
    totalPluginsEvaluated: params.totalPluginsEvaluated,
    totalPluginsAudited: records.length,
    totalChargedEvents: params.totalChargedEvents,
    stoppedByChargeLimit: params.stoppedByChargeLimit,
    missingOrFailedSlugs: params.missingOrFailedSlugs,
    abandonedCount: records.filter((r) => r.maintenanceStatus === 'ABANDONED_2Y_PLUS').length,
    staleCount: records.filter((r) => r.maintenanceStatus === 'STALE_1Y').length,
    untestedCurrentWpCount: records.filter((r) => !r.isTestedOnCurrentWp).length,
    acquisitionSignalCount: records.filter((r) => r.acquisitionSignal).length
  };
}
