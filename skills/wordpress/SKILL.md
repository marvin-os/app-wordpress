---
name: wordpress
description: "WordPress site content via the REST API v2 — list and read posts, pages, media, comments, categories and tags, check the connected user and site settings, and (only when asked) create or update posts and pages or approve comments. Use when the user asks about their WordPress blog / site content, drafts, what was published or edited recently, pending comments, or wants a post drafted or published. Auth is injected by the proxy — no credential handling needed."
user-invocable: true
metadata:
  {
    "openclaw":
      {
        "emoji": "📝",
        "requires": { "bins": ["node"] },
        "install": [],
      },
  }
---

> **MarvinOS:** This skill runs inside the MarvinOS sandbox. Auth is injected
> on the wire by the `mbx-proxy` sidecar from the org's (or the user's own)
> WordPress connection: the vaulted `wordpress-username` +
> `wordpress-app-password` become `Authorization: Basic base64(username:app-password)`.
> `wordpress.js` sends `Authorization: proxy-internal` — a non-secret sentinel
> — and the proxy swaps in the real header on outbound HTTPS to the connected
> site. The credential never reaches the sandbox, by design.
>
> The site address is **not** a secret: it is the connection's `siteUrl`
> field. `marvin-caps connections` lists the connected WordPress site with its
> full base URL (`https://<siteUrl>/wp-json/wp/v2`); pass the host (plus
> sub-directory, if any) as `--site example.com` or export
> `WORDPRESS_SITE_URL`.
>
> Consequences you MUST internalise:
>
> - NEVER ask the user to paste their Application Password (or login
>   password) into chat, and never put a credential in a header, env var or
>   file yourself — just run the commands below.
> - If there is no connection the proxy fails the request with HTTP **407**
>   whose JSON body has `errorCode: "missing_secret"` and a `remedy` carrying
>   the Connect link — that is the only real evidence of a missing connection.
>   The password lives in WordPress admin → Users → Profile → Application
>   Passwords (name it "MarvinOS" → Add New); the user pastes it, their
>   username and the site address on the **WordPress App page** in MarvinOS
>   (Connect). `wordpress.js` prints the `X-MarvinOS-Proxy-Hint` header as
>   `proxyHint`.
> - A 401 `incorrect_password` / `invalid_username` means the credential is wrong — ask whether the user pasted their
>   wp-admin *login* password instead of a generated **Application Password** (wp-admin → Users → Profile → Application Passwords).
> - A 401 `rest_not_logged_in` means the Basic header never reached WordPress
>   — a site configuration problem, not a wrong password. Most often
>   **Application Passwords are disabled on the site by a security plugin**
>   (Wordfence Login Security's "Disable WordPress application passwords" is
>   ON by default; Solid Security / "Disable REST API" plugins do the same);
>   less often the site is on http:// or the host strips the `Authorization`
>   header. Diagnose without credentials: `curl -s https://<site>/wp-json/`
>   (unauthenticated, public) and look at the top-level `authentication`
>   key — it must list `application-passwords`; empty `[]`/`{}` = disabled.
>   Tell the user: Wordfence → Login Security → Settings → untick "Disable
>   WordPress application passwords" → Save (Solid Security → Settings →
>   WordPress Tweaks → REST API / Application Passwords), then press Test
>   again. A 403 `rest_cannot_*` / `rest_forbidden` means the connected
>   user's role is too low for that call. Both exit 4.
> - To find out whether it works: **just run `me`.**

# wordpress

Read and manage a WordPress site's content from the sandbox. The CLI is
dependency-free and runs with `node` from this skill's directory (the `dir:`
that `marvin-caps skills` prints for `wordpress`):

```bash
node wordpress.js <command> [args] --site <host[/path]> [--flags]
node wordpress.js --help
```

## When to use

✅ "What did we publish this week?", "list my draft posts", "show me post 42",
"which comments are waiting for moderation?", "what categories does the blog
have?", "find the image we uploaded for the launch post", "what's the site's
timezone / tagline?", "draft a post titled … (don't publish)", "publish draft
42", "approve that comment" (writes — see Safety).

❌ WooCommerce orders / products (use the `woocommerce` skill), themes,
plugins, users management, site settings changes, uploads (the CLI does not
upload files), WordPress.com sites without REST access, sites using Plain
permalinks (`?rest_route=` only).

## Workflow

1. **Confirm the site.** `node wordpress.js me --site <site>` returns the
   connected user with `roles` — that bounds everything else (an Editor can
   see drafts; only an Administrator can read `settings`).
2. **Find content.** `posts --status any --search "launch" --format table`
   lists newest first with `id`, `status`, `title`, `date`, `modified`. Use
   `--modified-after <ISO>` for "what changed since …", `--status draft` /
   `pending` for unpublished work (the CLI switches to `context=edit`
   automatically), `--all` to walk every page when the user wants a complete
   list (max 100 per page).
3. **Read one item.** `post <id>` / `page <id>` returns the full object with
   `content` as raw HTML/blocks (`context=edit`). Summarise — do not dump long
   HTML into chat unless asked.
4. **Comments.** `comments --status hold` = awaiting moderation; `--post <id>`
   narrows to one post. `approve-comment <id> --allow-write` approves.
5. **Taxonomies / media.** `categories`, `tags` (ids are what `--categories` /
   `--tags` take when creating a post); `media --search "..."` lists library
   items with `sourceUrl`; `media-item <id>` for details and sizes.
6. **Times.** The summarised output converts `*_gmt` fields to UTC ISO
   (`…Z`); raw `date` / `modified` are in the site's timezone (`settings` →
   `timezone`). Convert to the user's zone when you quote them.

## Commands

```bash
# Site
node wordpress.js me --site example.com
node wordpress.js settings --site example.com                      # Administrator only

# Posts
node wordpress.js posts --site example.com [--status draft|pending|publish|any] [--search "..."] \
     [--category 3] [--tag 7] [--author 2] [--after 2026-12-01T00:00:00Z] [--modified-after ISO] \
     [--orderby date|modified|title] [--order asc|desc] [--page 1] [--per-page 20] [--all] [--format table|csv]
node wordpress.js post 42 --site example.com

# Pages
node wordpress.js pages --site example.com [--status any] [--parent 0] [--format table]
node wordpress.js page 7 --site example.com

# Media / comments / taxonomies
node wordpress.js media --site example.com [--search "..."] [--media-type image] [--parent 42] [--format table]
node wordpress.js media-item 99 --site example.com
node wordpress.js comments --site example.com [--post 42] [--status hold|approve|spam|all] [--format table]
node wordpress.js categories --site example.com [--search "..."] [--format table]
node wordpress.js tags --site example.com [--format table]

# Writes — only on an explicit user request, always with --allow-write
node wordpress.js create-post --site example.com --title "Hello" --content-file ./draft.html \
     [--status draft] [--excerpt "..."] [--categories 1,2] [--tags 3] [--slug hello] --allow-write
node wordpress.js update-post 42 --site example.com --status publish --allow-write
node wordpress.js update-post 42 --site example.com --title "New title" --content "<p>…</p>" --allow-write
node wordpress.js create-page --site example.com --title "About" --content-file ./about.html --parent 0 --allow-write
node wordpress.js update-page 7 --site example.com --status publish --allow-write
node wordpress.js approve-comment 17 --site example.com --allow-write
```

Flags: `--json` prints the raw API response instead of the summarised shape
(use it when a field you need is not in the summary); `--compact` single-line
JSON; `--format table|csv` for list commands; `--context view|edit` overrides
the automatic choice; `--content-file <path>` reads post/page HTML from a file
(write it with the sandbox's file tools first — easier than quoting HTML on a
command line).

Exit codes: `0` ok · `1` API error · `2` usage · `3` network · `4` auth
(401/403/407 → Connect on the App page, or the user's role is too low) ·
`5` refused write · `6` rate limited.

## Safety — writes

1. **Never run `create-post`, `update-post`, `create-page`, `update-page` or
   `approve-comment` without the user's explicit ask.** The CLI refuses them
   (exit 5) unless `--allow-write` is given; only add it when the user asked
   for exactly that change, after telling them what you will send. The CLI
   prints the exact payload under `sent` — echo it back so there is a record.
2. **Create as a draft by default.** `create-post` / `create-page` send
   `status: draft` unless the user said "publish". Publishing is a separate,
   visible action (`update-post <id> --status publish`) — confirm first.
3. **Updates are partial.** Only the flags you pass are sent; WordPress keeps
   the rest. `--status trash` moves an item to the trash (recoverable in
   WordPress admin for 30 days) — never delete permanently from here.
4. **One write per confirmation.** Don't loop writes over many posts unless
   the user explicitly asked for a bulk change and reviewed the list.
5. **Comments:** approving publishes someone else's words on the site. Show
   the comment text and ask before approving; spam/trash decisions stay in
   WordPress admin.

## Notes

- `--site` is the connection's Site URL: `example.com`, or `example.com/blog`
  when WordPress lives in a sub-directory. `https://` and a trailing `/` are
  tolerated; `http://` is refused (Application Passwords need HTTPS).
- `title`, `content`, `excerpt` arrive from WordPress as
  `{rendered, raw, protected}`; the CLI shows `raw` under `context=edit` and
  `rendered` otherwise. `--json` gives you the untouched payload.
- Lists answer `X-WP-Total` / `X-WP-TotalPages`; the summarised JSON carries
  them as `total` / `totalPages`. `--per-page` tops out at 100.
- `posts --status any` needs `context=edit` and an Editor-or-higher user;
  for a Contributor/Author you only see their own non-published items.
- `settings` requires `manage_options` (Administrator); expect exit 4 with
  `rest_forbidden` otherwise.
- 404 `rest_no_route` means the path does not exist: wrong `--site` path,
  REST API disabled by a plugin, or Plain permalinks — none of which this
  skill can fix.
- This same connection also feeds the warehouse sync (posts, pages, media,
  comments, categories, tags, users, menus, menu items); historical / bulk
  analysis questions are better answered from the warehouse than by paging
  the live API.
- Output is JSON by default so it can be piped into further processing.
