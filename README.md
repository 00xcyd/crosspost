# crosspost

[![test](https://github.com/00xcyd/crosspost/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/00xcyd/crosspost/actions/workflows/test.yml)

A small, local, queue-based cross-poster for **X**, **Bluesky**, **LinkedIn**, and **Reddit**.

You write a post once as a Markdown file, schedule it, and a launchd job publishes it to each network on time. There is no npm install, no database, and no cloud service holding your tokens.

## What you get

- **One queue, per-network overrides.** Default text for every network, plus optional `[x]`, `[bluesky]`, `[linkedin]`, and `[reddit]` sections.
- **Scheduled publishing.** launchd wakes the runner every 5 minutes; posts publish within that window.
- **Independent delivery state.** One network failing does not block the others.
- **Retries with backoff.** Network errors and rate limits retry automatically. Permanent API errors wait for you.
- **Duplicate protection.** State is written before every send. A crashed send is marked `unknown` and is never retried automatically.
- **Dry runs and validation.** Check lengths, required fields, and credentials before anything goes out.
- **Local secrets.** Tokens live in `.env`, mode `600`, ignored by git.

> **Scope:** text posts and Reddit link posts. Image/video uploads are not implemented in this version.

## Free pilot (no X)

X's API is pay-per-use as of late 2026: about **$0.015 per post**, or **$0.20 when the post contains a link**. There is no free posting tier.

Bluesky and LinkedIn are free and available now. Reddit is free within its limits, but Reddit restricted new Data API access in late 2026; see the [Reddit note](#reddit).

This checkout is set to:

```sh
CROSSPOST_DEFAULT_PLATFORMS=bluesky,linkedin
```

New posts default to those two, and posts that omit `platforms` use them. Add `reddit` when you have Data API access. Add `x` to a post only when you accept pay-per-use pricing.

## Requirements

- macOS (the scheduler uses launchd)
- Node.js 20 or newer (`node --version`)
- API credentials for the networks you want to use

No `npm install` is needed. Everything uses Node built-ins.

## Quick start

```sh
cd ~/Projects/crosspost

# 1. Configure credentials (.env already exists here, mode 600; on a fresh
#    clone run `cp .env.example .env && chmod 600 .env` first)
$EDITOR .env
# Finish the OAuth networks with the browser helpers:
#   node src/cli.js auth x
#   node src/cli.js auth linkedin
#   node src/cli.js auth reddit

# 2. Verify them against each network
node src/cli.js check --live

# 3. Create a post
node src/cli.js new launch
#    edit posts/<date>-launch.md, write the body, set publish_at

# 4. Validate and preview
node src/cli.js validate
node src/cli.js run --dry-run

# 5. Publish when due, or install the schedule
node src/cli.js run
node src/cli.js install
```

`posts/_example.md` shows the file format. Files starting with `_` are ignored by the queue.

## Credentials

### Bluesky (easiest)

1. In Bluesky: **Settings → App passwords → Add app password**.
2. Put the handle and app password in `.env`:

```sh
BLUESKY_HANDLE=you.bsky.social
BLUESKY_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx
```

Use an app password, not your main password. A custom PDS can be set with `BLUESKY_PDS_URL`.

### X

Skip this section while piloting on the free networks.

X charges per write as of 2026: about **$0.015 per post**, or **$0.20 when the post contains a URL**. Check the current rates in the [X Developer Console](https://console.x.com). OAuth 1.0a is retired on **31 January 2027**, so the OAuth 2.0 path is the durable one.

**Recommended: OAuth 2.0 user token**

1. Create an app at [console.x.com](https://console.x.com) with OAuth 2.0 enabled.
2. Add this exact callback URL: `http://localhost:8789/callback`
3. Put the client id and secret in `.env`:

```sh
X_CLIENT_ID=...
X_CLIENT_SECRET=...
X_REDIRECT_URI=http://localhost:8789/callback
```

4. Run:

```sh
node src/cli.js auth x
```

The helper opens X, catches the callback on localhost, exchanges the code, and saves the access token, refresh token, and expiry to `.env`. Tokens refresh automatically before publishing.

**Fallback: OAuth 1.0a** (works until 31 Jan 2027)

```sh
X_API_KEY=...
X_API_SECRET=...
X_ACCESS_TOKEN=...
X_ACCESS_TOKEN_SECRET=...
```

If you have X Premium and can post more than 280 characters, set `X_MAX_WEIGHTED_LENGTH` to a higher number.

X's developer guidelines also ask automated accounts to enable the **Automated** label and identify the operator in the bio.

### Reddit

> **Late-2026 access note:** The template gallery at `developers.reddit.com/new/template` is **Devvit**, not the Data API. Devvit apps run inside Reddit and cannot power this external crossposter. Reddit's `developers.reddit.com/app-registration` page is for **existing** Data API apps, and remaining public Data API access ends in March 2027. Check [reddit.com/prefs/apps](https://www.reddit.com/prefs/apps) while logged in: if it shows the Responsible Builder Policy instead of a create-app form, new Data API credentials are not available to you right now. Everything below applies only if you already have a Data API app.

**Preferred: OAuth (works with 2FA)**

1. Create a **web app** at [reddit.com/prefs/apps](https://www.reddit.com/prefs/apps) with this redirect URI: `http://localhost:8790/callback`
2. Fill in:

```sh
REDDIT_CLIENT_ID=...
REDDIT_CLIENT_SECRET=...
REDDIT_REDIRECT_URI=http://localhost:8790/callback
```

3. Run:

```sh
node src/cli.js auth reddit
```

This saves a refresh token, fetches your username, and avoids storing your password. The runner mints a fresh access token for each post.

**Fallback: password grant**

For a **script** app on an account without 2FA:

```sh
REDDIT_CLIENT_ID=...
REDDIT_CLIENT_SECRET=...
REDDIT_USERNAME=yourname
REDDIT_PASSWORD=yourpassword
```

A 30-second OTP cannot be supplied to a post that runs hours later, so `REDDIT_OTP` is only useful for a one-off manual run. Use the OAuth flow for scheduled posting.

The User-Agent is built as `macos:crosspost:1.0.0 (by /u/yourname)`, which follows Reddit's required format. Override it with `REDDIT_USER_AGENT` if you want a different one.

Reddit has 2026 access rules and subreddit-specific requirements. The tool can submit, but it cannot make an account eligible: karma gates, account age, flair requirements, and subreddit rules still apply. Always read the target subreddit's rules before scheduling.

### LinkedIn

1. Create an app at [linkedin.com/developers/apps/new](https://www.linkedin.com/developers/apps/new).
   - Use an app name without "LinkedIn", "Linked", or "In" in it.
   - In the **LinkedIn Page** field, type exactly **`Default Company Page for Individual Developer`** and select it from the dropdown. That shared page is the one LinkedIn gives individual developers; you do not need your own company page.
   - Do **not** select "Member Data Portability (Member-only default Company Page)" — it locks the products you need.
   - For the privacy policy URL, your LinkedIn profile URL is fine.
2. Under **Products**, request **Share on LinkedIn** (`w_member_social`) and **Sign In with LinkedIn using OpenID Connect** (`openid profile`). The second product is what authorizes the `openid` scope; without it the auth page returns "Scope openid is not authorized".
3. Add this redirect URL to the app: `http://localhost:8788/callback`
4. Fill in:

```sh
LINKEDIN_CLIENT_ID=...
LINKEDIN_CLIENT_SECRET=...
LINKEDIN_REDIRECT_URI=http://localhost:8788/callback
```

5. Run:

```sh
node src/cli.js auth linkedin
```

Access tokens last about 60 days. If LinkedIn issues a refresh token, it refreshes automatically. If not, run the auth command again before expiry; `crosspost check` warns you when it is close.

LinkedIn versions its API by month. `LINKEDIN_API_VERSION=202610` is the default and is valid through October 2027. If you get a `426`, set a newer `YYYYMM` in `.env`.

This posts to your personal profile. Company-page posting needs `w_organization_social` and an organization URN; that is not wired in.

## Writing a post

```md
---
id: launch-2026-11-26
publish_at: 2026-11-26 09:00
platforms: bluesky,linkedin
---

Default body used by every network.

[bluesky]
Bluesky version.

[linkedin]
Longer version for LinkedIn.
```

To include X, add `x` to the `platforms` line and an optional `[x]` section. For Reddit, also add `reddit_subreddit` and `reddit_title`.

### Frontmatter

| Key | Required | Meaning |
| --- | --- | --- |
| `id` | no | Stable identifier; defaults to the filename. Used to track delivery. |
| `publish_at` | for scheduling | `2026-11-26 09:00`, `2026-11-26`, or ISO 8601 with `Z`/offset. Blank means draft. |
| `platforms` | no | Comma list; defaults to `CROSSPOST_DEFAULT_PLATFORMS` (Bluesky + LinkedIn in this checkout). Accepts `x`, `bluesky`, `linkedin`, `reddit`. An explicit blank selects none. |
| `reddit_subreddit` | Reddit | Subreddit name, with or without `r/`. |
| `reddit_title` | Reddit | Title. Falls back to the first non-empty line. Max 300 characters. |
| `reddit_kind` | no | `self` or `link`; inferred from `reddit_url`. |
| `reddit_url` | link posts | The URL for a Reddit link post. |
| `reddit_flair_id` | no | Flair id when the subreddit requires one. |
| `reddit_nsfw` | no | `true`/`false`. |
| `reddit_spoiler` | no | `true`/`false`. |
| `bluesky_langs` | no | Comma list, default `en`. |

Times without a timezone are **local Mac time**. Include `Z` or `+hh:mm` to be explicit. The active timezone is printed by `crosspost list`.

### Per-network sections

`[x]`, `[bluesky]`, `[linkedin]`, and `[reddit]` start an override section. Anything before the first section is the default. An empty section falls back to the default text.

Limits the validator enforces:

| Network | Limit |
| --- | --- |
| X | 280 weighted characters; URLs count as 23. Override with `X_MAX_WEIGHTED_LENGTH`. |
| Bluesky | 300 graphemes. Links and hashtags become rich-text facets automatically. |
| LinkedIn | 3000 characters. |
| Reddit | 300-character title; a self post needs a body, a link post needs a URL. |

## Commands

```sh
node src/cli.js new [slug]          # create a draft
node src/cli.js list                # queue + delivery state
node src/cli.js show <id>           # resolved text for every network
node src/cli.js validate [file]     # lengths and required fields
node src/cli.js check [--live]      # credential status; --live calls each API
node src/cli.js run                 # publish due posts
node src/cli.js run --dry-run       # preview due posts
node src/cli.js run --id <id>       # publish one post now (ignores schedule)
node src/cli.js retry <id>          # clear a permanent failure
node src/cli.js retry <id> --platform x
node src/cli.js auth linkedin
node src/cli.js auth x
node src/cli.js auth reddit
node src/cli.js install             # install/refresh the launchd job
node src/cli.js uninstall
node src/cli.js status              # scheduler + last run + delivery counts
```

Useful flags: `--platform x|bluesky|linkedin|reddit`, `--quiet`, `--resend` (only with `--id`).

## How scheduling works

`crosspost install` writes a LaunchAgent and loads it:

- runs `run --quiet` at load and then every `CROSSPOST_INTERVAL_SECONDS` (default 300)
- logs to `logs/crosspost.log`, `logs/launchd.out.log`, and `logs/launchd.err.log`
- catches up on wake: a post that was due while the Mac slept publishes on the next tick

Because the interval is 5 minutes, posts can go out up to 5 minutes after their scheduled time. Lower the interval if that matters; there is no reason to go below 60 seconds.

The job starts the runner, not a long-lived daemon, so a crash or a reboot never leaves a half-dead process behind.

## Safety and state

Delivery state lives in `state/state.json` and is written atomically.

- Before every network call the platform is marked `sending`.
- If the process dies mid-send, the next run marks it `unknown` and **does not retry**, because it cannot know whether the post landed.
- Transient failures (network, 408/429/5xx) retry with 5, 15, 60, then 180 minute backoff, up to 5 attempts.
- Permanent failures (400/401/403, validation errors) stop and wait for `crosspost retry`.
- If a post failed only because of validation and you fix the file, the next run picks it up automatically.
- A lock file prevents overlapping runs.
- `--resend` requires `--id`, so the whole queue cannot be duplicated by a typo.

Retries are **at-least-once**, not exactly-once. A request that times out after a network accepted it can still be retried and produce a duplicate. Crashes are handled more conservatively: a `sending` record left behind by a dead process becomes `unknown` and is never retried automatically. If you see `unknown`, check the network before using `retry --resend`.

To inspect a post's delivery records, use `crosspost show <id>` or read `state/state.json`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| X `401` | Run `node src/cli.js auth x`, or refresh the OAuth 1.0a tokens. |
| X `403` / duplicate content | X rejects repeated text. Edit the post, then `retry <id>`. |
| X `429` | Rate limited; the runner retries automatically after the reset. |
| LinkedIn `401` | Token expired. `node src/cli.js auth linkedin`. |
| LinkedIn `403` | The app lacks `w_member_social`, or the member did not grant it. Check the app products. |
| LinkedIn `Scope "openid" is not authorized` | Add **Sign In with LinkedIn using OpenID Connect** under Products. If the app is tied to “Member Data Portability (Member-only default Company Page)”, create a new app on “Default Company Page for Individual Developer”. |
| LinkedIn `426` | API version sunset. Raise `LINKEDIN_API_VERSION` in `.env`. |
| Bluesky `InvalidEmail` | The handle was read as an email; remove any leading `@`. Current versions of the runner strip it automatically. |
| Reddit `401` / `invalid_grant` | Refresh token expired or revoked. Run `node src/cli.js auth reddit`. |
| Reddit `403` / `SUBREDDIT_NOTALLOWED` | Account too new, no karma, subreddit rules, or posting restricted. |
| Reddit `RATELIMIT` | The runner retries. Slow the schedule if it persists. |
| Reddit 2FA blocks login | Use `node src/cli.js auth reddit` instead of the password grant. |
| Bluesky `AuthenticationRequired` | Use an app password, not the account password. |
| Nothing runs | `node src/cli.js status`, then check `logs/launchd.err.log`. Re-run `install` after changing Node versions. |
| Wrong time | Times are local; `list` prints the active timezone. Use an explicit offset if needed. |

## Security

- `.env` is created with mode `600` and is in `.gitignore`.
- `state/` and `logs/` are gitignored; they contain post text and remote URLs.
- Tokens are never printed. `check` prints account names only.
- The OAuth helpers bind to `127.0.0.1`/`localhost` and verify the OAuth `state` value.
- LinkedIn and X refresh tokens are rotated and written back to `.env` when the providers issue new ones.

## Files

```text
crosspost/
  .env                 secrets (mode 600, gitignored)
  .env.example         template and credential notes
  posts/               queue: one Markdown file per post
  state/               delivery state and last-run summary
  logs/                runner + launchd logs
  src/
    cli.js             commands
    publish.js         scheduler, retries, state transitions
    posts.js           frontmatter + section parser
    platforms/         x.js, bluesky.js, linkedin.js, reddit.js
    auth.js            LinkedIn OAuth + X PKCE helpers
    launchd.js         LaunchAgent install/uninstall
  test/                node:test suite
```

Run the tests with:

```sh
npm test
```

## Uninstall

```sh
node src/cli.js uninstall
```

That removes the LaunchAgent. The queue, state, and logs stay in place so you can delete them when you are ready.
