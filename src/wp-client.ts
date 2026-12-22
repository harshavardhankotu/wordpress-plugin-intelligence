import {
  DEFAULT_USER_AGENT,
  MAX_REQUEST_TIMEOUT_MS,
  WP_ORG_API_BASE_URL,
  WP_QUERY_PAGE_SIZE,
  type NormalizedActorInput,
  type WpOrgQueryResponse,
  type WpOrgRawPlugin
} from './types.js';

const REQUESTED_FIELDS = [
  'active_installs',
  'tested',
  'requires',
  'requires_php',
  'last_updated',
  'added',
  'rating',
  'num_ratings',
  'support_threads',
  'support_threads_resolved',
  'downloaded',
  'homepage',
  'donate_link',
  'tags',
  'short_description'
] as const;

const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildPluginInformationUrl(slug: string): string {
  const params = new URLSearchParams();
  params.set('action', 'plugin_information');
  params.set('request[slug]', slug.trim().toLowerCase());
  for (const field of REQUESTED_FIELDS) {
    params.set(`request[fields][${field}]`, '1');
  }
  return `${WP_ORG_API_BASE_URL}?${params.toString()}`;
}

export function buildQueryPluginsUrl(
  input: Pick<NormalizedActorInput, 'search' | 'tag' | 'author' | 'browse'>,
  page: number,
  perPage: number = WP_QUERY_PAGE_SIZE
): string {
  const params = new URLSearchParams();
  params.set('action', 'query_plugins');
  params.set('request[per_page]', String(Math.min(100, Math.max(1, perPage))));
  params.set('request[page]', String(Math.max(1, page)));

  const hasSearch = Boolean(input.search);
  const hasTag = Boolean(input.tag);
  const hasAuthor = Boolean(input.author);

  if (hasSearch && input.search) {
    params.set('request[search]', input.search);
    // Per WordPress.org API v1.2 rules, 'tag' is ignored when 'search' is set.
  } else if (hasTag && input.tag) {
    params.set('request[tag]', input.tag);
  }

  if (hasAuthor && input.author) {
    params.set('request[author]', input.author);
  }

  if (!hasSearch && !hasTag && !hasAuthor) {
    params.set('request[browse]', input.browse);
  }

  for (const field of REQUESTED_FIELDS) {
    params.set(`request[fields][${field}]`, '1');
  }
  return `${WP_ORG_API_BASE_URL}?${params.toString()}`;
}

export interface WpOrgClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  userAgent?: string;
}

export class WpOrgApiClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly userAgent: string;

  constructor(options: WpOrgClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = Math.min(
      MAX_REQUEST_TIMEOUT_MS,
      Math.max(500, options.timeoutMs ?? MAX_REQUEST_TIMEOUT_MS)
    );
    this.maxRetries = Math.min(3, Math.max(0, options.maxRetries ?? 2));
    this.userAgent = options.userAgent?.trim() || DEFAULT_USER_AGENT;
  }

  private async fetchJson<T>(url: string, externalSignal?: AbortSignal): Promise<T | null> {
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (externalSignal?.aborted) {
        throw externalSignal.reason instanceof Error
          ? externalSignal.reason
          : new Error('REQUEST_ABORTED');
      }

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`WP_API_TIMEOUT:${this.timeoutMs}ms`));
      }, this.timeoutMs);

      const onExternalAbort = () => {
        controller.abort(externalSignal?.reason ?? new Error('REQUEST_ABORTED'));
      };
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': this.userAgent
          },
          signal: controller.signal
        });

        if (res.status === 404) {
          await res.body?.cancel().catch(() => {});
          return null;
        }

        if (TRANSIENT_HTTP_STATUSES.has(res.status) && attempt < this.maxRetries) {
          const retryAfter = Number(res.headers.get('retry-after') ?? '');
          await res.body?.cancel().catch(() => {});
          const backoffMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(3000, Math.max(200, retryAfter * 1000))
            : Math.min(2000, 300 * 2 ** attempt);
          await sleep(backoffMs);
          continue;
        }

        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`WP_API_HTTP_${res.status}: ${url}`);
        }

        // Full-body read happens while controller/timer remain active.
        const text = await res.text();
        if (!text.trim()) return null;
        const parsed = JSON.parse(text) as T;
        return parsed;
      } catch (err) {
        lastError = err;
        if (externalSignal?.aborted) {
          throw err;
        }
        if (attempt < this.maxRetries) {
          await sleep(Math.min(1800, 250 * 2 ** attempt));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onExternalAbort);
      }
    }

    throw lastError instanceof Error ? lastError : new Error('WP_API_REQUEST_FAILED');
  }

  public async fetchPluginBySlug(
    slug: string,
    signal?: AbortSignal
  ): Promise<WpOrgRawPlugin | null> {
    const cleanSlug = slug.trim().toLowerCase();
    if (!cleanSlug) return null;
    const url = buildPluginInformationUrl(cleanSlug);
    const data = await this.fetchJson<WpOrgRawPlugin & { error?: string }>(url, signal);
    if (!data || typeof data !== 'object' || data.error || !data.slug) {
      return null;
    }
    return data;
  }

  public async queryPluginsPage(
    input: Pick<NormalizedActorInput, 'search' | 'tag' | 'author' | 'browse'>,
    page: number,
    perPage: number = WP_QUERY_PAGE_SIZE,
    signal?: AbortSignal
  ): Promise<WpOrgQueryResponse> {
    const url = buildQueryPluginsUrl(input, page, perPage);
    const data = await this.fetchJson<WpOrgQueryResponse>(url, signal);
    if (!data || typeof data !== 'object') {
      return { info: { page, pages: 0, results: 0 }, plugins: [] };
    }
    return {
      info: data.info,
      plugins: Array.isArray(data.plugins) ? data.plugins : []
    };
  }
}
