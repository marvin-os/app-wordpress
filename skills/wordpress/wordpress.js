#!/usr/bin/env node
"use strict";

/**
 * wordpress.js — minimal WordPress REST API v2 CLI (https://<site>/wp-json/wp/v2).
 *
 * Zero npm dependencies; uses Node's global `fetch` (Node 18+). Inside the
 * MarvinOS sandbox `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY` route every request
 * through the mbx-proxy sidecar, which swaps the `Authorization: proxy-internal`
 * sentinel for `Basic base64(username:application-password)` built from the
 * vaulted wordpress-username + wordpress-app-password. This script never sees
 * or stores a credential — do not add credential handling here.
 *
 * The site address is NOT a secret: pass it as --site <host[/path]> or set
 * WORDPRESS_SITE_URL (it is the connection's siteUrl field, which
 * `marvin-caps connections` prints with the full base URL).
 *
 * API facts this script leans on (https://developer.wordpress.org/rest-api/):
 *   - lists page with page / per_page (max 100) and return X-WP-Total /
 *     X-WP-TotalPages headers;
 *   - `context=edit` exposes unpublished content and raw fields but needs the
 *     matching capability (Editor for posts, Administrator for settings);
 *   - errors are JSON {code, message, data:{status}} — rest_not_logged_in /
 *     rest_cannot_* / rest_forbidden are auth problems, rest_no_route is a
 *     wrong path (or Plain permalinks), rest_post_invalid_id is a bad id;
 *   - title / content / excerpt are {rendered, raw?, protected?} objects.
 *
 * Usage: node wordpress.js <command> [args] [--flags]   (see --help)
 */

const pkg = { name: "MarvinOS-WordPress", version: "0.1.0" };

const AUTH_SENTINEL = "proxy-internal";
const API_PATH = "/wp-json/wp/v2";
const DEFAULT_PER_PAGE = 20;
const MAX_PER_PAGE = 100;
const POST_STATUSES = ["publish", "future", "draft", "pending", "private", "trash", "any"];
const COMMENT_STATUSES = ["approve", "hold", "spam", "trash", "all"];

const HELP = `wordpress — WordPress REST API v2 CLI (auth injected by mbx-proxy)

Usage: node wordpress.js <command> [args] --site <host[/path]> [--flags]

Site
  me                                         The user behind the connected Application Password (roles, capabilities)
  settings                                   Site settings (title, url, timezone, …) — Administrator only

Posts / pages
  posts [--status publish|draft|pending|private|future|trash|any] [--search "..."] [--author <id>]
        [--category <id>] [--tag <id>] [--after ISO] [--before ISO] [--modified-after ISO]
        [--orderby date|modified|title|id] [--order asc|desc] [--page 1] [--per-page 20] [--all]
        [--format table|csv]                 List posts (newest first)
  post <id>                                  One post with its content
  pages [same filters as posts] [--parent <id>]
  page <id>
  create-post --title "..." [--content "..." | --content-file path] [--status draft] [--excerpt "..."]
        [--slug ...] [--categories 1,2] [--tags 3,4] [--date ISO] --allow-write
  update-post <id> [--title ...] [--content ... | --content-file path] [--status ...] [--excerpt ...]
        [--slug ...] [--categories 1,2] [--tags 3,4] --allow-write
  create-page --title "..." [--content ...] [--status draft] [--parent <id>] [--menu-order N] --allow-write
  update-page <id> [--title ...] [--content ...] [--status ...] [--parent <id>] [--menu-order N] --allow-write

Media
  media [--search "..."] [--media-type image|video|audio|application] [--mime-type image/png]
        [--parent <postId>] [--page 1] [--per-page 20] [--format table|csv]
  media-item <id>

Comments
  comments [--post <id>] [--status approve|hold|spam|trash|all] [--search "..."] [--page 1] [--per-page 20]
           [--format table|csv]
  approve-comment <id> --allow-write         Set a pending comment's status to approved

Taxonomies
  categories [--search "..."] [--parent <id>] [--page 1] [--per-page 100] [--format table|csv]
  tags [--search "..."] [--page 1] [--per-page 100] [--format table|csv]

Conventions
  --site       the connection's Site URL (host plus optional sub-directory, e.g. example.com/blog);
               or set WORDPRESS_SITE_URL. https:// and a trailing slash are tolerated; http:// is refused.
  --context    view (default for lists of published content) | edit (unpublished + raw fields; needs the capability).
               The CLI picks edit automatically when --status is not publish.
  --json       print the raw API response instead of the summarised shape
  --compact    print compact JSON (default is pretty-printed)
  --format     json (default) | table | csv — for list commands
  --all        follow X-WP-TotalPages and return every page (max 100 per page)
  --allow-write  required for every write; only pass it when the user explicitly asked for that change

Exit codes
  0 ok · 1 API error · 2 usage error · 3 network error · 4 auth (401/403/407: connect or fix the Application Password) ·
  5 refused write (re-run with --allow-write only when the user explicitly asked) · 6 rate limited (429)

Examples
  node wordpress.js me --site example.com
  node wordpress.js posts --site example.com --status draft --format table
  node wordpress.js posts --site example.com --modified-after 2026-12-01T00:00:00Z --all --format csv
  node wordpress.js post 42 --site example.com
  node wordpress.js create-post --site example.com --title "Hello" --content-file ./draft.html --status draft --allow-write
  node wordpress.js update-post 42 --site example.com --status publish --allow-write
  node wordpress.js comments --site example.com --status hold --format table
  node wordpress.js approve-comment 17 --site example.com --allow-write
`;

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(["allow-write", "json", "compact", "all", "help", "h"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-zA-Z][a-zA-Z0-9-]*)(?:=(.*))?$/.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const key = m[1];
    if (m[2] !== undefined) {
      flags[key] = m[2];
    } else if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length && !/^--[a-zA-Z]/.test(argv[i + 1])) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function fail(msg, code = 2) {
  process.stderr.write(`wordpress: ${msg}\n`);
  process.exit(code);
}

function note(msg) {
  process.stderr.write(`wordpress: ${msg}\n`);
}

function str(v) {
  return v === undefined || v === true ? undefined : String(v);
}

function int(v, label, fallback) {
  if (v === undefined || v === true) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n)) fail(`${label} must be an integer`);
  return n;
}

function requireId(v, label = "id") {
  const n = Number(v);
  if (v === undefined || !Number.isInteger(n) || n <= 0) fail(`missing or invalid <${label}> (a positive integer)`);
  return n;
}

// ---------------------------------------------------------------------------
// pure helpers (exported for tests)
// ---------------------------------------------------------------------------

const SITE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+(?:\/[A-Za-z0-9._~-]+)*$/;

/**
 * Normalise a connection siteUrl into "host[/path]": strips a leading
 * https:// and surrounding slashes, lower-cases the host. Throws on http://,
 * a port, userinfo, a query/fragment or anything that is not a hostname.
 */
function normaliseSite(input) {
  if (input === undefined || input === null || String(input).trim() === "") throw new Error("site is required (--site <host[/path]> or WORDPRESS_SITE_URL)");
  let s = String(input).trim();
  if (/^http:\/\//i.test(s)) throw new Error("http:// sites are not supported — Application Passwords require HTTPS");
  s = s.replace(/^https:\/\//i, "").replace(/^\/+|\/+$/g, "");
  const slash = s.indexOf("/");
  const host = (slash === -1 ? s : s.slice(0, slash)).toLowerCase().replace(/\.$/, "");
  const path = slash === -1 ? "" : s.slice(slash);
  const site = host + path;
  if (!SITE_RE.test(site)) throw new Error(`"${input}" is not a usable site address (expected host[/path], e.g. example.com or example.com/blog)`);
  return site;
}

/** "https://host[/path]/wp-json/wp/v2" for a (raw) siteUrl. */
function apiBase(site) {
  return `https://${normaliseSite(site)}${API_PATH}`;
}

/** "1,2, 3" → [1, 2, 3]; rejects non-integers. */
function parseIdList(value, label) {
  if (value === undefined || value === true || String(value).trim() === "") return undefined;
  const ids = String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const n = Number(s);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`${label} must be a comma-separated list of positive integer ids (got "${s}")`);
      return n;
    });
  return ids;
}

/** {rendered, raw} → raw (context=edit) or rendered; strings pass through. */
function text(field) {
  if (field === null || field === undefined) return field;
  if (typeof field === "object") return field.raw !== undefined ? field.raw : field.rendered;
  return field;
}

/** Strip HTML tags and collapse whitespace — for table/csv cells only. */
function plain(html, max = 120) {
  if (html === null || html === undefined) return "";
  const s = String(html)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#8217;|&#039;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Body for POST /posts, /posts/{id}, /pages, /pages/{id} from CLI flags.
 * Only fields that were given are sent (WordPress merges on update). Throws
 * on an unknown status or a bad id list; `content` may come from a file.
 */
function buildContentPayload(flags, { kind = "post", content } = {}) {
  const body = {};
  if (flags.title !== undefined) body.title = String(flags.title);
  if (content !== undefined) body.content = String(content);
  if (flags.excerpt !== undefined) body.excerpt = String(flags.excerpt);
  if (flags.slug !== undefined) body.slug = String(flags.slug);
  if (flags.status !== undefined) {
    const status = String(flags.status);
    if (!POST_STATUSES.includes(status) || status === "any") throw new Error(`--status must be one of ${POST_STATUSES.filter((s) => s !== "any").join(", ")}`);
    body.status = status;
  }
  if (flags.date !== undefined) {
    const d = String(flags.date);
    if (Number.isNaN(new Date(d).getTime())) throw new Error("--date must be an ISO 8601 date-time");
    body.date = d;
  }
  if (flags.author !== undefined) body.author = requireIdValue(flags.author, "--author");
  if (kind === "post") {
    const categories = parseIdList(flags.categories, "--categories");
    const tags = parseIdList(flags.tags, "--tags");
    if (categories) body.categories = categories;
    if (tags) body.tags = tags;
  } else {
    if (flags.parent !== undefined) body.parent = requireIdValue(flags.parent, "--parent");
    if (flags["menu-order"] !== undefined) {
      const n = Number(flags["menu-order"]);
      if (!Number.isInteger(n)) throw new Error("--menu-order must be an integer");
      body.menu_order = n;
    }
    if (flags.template !== undefined) body.template = String(flags.template);
  }
  if (Object.keys(body).length === 0) throw new Error("nothing to send — pass at least one of --title, --content, --content-file, --status, --excerpt, --slug …");
  return body;
}

function requireIdValue(v, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${label} must be a non-negative integer id`);
  return n;
}

/** Query for GET /posts and /pages from CLI flags; picks context=edit when needed. */
function buildListQuery(flags, { kind = "post" } = {}) {
  const q = {};
  const status = str(flags.status);
  if (status !== undefined) {
    if (!POST_STATUSES.includes(status)) throw new Error(`--status must be one of ${POST_STATUSES.join(", ")}`);
    q.status = status;
  }
  q.search = str(flags.search);
  q.author = str(flags.author);
  q.after = str(flags.after);
  q.before = str(flags.before);
  q.modified_after = str(flags["modified-after"]);
  q.modified_before = str(flags["modified-before"]);
  q.orderby = str(flags.orderby);
  q.order = str(flags.order);
  q.slug = str(flags.slug);
  if (kind === "post") {
    q.categories = str(flags.category);
    q.tags = str(flags.tag);
  } else {
    q.parent = str(flags.parent);
  }
  const context = str(flags.context);
  if (context !== undefined) {
    if (!["view", "edit", "embed"].includes(context)) throw new Error("--context must be view, edit or embed");
    q.context = context;
  } else if (status !== undefined && status !== "publish") {
    q.context = "edit";
  }
  for (const k of Object.keys(q)) if (q[k] === undefined) delete q[k];
  return q;
}

// ---------------------------------------------------------------------------
// summarisers
// ---------------------------------------------------------------------------

function summariseContent(p, { full = false } = {}) {
  const out = {
    id: p.id,
    type: p.type,
    status: p.status,
    title: text(p.title),
    slug: p.slug,
    link: p.link,
    author: p.author,
    date: p.date_gmt ? `${p.date_gmt}Z` : p.date,
    modified: p.modified_gmt ? `${p.modified_gmt}Z` : p.modified,
    categories: p.categories,
    tags: p.tags,
    parent: p.parent,
    menuOrder: p.menu_order,
    featuredMedia: p.featured_media,
    commentStatus: p.comment_status,
    excerpt: plain(text(p.excerpt), 300) || undefined,
  };
  if (full) {
    out.content = text(p.content);
    out.excerpt = text(p.excerpt);
    out.template = p.template;
    out.format = p.format;
    out.sticky = p.sticky;
    out.meta = p.meta;
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

function summariseMedia(m) {
  const d = m.media_details || {};
  return {
    id: m.id,
    title: text(m.title),
    mimeType: m.mime_type,
    mediaType: m.media_type,
    sourceUrl: m.source_url,
    altText: m.alt_text,
    caption: plain(text(m.caption), 200) || undefined,
    width: d.width,
    height: d.height,
    file: d.file,
    sizes: d.sizes ? Object.keys(d.sizes) : undefined,
    post: m.post,
    author: m.author,
    date: m.date_gmt ? `${m.date_gmt}Z` : m.date,
    modified: m.modified_gmt ? `${m.modified_gmt}Z` : m.modified,
  };
}

function summariseComment(c) {
  return {
    id: c.id,
    post: c.post,
    parent: c.parent,
    status: c.status,
    author: c.author,
    authorName: c.author_name,
    authorEmail: c.author_email,
    date: c.date_gmt ? `${c.date_gmt}Z` : c.date,
    content: plain(text(c.content), 400),
    link: c.link,
    type: c.type,
  };
}

function summariseTerm(t) {
  return { id: t.id, name: t.name, slug: t.slug, parent: t.parent, count: t.count, description: t.description || undefined, link: t.link };
}

function summariseUser(u) {
  return { id: u.id, name: u.name, slug: u.slug, username: u.username, email: u.email, roles: u.roles, link: u.link, registered: u.registered_date, capabilities: u.capabilities ? Object.keys(u.capabilities).filter((k) => u.capabilities[k]) : undefined };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function resolveSite(flags) {
  try {
    return normaliseSite(str(flags.site) || process.env.WORDPRESS_SITE_URL);
  } catch (e) {
    return fail(e.message);
  }
}

function baseHeaders() {
  return {
    Authorization: AUTH_SENTINEL,
    Accept: "application/json",
    "User-Agent": `${pkg.name}/${pkg.version}`,
  };
}

function withQuery(url, params) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    u.searchParams.set(k, String(v));
  }
  return u.toString();
}

async function call(site, method, path, { query, body } = {}) {
  const url = withQuery(`https://${site}${API_PATH}${path}`, query);
  const init = { method, headers: baseHeaders() };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    fail(`network error calling ${url}: ${e.message}`, 3);
  }
  const textBody = await res.text();
  let data;
  try {
    data = textBody ? JSON.parse(textBody) : {};
  } catch {
    data = { raw: textBody.slice(0, 2000) };
  }
  if (!res.ok) {
    const hint = res.headers.get("x-marvinos-proxy-hint");
    const code = data && data.code;
    const err = { status: res.status, url, ...(code ? { code } : {}), ...(hint ? { proxyHint: hint } : {}), body: data };
    process.stderr.write(JSON.stringify(err, null, 2) + "\n");
    if (res.status === 407) {
      note("407 — no WordPress connection for this site (or the proxy could not inject the credential). Ask the user to connect the site on the WordPress App page in MarvinOS (Users → Profile → Application Passwords). Never ask for the password in chat.");
      process.exit(4);
    }
    if (res.status === 401 || (res.status === 403 && /^rest_(forbidden|cannot_|not_logged_in|login_required)/.test(String(code || "")))) {
      if (code === "rest_not_logged_in" || code === "rest_login_required") {
        note("401 — the Authorization header did not reach WordPress: the site may be on http://, Application Passwords may be disabled, or the host strips the Authorization header (common on CGI/FastCGI hosts; needs an .htaccess rule). This is a site configuration problem, not a wrong password.");
      } else if (res.status === 403 && code !== "rest_forbidden") {
        note(`403 ${code} — the connected WordPress user lacks the capability for this call (role too low, e.g. Subscriber/Contributor). Ask for a higher-role user's Application Password or a narrower request.`);
      } else {
        note("401/403 — the Application Password was rejected or revoked. Ask the user to reconnect the site on the WordPress App page in MarvinOS.");
      }
      process.exit(4);
    }
    if (res.status === 429) {
      note("429 — the site (or its host/CDN) is throttling. Wait (5s, 15s, 60s backoff) before retrying; do not loop.");
      process.exit(6);
    }
    if (res.status === 404 && code === "rest_no_route") {
      note("404 rest_no_route — this path does not exist on the site: the site may use Plain permalinks (REST only reachable via ?rest_route=, unsupported), the REST API may be disabled, or --site points to the wrong path.");
    }
    process.exit(1);
  }
  const total = res.headers.get("x-wp-total");
  const totalPages = res.headers.get("x-wp-totalpages");
  return { data, total: total === null ? undefined : Number(total), totalPages: totalPages === null ? undefined : Number(totalPages) };
}

/** GET a list; with flags.all follow every page. */
async function list(site, path, flags, query, { defaultPerPage = DEFAULT_PER_PAGE } = {}) {
  const perPage = int(flags["per-page"], "--per-page", defaultPerPage);
  if (perPage < 1 || perPage > MAX_PER_PAGE) fail(`--per-page must be 1-${MAX_PER_PAGE}`);
  let page = int(flags.page, "--page", 1);
  if (page < 1) fail("--page must be >= 1");
  const items = [];
  let total;
  let totalPages;
  for (;;) {
    const res = await call(site, "GET", path, { query: { ...query, page, per_page: perPage } });
    if (!Array.isArray(res.data)) fail(`unexpected response for ${path} (not a list)`, 1);
    items.push(...res.data);
    total = res.total;
    totalPages = res.totalPages;
    if (!flags.all || !totalPages || page >= totalPages || res.data.length === 0) break;
    page++;
  }
  return { items, total, totalPages, page, perPage };
}

// ---------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------

function print(data, flags) {
  process.stdout.write(flags.compact ? JSON.stringify(data) + "\n" : JSON.stringify(data, null, 2) + "\n");
}

function cellText(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function printTable(headers, rows, footer) {
  if (!headers.length) return process.stdout.write("(no columns)\n");
  const widths = headers.map((h, i) => Math.max(String(h).length, ...rows.map((r) => cellText(r[i]).length)));
  const line = (cells) => cells.map((c, i) => cellText(c).padEnd(widths[i])).join("  ") + "\n";
  process.stdout.write(line(headers));
  process.stdout.write(widths.map((w) => "-".repeat(w)).join("  ") + "\n");
  for (const r of rows) process.stdout.write(line(r));
  if (footer) process.stdout.write(`\n${footer}\n`);
}

function csvEscape(v) {
  const s = cellText(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function printCsv(headers, rows) {
  process.stdout.write(headers.map(csvEscape).join(",") + "\n");
  for (const r of rows) process.stdout.write(r.map(csvEscape).join(",") + "\n");
}

function emitList(result, objects, flags, { columns } = {}) {
  const format = str(flags.format) || "json";
  const meta = { page: result.page, perPage: result.perPage, total: result.total, totalPages: result.totalPages };
  if (format === "json") return print({ ...meta, count: objects.length, items: objects }, flags);
  const headers = columns || Array.from(objects.reduce((set, o) => (Object.keys(o).forEach((k) => set.add(k)), set), new Set()));
  const rows = objects.map((o) => headers.map((h) => o[h]));
  const footer = `${rows.length} row(s)${result.total !== undefined ? ` of ${result.total} (page ${result.page}/${result.totalPages})` : ""}`;
  if (format === "table") return printTable(headers, rows, footer);
  if (format === "csv") return printCsv(headers, rows);
  fail("--format must be json, table or csv");
}

function requireWrite(flags, what) {
  if (!flags["allow-write"]) fail(`refusing to ${what} without --allow-write (pass it only when the user explicitly asked for this change)`, 5);
}

function readContent(flags) {
  if (flags["content-file"] !== undefined) {
    const fs = require("fs");
    try {
      return fs.readFileSync(String(flags["content-file"]), "utf8");
    } catch (e) {
      fail(`cannot read --content-file: ${e.message}`);
    }
  }
  return flags.content !== undefined ? String(flags.content) : undefined;
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

async function cmdMe(_pos, flags) {
  const site = resolveSite(flags);
  const { data } = await call(site, "GET", "/users/me", { query: { context: "edit" } });
  if (flags.json) return print(data, flags);
  print({ site, ...summariseUser(data) }, flags);
}

async function cmdSettings(_pos, flags) {
  const site = resolveSite(flags);
  const { data } = await call(site, "GET", "/settings");
  print(data, flags);
}

function contentList(kind) {
  return async (_pos, flags) => {
    const site = resolveSite(flags);
    let query;
    try {
      query = buildListQuery(flags, { kind });
    } catch (e) {
      return fail(e.message);
    }
    const result = await list(site, kind === "post" ? "/posts" : "/pages", flags, query);
    if (flags.json) return print(result.items, flags);
    emitList(result, result.items.map((p) => summariseContent(p)), flags, { columns: ["id", "status", "title", "slug", "date", "modified", "author", kind === "post" ? "categories" : "parent", "link"] });
  };
}

function contentGet(kind) {
  return async (pos, flags) => {
    const site = resolveSite(flags);
    const id = requireId(pos[1]);
    const context = str(flags.context) || "edit";
    const { data } = await call(site, "GET", `/${kind === "post" ? "posts" : "pages"}/${id}`, { query: { context } });
    if (flags.json) return print(data, flags);
    print(summariseContent(data, { full: true }), flags);
  };
}

function contentCreate(kind) {
  return async (_pos, flags) => {
    const site = resolveSite(flags);
    requireWrite(flags, `create a ${kind}`);
    let body;
    try {
      body = buildContentPayload(flags, { kind, content: readContent(flags) });
    } catch (e) {
      return fail(e.message);
    }
    if (!body.title && !body.content) fail("--title (or --content) is required to create");
    if (!body.status) body.status = "draft";
    const { data } = await call(site, "POST", kind === "post" ? "/posts" : "/pages", { body });
    if (flags.json) return print(data, flags);
    print({ sent: body, result: summariseContent(data) }, flags);
  };
}

function contentUpdate(kind) {
  return async (pos, flags) => {
    const site = resolveSite(flags);
    const id = requireId(pos[1]);
    requireWrite(flags, `update ${kind} ${id}`);
    let body;
    try {
      body = buildContentPayload(flags, { kind, content: readContent(flags) });
    } catch (e) {
      return fail(e.message);
    }
    const { data } = await call(site, "POST", `/${kind === "post" ? "posts" : "pages"}/${id}`, { body });
    if (flags.json) return print(data, flags);
    print({ sent: body, result: summariseContent(data) }, flags);
  };
}

async function cmdMedia(_pos, flags) {
  const site = resolveSite(flags);
  const query = { search: str(flags.search), media_type: str(flags["media-type"]), mime_type: str(flags["mime-type"]), parent: str(flags.parent), after: str(flags.after), before: str(flags.before), modified_after: str(flags["modified-after"]), orderby: str(flags.orderby), order: str(flags.order) };
  const result = await list(site, "/media", flags, query);
  if (flags.json) return print(result.items, flags);
  emitList(result, result.items.map(summariseMedia), flags, { columns: ["id", "title", "mimeType", "width", "height", "sourceUrl", "post", "date"] });
}

async function cmdMediaItem(pos, flags) {
  const site = resolveSite(flags);
  const id = requireId(pos[1]);
  const { data } = await call(site, "GET", `/media/${id}`);
  if (flags.json) return print(data, flags);
  print(summariseMedia(data), flags);
}

async function cmdComments(_pos, flags) {
  const site = resolveSite(flags);
  const status = str(flags.status);
  if (status !== undefined && !COMMENT_STATUSES.includes(status)) fail(`--status must be one of ${COMMENT_STATUSES.join(", ")}`);
  const query = { post: str(flags.post), status, search: str(flags.search), author_email: str(flags["author-email"]), after: str(flags.after), before: str(flags.before), orderby: str(flags.orderby), order: str(flags.order) };
  if (status !== undefined && status !== "approve") query.context = "edit";
  const result = await list(site, "/comments", flags, query);
  if (flags.json) return print(result.items, flags);
  emitList(result, result.items.map(summariseComment), flags, { columns: ["id", "post", "status", "authorName", "authorEmail", "date", "content"] });
}

async function cmdApproveComment(pos, flags) {
  const site = resolveSite(flags);
  const id = requireId(pos[1]);
  requireWrite(flags, `approve comment ${id}`);
  const body = { status: "approved" };
  const { data } = await call(site, "POST", `/comments/${id}`, { body });
  if (flags.json) return print(data, flags);
  print({ sent: body, result: summariseComment(data) }, flags);
}

function termList(path) {
  return async (_pos, flags) => {
    const site = resolveSite(flags);
    const query = { search: str(flags.search), parent: str(flags.parent), post: str(flags.post), slug: str(flags.slug), hide_empty: str(flags["hide-empty"]), orderby: str(flags.orderby), order: str(flags.order) };
    const result = await list(site, path, flags, query, { defaultPerPage: MAX_PER_PAGE });
    if (flags.json) return print(result.items, flags);
    emitList(result, result.items.map(summariseTerm), flags, { columns: ["id", "name", "slug", "parent", "count", "link"] });
  };
}

const COMMANDS = {
  me: cmdMe,
  settings: cmdSettings,
  posts: contentList("post"),
  post: contentGet("post"),
  "create-post": contentCreate("post"),
  "update-post": contentUpdate("post"),
  pages: contentList("page"),
  page: contentGet("page"),
  "create-page": contentCreate("page"),
  "update-page": contentUpdate("page"),
  media: cmdMedia,
  "media-item": cmdMediaItem,
  comments: cmdComments,
  "approve-comment": cmdApproveComment,
  categories: termList("/categories"),
  tags: termList("/tags"),
};

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];
  if (!cmd || flags.help || flags.h || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }
  const fn = COMMANDS[cmd];
  if (!fn) fail(`unknown command "${cmd}" (see --help)`);
  await fn(positional, flags);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    fail(e && e.stack ? e.stack : String(e), 1);
  });
}

module.exports = {
  parseArgs,
  normaliseSite,
  apiBase,
  parseIdList,
  text,
  plain,
  buildContentPayload,
  buildListQuery,
  summariseContent,
  summariseMedia,
  summariseComment,
  summariseTerm,
  summariseUser,
  withQuery,
  POST_STATUSES,
  COMMENT_STATUSES,
  API_PATH,
  AUTH_SENTINEL,
};
