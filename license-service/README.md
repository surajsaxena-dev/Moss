# The license service of Moss

This folder is a small Cloudflare Worker. It signs the Moss licenses, signs people in
with an email link, and runs the admin API. It keeps its data in Cloudflare D1. It
sends email through Resend.

The protocol is "Rumi app license protocol, v1". The design is in Rumi, chapter 20 of
"Inside Rumi" (`docs/inside-rumi/20-moss-access-licenses-and-the-admin-panel.md`).

This README is the runbook. Follow the steps in order. Each command runs in this
folder (`Moss/license-service`).

> The folder is `license-service`, not `license`. On a Mac, `license/` and the
> `LICENSE` file of Moss are the same name, so a `license/` folder cannot exist.

## What lives where

| Thing | Where it lives | Who can read it |
|---|---|---|
| License key, secret half (a base64 seed) | Cloudflare Secrets Store only | Nobody. The Worker uses it at run time. |
| License key, public half (`ed25519:…`) and its kid | `rumi.app.json` of Moss (`licensing.key`) | Everyone. It is public. |
| Resend API key | A Worker secret (`RESEND_API_KEY`) | Nobody. The Worker uses it at run time. |
| Accounts, plans, status | D1 | You, through the admin API or `wrangler d1` |
| Sign-in links, poll secrets, sessions | D1, as SHA-256 hashes only | Nobody can use a hash to sign in |
| Audit events (a hash chain) | D1 | You, through `/v1/admin/events` |
| Rate counts | D1, as salted SHA-256 keys only, and they expire | Nobody can read an IP or email from them |
| Plain settings (URL, app ids, sign-up mode, senders) | `wrangler.toml`, `[vars]` | Everyone who reads the repo |
| The package key of Moss (`~/.config/moss/publisher.key`) | Your computer only. It never goes online. | You |

The license key is never in D1. A leak of D1 shows accounts, but it gives no power to
sign a license.

## What you need

- Node 22.18 or later, and pnpm.
- An email domain that you own, for Resend. For example `example.com`.
- About 30 minutes.

Install the tools once:

```sh
pnpm install
```

## 1. Make a Cloudflare account

Go to <https://dash.cloudflare.com/sign-up>. Sign up with your email. The free plan is
enough. Turn on two-factor sign-in in your profile. This account holds your license key.

## 2. Log in from the terminal

```sh
npx wrangler login
```

A browser page opens. Press **Allow**. Then check it:

```sh
npx wrangler whoami
```

## 3. Make the database

```sh
npx wrangler d1 create moss-license
```

It prints a `database_id`. Open `wrangler.toml`. Put the id in `database_id` under
`[[d1_databases]]`.

## 4. Make the tables

Make them on your computer (for `wrangler dev`) and on Cloudflare:

```sh
npx wrangler d1 migrations apply moss-license --local
npx wrangler d1 migrations apply moss-license --remote
```

Each one asks you to confirm. Type `y`.

## 5. Make the license key

```sh
node scripts/keygen.mjs
```

It prints three things:

- **Secret**: the base64 seed. It goes in the Secrets Store in step 6, and nowhere else.
  Do not save it in a file. Do not paste it in a chat.
- **Public key**: `ed25519:…`. It goes in `rumi.app.json` of Moss in step 11.
- **kid**: the short id of the key. Each license holds it. Note it down.

Keep the terminal open until step 6 is done. Then clear it (`clear`, and close the window).

## 6. Put the secret in the Secrets Store

Make a store. Each command needs `--remote`. Without it, wrangler works on a local
copy on your computer.

```sh
npx wrangler secrets-store store create moss --remote
```

It prints the id of the store. If it says that your account has a store already, list it:

```sh
npx wrangler secrets-store store list --remote
```

Make the secret in that store:

```sh
npx wrangler secrets-store secret create <store-id> --name moss-license-key --scopes workers --remote
```

It asks for the value. Paste the **Secret** from step 5, and press Enter. Do not use
`--value`: it would leave the secret in your shell history.

Open `wrangler.toml`. Put the store id in `store_id` under `[[secrets_store_secrets]]`.
Keep `secret_name = "moss-license-key"`. The Worker reads it as `env.LICENSE_KEY`.

## 7. Set up Resend

1. Sign up at <https://resend.com>.
2. Go to **Domains**, and add your domain (for example `example.com`).
3. Resend shows DNS records (SPF, DKIM, and others). Add each one at your DNS host.
   If the domain is on Cloudflare, add them in the dashboard under **DNS**.
4. Wait until Resend shows the domain as **Verified**.
5. Go to **API Keys**. Make a key with **Sending access** only, for this domain.
   Copy it. You need it in step 9.

## 8. Set the plain settings, and deploy

Open `wrangler.toml`, and set each value under `[vars]`:

- `MAIL_FROM`: the sender, on your verified domain. For example `Moss <license@example.com>`.
- `PUBLISHER_EMAIL`: your email. The alerts go here.
- `SIGNUP`: keep `"invite"`. Only an account that you made may sign in.
  (`"open"` lets each new email make an account.)
- `APP_IDS`: keep `"moss"`.
- `PUBLIC_URL`: leave it for now. You set it after the first deploy.

Check the config, then deploy:

```sh
npx wrangler deploy --dry-run
npx wrangler deploy
```

The deploy prints the URL of the Worker, for example
`https://moss-license.your-name.workers.dev`. Put it in `PUBLIC_URL` (https, no slash
at the end). Then deploy again:

```sh
npx wrangler deploy
```

## 9. Add the Resend key

```sh
npx wrangler secret put RESEND_API_KEY
```

Paste the key from step 7, and press Enter. The Worker uses it at once.

## 10. Make the first admin account

The admin API cannot make an admin. So make your own admin account by hand, once.
Put your email in place of `you@example.com`:

```sh
npx wrangler d1 execute moss-license --remote --command "INSERT INTO accounts (id, email, plan, status, created_at) VALUES ('acc_' || lower(hex(randomblob(12))), 'you@example.com', 'admin', 'active', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));"
```

Check it:

```sh
npx wrangler d1 execute moss-license --remote --command "SELECT id, email, plan, status FROM accounts;"
```

Use lowercase for the email. The service stores each email in lowercase.

## 11. Pin the key in Moss

In `rumi.app.json` of Moss, add:

```json
"licensing": {
  "url": "https://moss-license.your-name.workers.dev",
  "key": "ed25519:…the public key from step 5…"
}
```

The url is the bare origin: https, no path, no slash at the end. The package key
signs the manifest, so the pin is safe.

## 12. Test it with curl

Set the URL and your email:

```sh
URL=https://moss-license.your-name.workers.dev
EMAIL=you@example.com
```

Start a sign-in:

```sh
curl -s -X POST "$URL/v1/signin/start" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"appId\":\"moss\"}"
```

It gives `request` and `pollSecret`. Copy both:

```sh
REQ=req_...
POLL=...
```

Check your inbox. Open the link, and press **Sign in**. Then poll:

```sh
curl -s -X POST "$URL/v1/signin/poll" -H 'content-type: application/json' \
  -d "{\"request\":\"$REQ\",\"pollSecret\":\"$POLL\"}"
```

Before you press the button, it gives `{"pending":true}`. After, it gives `session`,
`license` and `account`, once. Copy the session:

```sh
S=...
```

Refresh the license, and read the overview:

```sh
curl -s -X POST "$URL/v1/license/refresh" -H "authorization: Bearer $S" \
  -H 'content-type: application/json' -d '{"appId":"moss"}'
curl -s "$URL/v1/admin/overview" -H "authorization: Bearer $S"
curl -s "$URL/v1/admin/events?limit=10" -H "authorization: Bearer $S"
```

Sign out when you are done:

```sh
curl -s -X POST "$URL/v1/signout" -H "authorization: Bearer $S"
```

To see the logs of the Worker as they happen:

```sh
npx wrangler tail
```

Five failed admin tries from one IP lock that IP for 15 minutes. This holds for you
too. If you lock yourself out, wait 15 minutes.

## The API

The full contract is the protocol, v1. In short:

| Route | What it does |
|---|---|
| `POST /v1/signin/start` `{email, appId}` | Always 200 for a good email. Emails a link if the email may sign in. 5 per email per hour. |
| `GET /v1/signin/confirm?r&t` | A page with a **Sign in** button. |
| `POST /v1/signin/confirm?r&t` | The button. It confirms the sign-in (one use, 15 minutes). |
| `POST /v1/signin/poll` `{request, pollSecret}` | 202 pending, 200 with the session once, or 410. |
| `POST /v1/license/refresh` Bearer `{appId}` | 200 with a new license. A blocked account gets a blocked license. |
| `POST /v1/signout` Bearer | 204. |
| `POST /v1/report` Bearer optional `{appId, type, detail?}` | 204. Writes an event. An integrity report sends an alert. |
| `GET /v1/admin/overview` | Counts. |
| `GET /v1/admin/accounts?status=&q=&cursor=&limit=` | A page of accounts, newest first. |
| `POST /v1/admin/accounts` `{email, plan}` | Invite an account (`pro` or `team`). |
| `POST /v1/admin/accounts/:id/block` `{reason}` | Block. 409 `E_ADMIN` for an admin account. |
| `POST /v1/admin/accounts/:id/unblock` `{reason}` | Unblock. |
| `GET /v1/admin/events?type=&account=&cursor=&limit=` | A page of events, newest first, and the head of the chain. |

The link in the email opens a page with a button. It does not sign you in by itself.
Some mail services open each link in an email to scan it. Without the button, such a
scan could sign in a stranger who started a sign-in with your email.

## Rotate the license key

Moss pins one public key. So a new key needs a new Moss release.

1. Make a new key: `node scripts/keygen.mjs`.
2. Put the new public key in `rumi.app.json` (`licensing.key`). Release that Moss.
3. When most people run the new Moss, put the new secret in the store:

   ```sh
   npx wrangler secrets-store secret list <store-id> --remote
   npx wrangler secrets-store secret update <store-id> --secret-id <id> --remote
   ```

   Paste the new secret at the prompt.
4. From now on, each license has the new kid. A license with the old kid keeps
   working in the old Moss until it expires (14 days at most). Then the old Moss
   shows the access screen, and asks for an update.

If the secret leaks, do steps 1 to 3 at once, and skip the wait.

## Work on the code

```sh
pnpm test         # the unit tests, in plain Node (no Cloudflare needed)
pnpm typecheck    # TypeScript
npx wrangler dev  # the Worker on your computer, with the local D1
```

For `wrangler dev`, make a local secret (without `--remote`), and a `.dev.vars` file
with `RESEND_API_KEY=...`. Both stay on your computer: `.wrangler/` and `.dev.vars`
are in `.gitignore`. Set `--var PUBLIC_URL:http://localhost:8787` for the links.

A daily cron (03:17 UTC) drops old sessions, old sign-in requests and old rate rows.
