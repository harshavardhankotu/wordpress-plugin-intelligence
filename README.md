# WordPress Plugin Intelligence & Acquisition Auditor

Audit WordPress.org plugins in **seconds** via the official **WordPress.org Plugins API v1.2**—zero headless browsers, zero proxies, zero LLMs (`256 MB` default RAM).

Surface **maintenance risk**, **WordPress/PHP compatibility gaps**, **support resolution rates**, and **high-install acquisition/rebuild targets** across any plugin stack or niche search.

---

## Real Use Cases

- **WordPress Maintenance Agencies:** Audit an entire client plugin stack (`mode: "slugs"`) before core updates to flag `ABANDONED_2Y_PLUS`, `STALE_OVER_1Y`, and `UNTESTED_CURRENT_WP` plugins with zero manual clicks.
- **Micro-SaaS & Plugin Acquirers:** Scan popular keywords or tags (`mode: "discovery"`, `minActiveInstalls: 10000`, `onlyStaleOrAbandoned: true`) to uncover high-adoption plugins (`acquisitionSignal: true`) with stale updates or `< 35%` support resolution.
- **Product & Developer Ecosystem Teams:** Benchmark competitor active installs, downloads, star ratings, WP/PHP floor requirements, and responsiveness from one clean CSV/JSON dataset.

---

## Sample Output Table

*Real live output captured from WordPress.org Plugins API v1.2 (`mode: "slugs"`, `currentWpVersion: "6.8"`, `1.22s` total):*

| Slug | Active Installs | Stars | Tested WP | WP Current OK | Support Resolution % | Days Stale | Maintenance Status | Acquisition Signal |
| :--- | ---: | ---: | :---: | :---: | ---: | ---: | :---: | :---: |
| `woocommerce` | `7,000,000` | `4.5` | `7.2` | Yes | `71.5%` (`93/130`) | `4` | `ACTIVE` | `false` |
| `akismet` | `5,000,000` | `4.7` | `7.2` | Yes | `100%` (`1/1`) | `13` | `ACTIVE` | `false` |
| `contact-form-7` | `10,000,000` | `4.0` | `7.2` | Yes | `43.9%` (`25/57`) | `29` | `ACTIVE` | `false` |

*(Captured live via `npm start`; live values update automatically on every run.)*

---

## Input Examples

### 1. Exact Agency Stack Audit (`slugs` mode)

```json
{
  "mode": "slugs",
  "slugs": ["woocommerce", "akismet", "contact-form-7"],
  "maxPlugins": 5,
  "currentWpVersion": "6.8"
}
```

### 2. Plugin Acquisition & Stale Niche Discovery (`discovery` mode)

```json
{
  "mode": "discovery",
  "search": "invoice",
  "minActiveInstalls": 10000,
  "onlyStaleOrAbandoned": true,
  "maxPlugins": 50,
  "currentWpVersion": "6.8"
}
```

### Input Fields

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `mode` | string | `"discovery"` | `"discovery"` (`query_plugins`) or `"slugs"` (`plugin_information`). |
| `slugs` | array | — | Exact WordPress.org plugin slugs (used in `"slugs"` mode). |
| `search` | string | — | Keyword search (`request[search]`). Note: WP.org API ignores `tag` when `search` is set. |
| `tag` | string | — | WordPress.org plugin tag (`request[tag]`). |
| `author` | string | — | WordPress.org author username (`request[author]`). |
| `browse` | string | `"popular"` | `"popular"`, `"new"`, `"updated"`, `"top-rated"`, or `"featured"` (used when `search`/`tag`/`author` are empty). |
| `minActiveInstalls` | integer | `0` | Filters output to plugins with `>= minActiveInstalls`. |
| `onlyStaleOrAbandoned` | boolean | `false` | Filters output to plugins not updated in `>= 365` days. |
| `maxPlugins` | integer | `50` | Maximum dataset rows emitted (`1–2000`). |
| `currentWpVersion` | string | `"6.8"` | Major.minor WordPress version used to compute `isTestedOnCurrentWp`. |

---

## Output Dataset Views & `SUMMARY`

Every plugin produces one flat, Draft-07 schema-validated record across 3 Apify Console views (**Overview**, **Maintenance & Risk**, **Acquisition Signals**):

- **Identity:** `slug`, `name`, `version`, `author`, `authorProfile`, `homepage`, `pluginUrl`, `shortDescription`, `tags`.
- **Adoption & Quality:** `activeInstalls`, `downloaded`, `ratingPct`, `ratingStars` (0–5), `numRatings`, `supportThreads`, `supportThreadsResolved`, `supportResolutionRatePct` (nullable).
- **Compatibility & Freshness:** `requiresWp`, `testedUpToWp`, `requiresPhp`, `addedDate`, `lastUpdatedIso`, `daysSinceLastUpdate`, `isTestedOnCurrentWp`.
- **Actionable Signals:**
  - `maintenanceStatus`: `"ACTIVE"` (`< 180d`), `"AGING"` (`180–364d`), `"STALE_1Y"` (`365–729d`), `"ABANDONED_2Y_PLUS"` (`>= 730d`), or `"UNKNOWN"`.
  - `riskFlags`: `ABANDONED_2Y_PLUS`, `STALE_OVER_1Y`, `UNTESTED_CURRENT_WP`, `LOW_SUPPORT_RESOLUTION`, `LOW_RATING`.
  - `acquisitionSignal`: `true` when `activeInstalls >= 10000 && (daysSinceLastUpdate >= 365 || supportResolutionRatePct < 35)`.

A run-level **`SUMMARY`** JSON object is saved to the default Key-Value Store containing `totalPluginsAudited`, `totalChargedEvents`, `stoppedByChargeLimit`, `abandonedCount`, `staleCount`, `untestedCurrentWpCount`, `acquisitionSignalCount`, and `durationMs`.

---

## Pricing (Pay-Per-Event)

- Charges custom event **`plugin-audited`** (`count: 1`) per saved plugin with a deterministic SHA-256 `idempotencyKey` (`plugin-audited:<sha256>`). Never manually charges `apify-actor-start`.
- **Operator Setup Note:** In **Apify Console → Actor → Monetization**, price `apify-default-dataset-item` at **`$0` or remove it** so customers are never double-charged for a single audited plugin.
- **Safe Ordering:** A single-flight commit mutex always calls `Actor.pushData(record)` **before** `Actor.charge()`, preserves 100% of rows in non-PPE/free mode (`chargedCount === 0 && eventChargeLimitReached === false`), and aborts remaining workers immediately when `eventChargeLimitReached === true`.

---

## Limitations

- Uses only public metadata from `https://api.wordpress.org/plugins/info/1.2/`. Commercial/private plugins outside WordPress.org are not indexed.
- Read-only diagnostic intelligence only—does not run vulnerability scanners, install plugins, or edit WordPress sites.
