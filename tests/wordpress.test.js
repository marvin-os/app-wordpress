"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const wp = require(path.join(ROOT, "skills", "wordpress", "wordpress.js"));
const { validateSourceDeclaration, declarationHash, diffDeclarations } = require(path.join(ROOT, "scripts", "vendor", "source-declaration-schema.js"));

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
const app = readJson("app-manifest.json");
const recipe = readJson("connections/wordpress/marvinos-connection.json");
const declaration = readJson("sources/wordpress/marvinos-source.json");
const skill = readJson("skills/wordpress/marvinos-manifest.json");
const ctx = { appSlug: app.slug, recipe, builtinSources: ["shopify", "stripe", "ehub", "easypost", "quickbooks"] };

// ---------------------------------------------------------------------------
// source declaration — run through the real Apollo validator (PR #6726)
// ---------------------------------------------------------------------------

test("declaration: valid against the vendored source-declaration-schema with the bundle's own recipe", () => {
  assert.deepEqual(validateSourceDeclaration(declaration, ctx), []);
});

test("declaration: identity rule — app slug == source == connectionProviderKey == dataSources entry", () => {
  assert.equal(declaration.source, "wordpress");
  assert.equal(declaration.connectionProviderKey, "wordpress");
  assert.equal(app.slug, "wordpress");
  assert.deepEqual(app.dataSources, [{ source: "wordpress", connectionProviderKey: "wordpress", engine: "declared" }]);
  assert.match(declaration.source, /^[a-z][a-z0-9]{0,62}$/);
});

test("declaration: resource list and publication modes are exactly as documented", () => {
  const modes = Object.fromEntries(declaration.resources.map((r) => [r.name, r.incremental ? "merge" : "snapshot"]));
  assert.deepEqual(modes, {
    posts: "merge",
    pages: "merge",
    media: "merge",
    comments: "snapshot",
    categories: "snapshot",
    tags: "snapshot",
    users: "snapshot",
    menus: "snapshot",
    menu_items: "snapshot",
  });
  for (const r of declaration.resources) {
    assert.equal(r.primaryKey, "id", `${r.name} keyed by id`);
    assert.match(r.path, /^\/[a-z-]+$/, `${r.name}: array-shaped top-level endpoint only (no /taxonomies, /types, /statuses objects)`);
  }
  for (const name of ["posts", "pages", "media"]) {
    const r = declaration.resources.find((x) => x.name === name);
    assert.deepEqual(r.incremental, { param: "modified_after", field: "modified_gmt", format: "iso8601", lookbackMinutes: 60, reconcileDays: 7 });
    assert.equal(r.query.status, "any");
  }
  assert.equal(declaration.resources.find((x) => x.name === "comments").query.status, "all");
  assert.equal(declaration.defaults.query.context, "edit");
  assert.deepEqual(declaration.defaults.pagination, { style: "page", pageParam: "page", sizeParam: "per_page", size: 100, end: { header: "X-WP-TotalPages" } });
  assert.deepEqual(declaration.limits, { maxInFlight: 2, requestsPerSecond: 5 });
});

test("declaration: baseUrl / auth reference only recipe fields with the right sensitivity", () => {
  assert.equal(declaration.baseUrl, "https://{fields.siteUrl}/wp-json/wp/v2");
  assert.deepEqual(declaration.auth, { scheme: "basic", username: "fields.username", password: "fields.appPassword" });
  const fields = Object.fromEntries(recipe.methods[0].fields.map((f) => [f.name, f]));
  assert.equal(fields.siteUrl.sensitive, false, "URL placeholder must be non-sensitive");
  assert.equal(fields.username.sensitive, false);
  assert.equal(fields.appPassword.sensitive, true);
});

test("declaration: the validator rejects the mistakes the design forbids (sanity on the vendored copy)", () => {
  const clone = () => JSON.parse(JSON.stringify(declaration));
  let d = clone();
  d.baseUrl = "http://{fields.siteUrl}/wp-json/wp/v2";
  assert.ok(validateSourceDeclaration(d, ctx).some((e) => /https:\/\//.test(e)), "http:// refused");
  d = clone();
  d.baseUrl = "https://{fields.appPassword}/wp-json/wp/v2";
  assert.ok(validateSourceDeclaration(d, ctx).some((e) => /sensitive/.test(e)), "sensitive field in URL refused");
  d = clone();
  d.auth.password = "fields.nope";
  assert.ok(validateSourceDeclaration(d, ctx).some((e) => /does not exist/.test(e)), "unknown recipe field refused");
  d = clone();
  d.resources[0].transform = "x => x";
  assert.ok(validateSourceDeclaration(d, ctx).some((e) => /unknown key/.test(e)), "closed vocabulary");
  d = clone();
  d.source = "stripe";
  assert.ok(validateSourceDeclaration(d, { ...ctx, appSlug: "stripe" }).some((e) => /built-in/.test(e)), "built-in collision refused");
  assert.ok(validateSourceDeclaration(declaration, { ...ctx, recipe: null }).some((e) => /ship a connection recipe/.test(e)), "recipe must come from the same bundle");
  assert.ok(validateSourceDeclaration(declaration, { ...ctx, appSlug: "other" }).some((e) => /must equal the app slug/.test(e)));
});

test("declaration: hash is canonical (key order independent) and diff flags primaryKey changes only", () => {
  const reordered = JSON.parse(JSON.stringify(declaration));
  reordered.resources = reordered.resources.map((r) => Object.fromEntries(Object.entries(r).reverse()));
  assert.equal(declarationHash(reordered), declarationHash(declaration));
  const next = JSON.parse(JSON.stringify(declaration));
  next.resources[0].primaryKey = "slug";
  assert.equal(diffDeclarations(declaration, next).length, 1);
  const dropped = JSON.parse(JSON.stringify(declaration));
  dropped.resources = dropped.resources.filter((r) => r.name !== "menus");
  assert.deepEqual(diffDeclarations(declaration, dropped), [], "removing a resource is allowed");
});

// ---------------------------------------------------------------------------
// connection recipe — siteUrl / username / appPassword formats
// ---------------------------------------------------------------------------

const fieldRe = (name) => new RegExp(recipe.methods[0].fields.find((f) => f.name === name).format);

test("recipe siteUrl format: host, optional https://, optional path, optional trailing slash; never http://", () => {
  const re = fieldRe("siteUrl");
  for (const ok of ["example.com", "https://example.com", "example.com/", "blog.example.co.uk", "example.com/blog", "https://example.com/blog/", "example.com/sites/one"]) {
    assert.match(ok, re, ok);
  }
  for (const bad of ["http://example.com", "example", "example.com:8443", "https://example.com/?rest_route=/", "example.com/blog?x=1", "ftp://example.com", "exa mple.com", "example.com/b log"]) {
    assert.doesNotMatch(bad, re, bad);
  }
});

test("recipe appPassword format: permissive (8+ chars, any shape) — the live Test probe is the real check", () => {
  const re = fieldRe("appPassword");
  assert.match("abcd EFGH ijkl MNOP qrst UVWX", re);
  assert.match("abcdEFGHijklMNOPqrstUVWX", re);
  assert.match("  abcd EFGH ijkl MNOP qrst UVWX  ", re);
  assert.match("x8Gh-2kLq_9ZpQ1a", re);
  assert.match("abcd:EFGH ijkl MNOP qrst UVWX", re);
  assert.doesNotMatch("", re);
  assert.doesNotMatch("short", re);
});

test("recipe username format: login name or email; no colon (Basic auth separator), no leading/trailing space", () => {
  const re = fieldRe("username");
  assert.match("editor", re);
  assert.match("jane.doe@example.com", re);
  assert.match("Jane Doe", re);
  assert.doesNotMatch("jane:doe", re);
  assert.doesNotMatch(" jane", re);
  assert.doesNotMatch("", re);
});

test("recipe test probe: GET /wp-json/wp/v2/users/me on the site, expecting 200", () => {
  const t = recipe.methods[0].test;
  assert.equal(t.method, "GET");
  assert.equal(t.path, "/wp-json/wp/v2/users/me");
  assert.equal(t.baseUrl, "https://{siteUrl}");
  assert.equal(t.expect.status, 200);
});

test("recipe prerequisite: Application Passwords must be enabled — names Wordfence and the /wp-json/ authentication check", () => {
  const m = recipe.methods[0];
  const p = (m.prerequisites || []).find((x) => x.id === "application-passwords-enabled");
  assert.ok(p, "application-passwords-enabled prerequisite present");
  assert.equal(p.audience, "admin");
  assert.equal(p.tier, "organization");
  assert.deepEqual(p.fields, []);
  assert.match(p.summary, /Wordfence/);
  const text = [p.summary, ...p.steps].join("\n");
  assert.match(text, /\/wp-json\//);
  assert.match(text, /application-passwords/);
  assert.match(text, /Disable WordPress application passwords/);
  assert.match(text, /Solid Security/);
  assert.match(text, /WordPress\.com/);
  // the user is told to check before creating the password, and the probe note leads with the disabled-AP diagnosis
  const checkIdx = m.steps.findIndex((s) => /\/wp-json\//.test(s) && /application-passwords/.test(s));
  const createIdx = m.steps.findIndex((s) => /Add New Application Password/.test(s));
  assert.ok(checkIdx >= 0 && checkIdx < createIdx, "wp-json check step precedes the create-password step");
  assert.match(m.test.expect.note, /401 rest_not_logged_in = Application Passwords are disabled on the site \(security plugin — Wordfence Login Security/);
});

// ---------------------------------------------------------------------------
// skill manifest — basic-pair wiring mirrors WooCommerce
// ---------------------------------------------------------------------------

test("skill route: Basic basic-pair over https://{siteUrl}/wp-json/wp/v2 with both halves vaulted", () => {
  const route = skill.routes[0];
  assert.equal(route.baseUrl, "https://{siteUrl}/wp-json/wp/v2");
  assert.equal(route.auth.type, "apiKey");
  assert.equal(route.auth.headerName, "Authorization");
  assert.equal(route.auth.template, "Basic {{basic-pair:username:appPassword}}");
  assert.deepEqual(route.auth.secrets, {
    username: { secretName: "wordpress-username", connectionField: "username" },
    appPassword: { secretName: "wordpress-app-password", connectionField: "appPassword" },
  });
  const secretNames = skill.setup.secrets.map((s) => s.name).sort();
  assert.deepEqual(secretNames, ["wordpress-app-password", "wordpress-username"]);
  assert.deepEqual(app.authenticationMethods.map((m) => m.secretName).sort(), secretNames);
  assert.deepEqual(skill.requires.apis, ["{siteUrl}"]);
  for (const e of route.endpoints) {
    if (e.method !== "GET") assert.match(e.description, /^WRITE/, `${e.method} ${e.path} labelled WRITE`);
  }
  const paths = route.endpoints.map((e) => `${e.method} ${e.path}`);
  for (const p of ["GET /users/me", "GET /settings", "GET /posts", "POST /posts", "GET /posts/{id}", "POST /posts/{id}", "GET /pages", "GET /media", "GET /media/{id}", "GET /comments", "POST /comments/{id}", "GET /categories", "GET /tags"]) {
    assert.ok(paths.includes(p), p);
  }
});

// ---------------------------------------------------------------------------
// CLI pure helpers
// ---------------------------------------------------------------------------

test("normaliseSite: strips https:// and slashes, keeps a sub-directory, refuses http:// and junk", () => {
  assert.equal(wp.normaliseSite("example.com"), "example.com");
  assert.equal(wp.normaliseSite("https://Example.COM/"), "example.com");
  assert.equal(wp.normaliseSite("https://example.com/blog/"), "example.com/blog");
  assert.equal(wp.normaliseSite("  example.com/sites/one "), "example.com/sites/one");
  assert.equal(wp.apiBase("https://example.com/blog/"), "https://example.com/blog/wp-json/wp/v2");
  assert.throws(() => wp.normaliseSite("http://example.com"), /HTTPS/);
  assert.throws(() => wp.normaliseSite("example.com:8443"), /not a usable site/);
  assert.throws(() => wp.normaliseSite("example.com/?rest_route=/"), /not a usable site/);
  assert.throws(() => wp.normaliseSite("localhost"), /not a usable site/);
  assert.throws(() => wp.normaliseSite(""), /site is required/);
  assert.throws(() => wp.normaliseSite(undefined), /site is required/);
});

test("parseArgs: flags with values, booleans, --k=v and positionals", () => {
  const { positional, flags } = wp.parseArgs(["posts", "--site", "example.com", "--status=draft", "--all", "--allow-write", "--per-page", "50", "42"]);
  assert.deepEqual(positional, ["posts", "42"]);
  assert.deepEqual(flags, { site: "example.com", status: "draft", all: true, "allow-write": true, "per-page": "50" });
});

test("buildListQuery: picks context=edit for non-published statuses, maps CLI flags to WP params", () => {
  assert.deepEqual(wp.buildListQuery({ status: "draft", search: "x", category: "3", "modified-after": "2026-12-01T00:00:00Z" }), {
    status: "draft",
    search: "x",
    modified_after: "2026-12-01T00:00:00Z",
    categories: "3",
    context: "edit",
  });
  assert.deepEqual(wp.buildListQuery({ status: "publish" }), { status: "publish" });
  assert.deepEqual(wp.buildListQuery({ parent: "0" }, { kind: "page" }), { parent: "0" });
  assert.deepEqual(wp.buildListQuery({ context: "view", status: "any" }), { status: "any", context: "view" });
  assert.throws(() => wp.buildListQuery({ status: "bogus" }), /--status must be one of/);
  assert.throws(() => wp.buildListQuery({ context: "raw" }), /--context/);
});

test("buildContentPayload: only given fields, id lists parsed, status validated, page-only fields", () => {
  assert.deepEqual(wp.buildContentPayload({ title: "Hello", categories: "1, 2", tags: "3", status: "draft" }, { content: "<p>hi</p>" }), {
    title: "Hello",
    content: "<p>hi</p>",
    status: "draft",
    categories: [1, 2],
    tags: [3],
  });
  assert.deepEqual(wp.buildContentPayload({ title: "About", parent: "4", "menu-order": "2", categories: "9" }, { kind: "page" }), { title: "About", parent: 4, menu_order: 2 });
  assert.throws(() => wp.buildContentPayload({ status: "any" }), /--status must be one of/);
  assert.throws(() => wp.buildContentPayload({ title: "x", categories: "a,b" }), /--categories/);
  assert.throws(() => wp.buildContentPayload({ date: "yesterday" }), /--date/);
  assert.throws(() => wp.buildContentPayload({}), /nothing to send/);
});

test("parseIdList / text / plain", () => {
  assert.deepEqual(wp.parseIdList("1,2, 3", "x"), [1, 2, 3]);
  assert.equal(wp.parseIdList(undefined, "x"), undefined);
  assert.equal(wp.text({ rendered: "<p>r</p>", raw: "raw" }), "raw");
  assert.equal(wp.text({ rendered: "<p>r</p>" }), "<p>r</p>");
  assert.equal(wp.text("s"), "s");
  assert.equal(wp.plain("<p>Hello&nbsp;<b>world</b> &amp; friends</p>"), "Hello world & friends");
  assert.equal(wp.plain("a".repeat(200), 10).length, 10);
});

test("summariseContent / summariseComment: GMT fields become UTC ISO, raw text preferred", () => {
  const post = {
    id: 42,
    type: "post",
    status: "draft",
    title: { rendered: "Hi", raw: "Hi raw" },
    excerpt: { rendered: "<p>Ex</p>", raw: "Ex" },
    content: { rendered: "<p>C</p>", raw: "C" },
    slug: "hi",
    link: "https://example.com/?p=42",
    author: 1,
    date: "2026-12-01T10:00:00",
    date_gmt: "2026-12-01T15:00:00",
    modified: "2026-12-02T10:00:00",
    modified_gmt: "2026-12-02T15:00:00",
    categories: [1],
    tags: [],
  };
  const s = wp.summariseContent(post);
  assert.equal(s.title, "Hi raw");
  assert.equal(s.date, "2026-12-01T15:00:00Z");
  assert.equal(s.modified, "2026-12-02T15:00:00Z");
  assert.equal(s.content, undefined);
  assert.equal(wp.summariseContent(post, { full: true }).content, "C");
  const c = wp.summariseComment({ id: 7, post: 42, status: "hold", author_name: "Ann", content: { rendered: "<p>Nice</p>" }, date_gmt: "2026-12-03T00:00:00" });
  assert.equal(c.content, "Nice");
  assert.equal(c.date, "2026-12-03T00:00:00Z");
});

test("withQuery: drops empty values, encodes the rest", () => {
  assert.equal(wp.withQuery("https://example.com/wp-json/wp/v2/posts", { search: "a b", page: 1, status: undefined, x: "" }), "https://example.com/wp-json/wp/v2/posts?search=a+b&page=1");
});

test("CLI: refuses writes without --allow-write (exit 5) and needs --site (exit 2) before any network call", () => {
  const cli = path.join(ROOT, "skills", "wordpress", "wordpress.js");
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.WORDPRESS_SITE_URL;
  let r = spawnSync(process.execPath, [cli, "create-post", "--site", "example.com", "--title", "x"], { encoding: "utf8", env });
  assert.equal(r.status, 5);
  assert.match(r.stderr, /--allow-write/);
  r = spawnSync(process.execPath, [cli, "approve-comment", "1", "--site", "example.com"], { encoding: "utf8", env });
  assert.equal(r.status, 5);
  r = spawnSync(process.execPath, [cli, "me"], { encoding: "utf8", env });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--site/);
  r = spawnSync(process.execPath, [cli, "me", "--site", "http://example.com"], { encoding: "utf8", env });
  assert.equal(r.status, 2);
  r = spawnSync(process.execPath, [cli, "nope"], { encoding: "utf8", env });
  assert.equal(r.status, 2);
  r = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", env });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage:/);
});

test("CLI never carries a credential: only the proxy-internal sentinel appears", () => {
  const src = fs.readFileSync(path.join(ROOT, "skills", "wordpress", "wordpress.js"), "utf8");
  assert.equal(wp.AUTH_SENTINEL, "proxy-internal");
  assert.doesNotMatch(src, /btoa|Buffer\.from\([^)]*base64/, "no Basic header construction in the CLI");
  assert.doesNotMatch(src, /["'`]http:\/\/[a-z]/i, "no http:// URL literals");
  assert.match(src, /`https:\/\/\$\{site\}\$\{API_PATH\}/, "every call goes to https://<site>/wp-json/wp/v2");
});
