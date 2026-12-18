# WordPress App for MarvinOS

Connect a self-hosted WordPress site to MarvinOS: the `wordpress` skill — a
dependency-free Node CLI (`skills/wordpress/wordpress.js`) over the
[WordPress REST API v2](https://developer.wordpress.org/rest-api/) — plus a
**declared data source** that syncs the site's content into the warehouse
with no code in the core repo.

## What it covers

- **Skill (live API, agent-driven):** posts and pages (list / search / filter
  by status, author, taxonomy, date or modification time; read one with
  content), media library, comments (incl. the moderation queue), categories,
  tags, the connected user (`me`) and site `settings`. Output `json | table |
  csv`, `--all` to walk every page.
- **Writes (gated behind `--allow-write`):** create / update posts and pages
  (drafts by default; `--status publish` is an explicit step), approve a
  pending comment. No deletes, no uploads, no settings changes.
- **Warehouse sync (declared source, scheduled snapshots):** see
  [What syncs to the warehouse](#what-syncs-to-the-warehouse).

Auth is a WordPress **Application Password** (WordPress ≥ 5.6, HTTPS site)
for one WordPress user, saved as three connection fields — `siteUrl`,
`username`, `appPassword` — per user by default or shared org-wide. On the
wire `mbx-proxy` injects `Authorization: Basic base64(username:appPassword)`;
the CLI sends `Authorization: proxy-internal` and never handles a credential.

## Layout

The root of this repository is laid out exactly like an in-tree
`apps/<slug>/` directory in [`marvin-os/marvin`](https://github.com/marvin-os/marvin)
(see `apps/README.md` there for the contract):

```
app-manifest.json                          # app metadata, two API_KEY auth methods, dataSources[engine: declared]
skills/wordpress/
├── SKILL.md                               # agent instructions (YAML frontmatter)
├── marvinos-manifest.json                 # setup.secrets + routes[] (basic-pair) + requiredConnections
└── wordpress.js                           # the CLI
connections/wordpress/
└── marvinos-connection.json               # connection recipe (api_key method: siteUrl / username / appPassword, test probe, guidance)
sources/wordpress/
└── marvinos-source.json                   # the declared data source (resources, paging, incremental windows)
```

Everything else (`scripts/`, `tests/`, `.github/`, `package.json`, this
README, `LICENSE`) is repo tooling and is not part of the app bundle.
`scripts/vendor/source-declaration-schema.js` is a verbatim copy of Apollo's
declaration validator (pinned to a core commit in its header) so the bundle
can be validated offline exactly as release ingestion validates it.

## Depends on

**marvin-os/marvin PR #6726 (declared data sources) must be merged and
deployed** before this app works end to end. It provides:

- release-time validation + storage of `sources/<source>/marvinos-source.json`
  and the generic `DeclaredAdapter` in data-ingestion that executes it (the
  warehouse sync);
- storing and serving an **external** bundle's connection recipe and
  `dataSources` from its release (without it the Connect form and the
  data-source catalog for a GitHub-registered app do not work).

Until then the repository validates and the skill files are correct, but
nothing syncs and the recipe is not served. The app manifest also uses
`skills[].id` (the deterministic membership uuid5, as the in-tree WooCommerce
app does) so the id is stable across environments.

## What syncs to the warehouse

The sync is **declared**, not coded: `sources/wordpress/marvinos-source.json`
tells the generic connector what to read. Base URL
`https://{fields.siteUrl}/wp-json/wp/v2`, HTTP Basic auth from the
connection's `username` / `appPassword`, `page` / `per_page=100` paging ended
by the `X-WP-TotalPages` header, `context=edit` on every request (so drafts,
private items, raw fields and user emails are included — the connected user
must have the capabilities; an **Administrator** is required for the full
set), at most 2 requests in flight and 5 per second per site.

Declared sources get **scheduled snapshots only** (no webhooks / change
feeds). Each resource is published in one of two modes:

| Resource     | Endpoint       | Query          | Mode                                                     |
|--------------|----------------|----------------|----------------------------------------------------------|
| `posts`      | `/posts`       | `status=any`   | **merge** — incremental on `modified_after` / `modified_gmt` (ISO 8601), 60 min lookback, full reconcile every 7 days |
| `pages`      | `/pages`       | `status=any`   | **merge** — same window                                   |
| `media`      | `/media`       | `status=any`   | **merge** — same window                                   |
| `comments`   | `/comments`    | `status=all`   | **snapshot** — the endpoint has no modified filter        |
| `categories` | `/categories`  |                | **snapshot**                                              |
| `tags`       | `/tags`        |                | **snapshot**                                              |
| `users`      | `/users`       |                | **snapshot** — with `context=edit` includes every user and their email |
| `menus`      | `/menus`       |                | **snapshot** — WordPress ≥ 5.9                            |
| `menu_items` | `/menu-items`  |                | **snapshot** — WordPress ≥ 5.9                            |

Every resource is keyed by `id`. *Merge* resources read only rows modified
since the last run (minus the lookback) and upsert them; every `reconcileDays`
the run is a full snapshot so rows deleted at the source drop out. *Snapshot*
resources replace this connection's rows on every run.

### Deliberately excluded (and why)

- **`/taxonomies`, `/types`, `/statuses`, `/block-types`** — these endpoints
  return a JSON **object keyed by slug**, not an array of records. The
  declared vocabulary can only point `recordsAt` at an array, and the worker
  refuses a non-array page (`declared_invalid_response`), so they cannot be
  expressed without code. They are small, static lookups; fetch them live via
  the skill if needed.
- **`/users/me`, `/settings`** — single objects, not collections (used by the
  recipe's test probe and the skill instead).
- **Custom post types, custom taxonomies, plugin namespaces (WooCommerce,
  Yoast, ACF…)** — the declaration names fixed core routes. WooCommerce has
  its own app (`apps/woocommerce/` in core, also a declared source).
- **Revisions, autosaves, search, plugins, themes, templates, widgets,
  sidebars, application passwords** — either nested under a parent in ways
  that would need unbounded fan-out, admin-only configuration rather than
  content, or not useful as warehouse tables.
- **Comments incrementally** — `/comments` has no `modified_after`; a
  snapshot keeps moderation-status changes visible.

## Auth: Application Passwords

- Created in WordPress admin → **Users → Profile → Application Passwords** →
  name `MarvinOS` → *Add New Application Password*. Shown once as six groups of
  four characters; pasting it **with or without spaces** is fine (WordPress
  strips them before comparing). It is **not the wp-admin login password** —
  the most common connect mistake is pasting the normal login password, which
  WordPress rejects. It can be revoked from the same screen.
- Requires **WordPress 5.6+** and the site served over **HTTPS** (core refuses
  Application Passwords over plain http; the recipe's `siteUrl` regex and the
  CLI reject `http://`).
- The connected user's **role** bounds everything: drafts/private items need
  Editor, `settings` / `users` / `menus` need Administrator.
- **WordPress.com**: only sites on a plan that exposes the core REST API with
  Application Passwords (Business/Commerce with plugins enabled, on the
  site's own domain). Simple WordPress.com sites use a different API and are
  out of scope.
- **Plain permalinks** (`?rest_route=/wp/v2/...`) are **not supported in v1**
  — the declared-source design templates only `https://<site>/wp-json/...`.
  Switch the site to any pretty permalink structure.
- **`401 rest_not_logged_in` from the Test / `me`** means the Basic
  credential never reached WordPress' authentication. By far the most common
  cause is that **Application Passwords are disabled on the site by a
  security plugin** — Wordfence Login Security ships with *"Disable WordPress
  application passwords"* **on by default**; Solid Security (iThemes) and
  "Disable REST API" plugins can do the same. Diagnose without credentials:
  open `https://<site>/wp-json/` and look at the top-level `authentication`
  key — it must list `application-passwords`; an empty `[]` / `{}` means
  they are disabled and WordPress silently drops the `Authorization` header.
  Fixes: Wordfence → Login Security → Settings → untick *Disable WordPress
  application passwords* → Save; Solid Security → Settings → WordPress
  Tweaks → REST API / Application Passwords; other REST-blocking plugins →
  allow the `wp/v2` namespace for authenticated users. The recipe carries this
  as the `application-passwords-enabled` prerequisite and as an early step
  so the user checks before pasting a password.
- Less often, the host strips the `Authorization` header on CGI/FastCGI PHP
  (same `401 rest_not_logged_in`). The usual fix is the `.htaccess` rule
  `RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]`.
- The recipe's test probe is `GET https://{siteUrl}/wp-json/wp/v2/users/me`
  expecting 200 (`connectedAs: $.name`).

### Design decisions worth knowing

- **`username` is a non-sensitive connection field** that is still a member
  of the proxy's `Basic {{basic-pair:username:appPassword}}` template. This
  works because the connection wizard writes *every* field — sensitive or
  not — as a `connection:<id>:<field>` Secret row (that is also how
  WooCommerce's non-sensitive `storeUrl` host placeholder resolves). If a
  future core change stops vaulting non-sensitive fields, flip `username` to
  `sensitive: true` in the recipe and requirement (the WooCommerce
  `consumerKey` shape); nothing else changes. The source declaration
  references it as `fields.username`, which the validator accepts either way.
- **`siteUrl` may carry a sub-directory** (`example.com/blog`). The declared
  sync handles it (the worker keeps the path when building the base URL).
  The **skill's proxy route**, however, is provisioned by core's
  `proxy-route-host.js`, which reduces a host placeholder to its hostname —
  so for a sub-directory install the `Authorization` header is injected only
  for calls to `https://example.com/wp-json/wp/v2/...`, not
  `https://example.com/blog/wp-json/...`. Root installs are unaffected; a
  sub-directory site syncs to the warehouse but the live skill needs a core
  follow-up (keep the site path in `hostPlaceholderValue` / route path).
- **Regexes.** `siteUrl`: optional `https://`, a hostname, optional path
  segments, optional trailing slash — `http://`, ports, query strings are
  refused. `appPassword`: permissive — 8+ characters, any shape, surrounding whitespace tolerated (WordPress core emits 24 alphanumerics in groups of four, but hosts and WordPress.com vary; the connection Test probe is the real check).
  `username`: anything without a colon (the Basic-auth separator) or
  leading/trailing whitespace; an email address works too.

## GitHub-registered app

Like [`app-tempstick`](https://github.com/marvin-os/app-tempstick) and
[`app-bigquery`](https://github.com/marvin-os/app-bigquery), this repository
lives **outside** the core monorepo and is registered with MarvinOS from
GitHub. It contains no registry envelope — just the normal in-tree layout.

### Branches

| Branch        | MarvinOS environment |
|---------------|----------------------|
| `development` | development          |
| `staging`     | staging              |
| `production`  | production           |

The three branches are kept **identical** (same commit) until the registry
supports per-environment refs. Promote by fast-forwarding:
`git checkout staging && git merge --ff-only development`.

## Local development loop

Symlink this checkout into a core `marvin` checkout so the existing linters,
aggregate builders and seeders see it as a normal app:

```bash
cd /path/to/marvin
ln -s ../../app-wordpress apps/wordpress   # adjust the relative path to where this repo lives
node scripts/connections/check-recipes.js   # recipe coverage
node scripts/build-apps-aggregate.js        # or whatever the current aggregate step is
```

Standalone checks (no core checkout needed):

```bash
npm run validate     # node scripts/validate.js — manifests, recipe, skill manifest, cross-file consistency,
                     #   and sources/wordpress/marvinos-source.json through the real (vendored) Apollo validator
npm test             # node --test — declaration rules, recipe regexes, basic-pair wiring, CLI helpers, write gating
node skills/wordpress/wordpress.js --help
node skills/wordpress/wordpress.js me --site example.com   # needs the sandbox proxy for auth
```

To refresh the vendored validator after a core change: copy
`services/apollo-graphql/prisma/seeds/system-data/source-declaration-schema.js`
over `scripts/vendor/source-declaration-schema.js` (keep the header) and bump
the commit noted there.

## License

MIT — see [LICENSE](LICENSE).
