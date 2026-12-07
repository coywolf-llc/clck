# Set up CLCK on Cloudflare

This guide installs the app in your own Cloudflare account. There are two ways:

- **With a Cloudflare API token.** One command does the setup. See [Set up with a Cloudflare API token](#set-up-with-a-cloudflare-api-token).
- **Step by step** with `wrangler login`. Do steps 1 to 10 below.

If you used the Deploy button, go to [After the deploy](#after-the-deploy).

After the first install, Cloudflare can deploy each new release from your fork on GitHub, with no computer. See [Deploy from GitHub](#deploy-from-github).

## What you need

- A Cloudflare account. CLCK uses two Cron Triggers of the account (the daily job and the checks run). A Workers Free account allows 5 Cron Triggers in all, so the account must have 3 or fewer in its other Workers. `npm run deploy` stops with Cloudflare's message when the account has no room.
- A domain that uses Cloudflare DNS, in the same account. This is your **primary domain**. You sign in to the admin on this domain.
- Node.js 22.12 or later. Node.js 26 is recommended.
- Git.

The primary domain can be a root domain (`example.com`) or a subdomain (`links.example.com`). The hostname must not have a CNAME record. Delete the record first if one exists.

> **Important:** Passkeys are bound to the primary domain. If you change the primary domain later, each user must add a new passkey.

## Set up with a Cloudflare API token

You make API tokens in the Cloudflare dashboard: **My Profile** > **API Tokens** > **Create Token** > **Create Custom Token**. An account token (**Manage Account** > **API Tokens**) also works. Limit each token to your account and to the zones that CLCK uses.

### The setup token (stays on your computer)

`npm run setup`, `npm run cf`, `npm run deploy`, and `npm run import:yourls` use this token. Keep it in a password manager. The tools read it from your shell and never store it.

| Permission | Use |
|---|---|
| Account > Workers Scripts > Edit | Deploy, secrets, versions, rollback, and custom domains. The command-line import reads the Worker's limit vars with it. |
| Account > D1 > Edit | Make the database, apply migrations, import from YOURLS on the command line, and turn [read replicas](#read-replicas-optional) on or off |
| Account > Account Settings > Read | Find the account |
| Zone > Zone > Read | Find the zone of a domain |
| Zone > DNS > Edit | Delete DNS records that block a custom domain |
| Zone > Workers Routes > Edit | Attach and detach custom domains |
| Zone > Zone WAF > Edit | The sign-in rate-limiting rule (optional) |

### The admin token (stored in the Worker as `CF_API_TOKEN`)

This token is optional. The **Cloudflare** screen in the admin uses it.

| Permission | Use |
|---|---|
| User > API Tokens > Read | Let CLCK check this token's own permissions |
| Account > Workers Scripts > Read | Worker status |
| Zone > Zone > Read | List the zones |
| Zone > DNS > Read | Check a domain's DNS records |
| Zone > SSL and Certificates > Read | Check the TLS certificate |
| Zone > Zone Settings > Edit | Edge security and security level |
| Zone > Cache Purge > Purge | Purge the cache |
| Zone > Cache Rules > Edit | Cache rules |
| Zone > Zone WAF > Edit | Custom rules and the sign-in rate limit |

Give the admin token these permissions and no others. For an account-owned token, use **Account > API Tokens > Read** in place of the first permission.

Limit the token to your account and its zones:

- **Account Resources**: **Include** > your account.
- **Zone Resources**: **Include** > **Specific zone** for each zone that CLCK uses, or **All zones from an account** > your account. Do not select **All zones**.

Never give the admin token **Account > Workers Scripts > Edit**, any other account-level write permission, or the Workers Editor or Admin role. The Worker keeps this token. With such a permission, a stolen admin session or a bug in the Worker could upload new code or change the secrets, for example `ENCRYPTION_KEY`.

The admin checks the token before every change. The check only reads:

1. It asks Cloudflare to verify the token. The answer has the token's ID.
2. It reads the token's own details. This is why the token needs **API Tokens > Read**.
3. It compares every permission of the token with the table above.

The admin makes a change only when the token is active, is not expired, has no permission outside the table, and is limited to your account and its zones. In every other case, changes are off. This includes a check that fails, for example when Cloudflare does not answer. The Cloudflare screen then shows a red warning with the extra permissions or the error. `npm run cf -- secrets set CF_API_TOKEN` and `npm run setup` run the same check before they store the token.

**API Tokens > Read** lets the token read the names and permissions of your other API tokens. It cannot read a token's value, and it cannot make or change a token.

Both tokens can change the zones that you give them. Keep them secret.

### Run setup

1. Get the code. See [1. Get the code](#1-get-the-code).
2. Put the setup token in your shell. `read -rs` keeps it out of your shell history:

   ```sh
   read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
   ```

   Paste the token and press Enter.

3. Run setup:

   ```sh
   npm run setup
   ```

Setup does these steps. Each step is safe to run again. It skips what is done.

1. Checks the token and picks the account. If the token sees several accounts, it asks. It writes `account_id` in `wrangler.jsonc`.
2. Asks for the primary domain and finds its zone in the account. It stops if the zone is not in the account.
3. Lists the DNS records (CNAME, A, AAAA) on the hostname that block a custom domain. It asks before it deletes them. Before the delete, it saves the full records to `.clck-dns-backup-<host>-<time>.json` in the project folder and prints the path. If setup then stops before the domain is attached, it makes the records again from the backup and says so.
4. Finds or makes the D1 database `clck`. It writes `database_id`, `vars.PRIMARY_DOMAIN`, `vars.WORKER_NAME`, `vars.CF_ACCOUNT_ID`, and `routes`. The comments in the file stay.
5. Sets the secrets `SESSION_SECRET`, `ENCRYPTION_KEY`, and `SETUP_TOKEN` to random values. A secret that exists stays as it is. If setup cannot read the secret names, it stops and changes no secret. It shows `ENCRYPTION_KEY` and `SETUP_TOKEN` one time. Save `ENCRYPTION_KEY` in a password manager. If you lose it, every authenticator app and every password stop working.
6. Asks for the admin token, for the Cloudflare screen. You can skip it. It never stores the setup token, or a token with a permission that is not in the [admin token table](#the-admin-token-stored-in-the-worker-as-cf_api_token).
7. Offers the sign-in rate-limiting rule. See [Limit sign-in requests](#limit-sign-in-requests-optional).
8. Asks which Workers plan the account has, `free` or `paid`, and sets the daily limits in `wrangler.jsonc` (see [Plan limits](#plan-limits)). Press Enter to keep the limits as they are. A new install keeps the Free plan limits. Setup prints the commands that change them later.
9. Runs `npm run deploy` and checks `https://<primary-domain>/_health`. The certificate can take a few minutes.

If `wrangler.jsonc` already has your own `PRIMARY_DOMAIN` and you choose another domain, setup asks you to type `PRIMARY_DOMAIN` first (or to add `--confirm PRIMARY_DOMAIN`). Every passkey stops working after that change.

Then do [7. Make the owner account](#7-make-the-owner-account) and [8. Remove the setup token](#8-remove-the-setup-token). Commit `wrangler.jsonc` to keep the changes.

Options for a run without questions:

| Option | Effect |
|---|---|
| `--domain <host>` | The primary domain |
| `--account <id>` | The account, when the token sees several. `CLOUDFLARE_ACCOUNT_ID` also works. |
| `--plan free` or `--plan paid` | The Workers plan of the account. It sets the daily limits without the question. Without it, `--yes` keeps the limits as they are. |
| `--yes` | Answers yes to the yes-or-no questions, also to deleting DNS records. It never confirms a change that needs a typed name. |
| `--rotate` | Sets new values for secrets that exist. A new `ENCRYPTION_KEY`, `SESSION_SECRET`, or `CF_API_TOKEN` also needs its name typed, or `--confirm <NAME>` for each one. |
| `--confirm <NAME>` | Confirms one change that needs a typed name. You can give it more than once. |
| `--skip-deploy` | Does not deploy |
| `CLCK_ADMIN_TOKEN` (variable) | The admin token, without the question |

## 1. Get the code

```sh
git clone https://github.com/coywolf-llc/clck.git
cd clck
npm install
```

## 2. Sign in to Cloudflare

```sh
npx wrangler login
```

A browser window opens. Approve the access.

Make sure that you are in the correct account:

```sh
npx wrangler whoami
```

## 3. Create the database

```sh
npx wrangler d1 create clck
```

The command shows a `database_id`. Copy it.

## 4. Edit `wrangler.jsonc`

Open `wrangler.jsonc` and change these values:

| Key | Set it to |
|---|---|
| `d1_databases[0].database_id` | The `database_id` from step 3 |
| `vars.PRIMARY_DOMAIN` | Your primary domain, for example `links.example.com` |
| `routes[0].pattern` | Your primary domain |
| `vars.CF_ACCOUNT_ID` | Optional. Your account ID, for the **Cloudflare** screen in the admin. `npx wrangler whoami` shows it. |

These limits have defaults that fit the Workers Free plan. Change them only when you need to:

| Key | Default | Use |
|---|---|---|
| `vars.D1_WRITE_BUDGET` | `90000` | Rows that this install may write to D1 in one UTC day. Clicks, the daily job, and imports stop before it. The D1 limits are for the whole account, so lower this value when other D1 databases in the account write too. A lower budget also lowers the clicks of a day (see [Plan limits](#plan-limits)). `0` means no budget (Workers Paid plan). |
| `vars.MAX_CLICKS_PER_DAY` | `7500` | Clicks recorded in one UTC day. After it, redirects still work, but clicks are not recorded until 00:00 UTC. With a budget, the app never records more clicks than the budget pays for: `D1_WRITE_BUDGET` minus 5,000, minus the share of link password checks (1/40 of the rest), divided by 11. `0` means no limit of its own (Workers Paid plan). |
| `vars.STORAGE_GUARD_MB` | `400` | Database size in MB. Above it, the daily job shows a warning in the admin and deletes the oldest raw clicks that are already in the daily totals, never the last 7 days. If that is not enough, it deletes the oldest breakdown rows (referrer, country, device, browser, OS). Link and domain totals are never deleted. `0` turns it off. The Free plan allows 500 MB. |

Each value is a whole number. Any other value means the default. `npm run deploy` warns about a value that is not valid. A var that is missing from `wrangler.jsonc` also has its default.

This switch has a default too:

| Key | Default | Use |
|---|---|---|
| `vars.LINK_HEALTH` | `on` | `on`: the [checks run](#the-checks-run) sends a `GET` request to the destinations of your links, a few each day, to find broken links. `off`: the app sends no request to a link destination at all. Only `off` turns it off. Any other value means `on`. To turn it off: `npm run cf -- vars set LINK_HEALTH off`. |

On the Workers Paid plan, turn these limits off. See [Workers Paid plan](#workers-paid-plan).

Commit the file when you are done, so that a later update (`git pull`) can merge with your settings. The file has no secrets:

```sh
git commit -am "My settings"
```

Do not change `observability.enabled`. It is `false` so that Cloudflare does not keep request logs. Request logs can contain IP addresses.

## 5. Add the secrets

Set the required secrets. Each command asks for the value.

```sh
npx wrangler secret put SETUP_TOKEN
npx wrangler secret put SESSION_SECRET
npx wrangler secret put ENCRYPTION_KEY
```

| Secret | Required | Value |
|---|---|---|
| `SETUP_TOKEN` | Yes | A long random string of at least 16 characters. You use it one time to make the owner account. A shorter token is refused. |
| `SESSION_SECRET` | Yes | A long random string. It signs sign-in sessions. |
| `ENCRYPTION_KEY` | Yes | A long random string. It encrypts authenticator secrets and stored tokens. If you lose it, each user must set up their authenticator app again. |
| `FATHOM_API_TOKEN` | No | A Fathom API token with **Read some sites** access to the sites of your domains. It enables the Fathom numbers in the reports. See [Fathom](#fathom). |
| `SAFE_BROWSING_API_KEY` | No | A Google Safe Browsing API key, for non-commercial installs only. It checks link destinations. See [Safe Browsing](#safe-browsing) before you set it. |
| `CF_API_TOKEN` | No | The admin token for the **Cloudflare** screen. See [The admin token](#the-admin-token-stored-in-the-worker-as-cf_api_token). Never the setup token. |

To make a random string:

```sh
openssl rand -base64 32
```

Keep `SETUP_TOKEN` until step 8. Do not put secrets in `wrangler.jsonc` or in Git.

## 6. Build and deploy

```sh
npm run deploy
```

This command:

1. Checks `wrangler.jsonc`. In a build of [Deploy from GitHub](#deploy-from-github), it first writes the build variables into the build's copy of the file. It stops with a message if `database_id` is still the placeholder, if `observability.enabled` is not `false`, if `compatibility_flags` does not have `global_fetch_strictly_public`, or if one of the two Cron Triggers is missing (see [Update](#update)).
2. Keeps your custom domains. `wrangler deploy` detaches every custom domain of the Worker that is not in `routes`. So when `CLOUDFLARE_API_TOKEN` is set, the deploy first adds the Worker's attached custom domains to `routes` and says what it added. Without the token, it skips this check.
3. Builds the admin interface.
4. Applies the database migrations to the remote D1 database.
5. Deploys the Worker, and gives the new version a tag with the number of its last migration, for example `clck-schema-0018` (see [Roll back](#roll-back)).
6. Attaches the domains in `routes` to the Worker. Cloudflare issues the TLS certificate automatically.

The certificate can take a few minutes.

## After the deploy

If you used the Deploy button, do these steps first:

1. In the Cloudflare dashboard, go to **Workers & Pages** and open the Worker.
2. Go to **Settings** > **Variables and Secrets**. Make sure that `SETUP_TOKEN`, `SESSION_SECRET`, and `ENCRYPTION_KEY` have values.
3. Go to **Settings** > **Variables and Secrets**. Set `PRIMARY_DOMAIN` to your primary domain.
4. Go to **Settings** > **Domains & Routes**. Add your primary domain as a **Custom domain**.
5. In the cloned repository, set the same domain in `wrangler.jsonc` (`vars.PRIMARY_DOMAIN` and `routes`). If you do not, the next build deletes the values. Or keep your settings in build variables, as in [Deploy from GitHub](#deploy-from-github).

## 7. Make the owner account

1. Go to `https://<primary-domain>/admin/setup`.
2. Type the `SETUP_TOKEN`.
3. Type your email address.
4. Add a passkey.
5. Save the recovery codes in a safe place.

The setup page closes after the owner account exists.

## Sign-in methods

Each user signs in at `https://<primary-domain>/login`. There are three methods:

| Method | What you need | Notes |
|---|---|---|
| Passkey | A passkey for the primary domain | The main method. A passkey is enough by itself. |
| Email and password | A password and an authenticator app | After the password, type a code from the authenticator app or a recovery code. |
| Email and a recovery code | One unused recovery code | For when you lost your passkey. Select **Lost your passkey? Use a recovery code**. Each code works one time. Then add a new passkey in **Account**. |

To set up more methods, go to **Account** in the admin:

- Add more passkeys, for example one on your phone and one on your computer. You always keep at least one passkey. To remove your last passkey, add another passkey first.
- Set up an authenticator app. Then you can set a password. A password needs at least 12 characters.
- Make new recovery codes. Each code works one time. New codes replace the old ones.

To add a passkey, set a password, remove a method, or make new recovery codes, you must have signed in in the last 15 minutes.

After 5 wrong passwords or codes, password sign-in and recovery-code sign-in are locked for 15 minutes. Passkey sign-in is never locked. The lock does not use IP addresses. To also limit the number of sign-in requests from one address, see [Limit sign-in requests](#limit-sign-in-requests-optional).

"Trust this browser" skips the code step in that browser for 30 days. You can remove trusted browsers in **Account**. Sign-out does not remove the trust.

When you set or remove a password, or remove the authenticator app, no browser stays trusted and you are signed out in all other browsers. When you remove a passkey, you are signed out in all other browsers.

## Limit sign-in requests (optional)

The app locks an account after 5 failed attempts. It does not limit requests by IP address, because it never stores IP addresses. Cloudflare can do that before a request reaches the app. One rate-limiting rule covers the sign-in and setup calls. The Free plan allows one rate-limiting rule for each domain.

To add the rule automatically, use `npm run setup`, or **Cloudflare** > **Sign-in rate limit** in the admin. The rule is named `CLCK: sign-in rate limit`. It uses values that every plan allows: 10 requests in 10 seconds for each address, then a block for 10 seconds. To add the rule by hand:

1. In the Cloudflare dashboard, select the zone of your primary domain.
2. Go to **Security** > **Security rules** and select **Create rule** > **Rate limiting rules**. In the older dashboard, this is **Security** > **WAF** > **Rate limiting rules**.
3. Type a name, for example `CLCK sign-in`.
4. Select **Edit expression** and paste this expression. Replace `links.example.com` with your primary domain:

   ```txt
   (http.host eq "links.example.com" and http.request.method eq "POST" and (starts_with(http.request.uri.path, "/admin/api/auth/") or starts_with(http.request.uri.path, "/admin/api/setup/")))
   ```

5. For **With the same characteristics**, keep **IP**.
6. Set the limit to 20 requests in 1 minute. If your plan offers only a period of 10 seconds, use 10 requests in 10 seconds.
7. For the action, select **Block**. Select the longest duration that your plan offers.
8. Select **Deploy**.

If your plan does not offer a field of the expression, remove that part. The two paths are the important part.

The rule matches `POST` requests to `/admin/api/auth/*` and `/admin/api/setup/*` only. These are the calls that check a passkey, a password, a code, a recovery code, an invite link, or the setup token. The `/login` page itself only loads the sign-in screen. Cloudflare counts the requests. The app still stores no IP address.

**Links with a password.** The password form of a link (see [Link rules](#link-rules)) sends a `POST` request to the short link. The app locks the form of a link (and of every link of its group with the same password) for 15 minutes after 5 wrong passwords, for every visitor, because it has no address to tell visitors apart. A rate-limiting rule by address on a short domain slows down one guesser before the lock. To add one, follow the steps above in the zone of the short domain, with a name that does not start with `CLCK:`, and this expression. Replace `clck.io` with your short domain:

```txt
(http.host eq "clck.io" and http.request.method eq "POST" and not starts_with(http.request.uri.path, "/admin/") and not starts_with(http.request.uri.path, "/api/") and http.request.uri.path ne "/yourls-api.php")
```

It matches the `POST` requests to short links, and not the admin, the REST API, or the YOURLS-compatible API. Use 10 requests in 1 minute, or 10 in 10 seconds. The Free plan allows one rate-limiting rule for each zone, so in the zone of the primary domain the sign-in rule may be the only one.

## 8. Remove the setup token

```sh
npx wrangler secret delete SETUP_TOKEN
```

With the setup token in your shell, this also works:

```sh
npm run cf -- secrets delete SETUP_TOKEN
```

## 9. Test

1. Sign in at `https://<primary-domain>/login`.
2. In **Links**, select **New link**. Type a destination. Under **UTM parameters**, keep **None**, or choose **From template** or **Manual**. With a template or manual values, you can also select channels under **Also make one link for each channel**. **Links to create** lists every link, and the button counts them. Select **Create link** (or, for example, **Create 3 links** with two channels).
3. Open the short link in a private browser window. Make sure that it redirects.
4. Make sure that the click shows in the report. In **Links**, select the slug of the link. The click is in **Clicks per day**, on today's date (UTC). It shows at once. If the report was open before the click, reload the page.

   Use a private window or another browser for step 3. The app does not count your own clicks while you are signed in to the admin (on the primary domain only). It does not count a request from `curl` either: that is a bot click.

## 10. Set the root of each domain

The root is the domain without a path, for example `https://example.com/`. Each domain has its own root setting.

1. In the admin, go to **Domains and API**.
2. Select **Settings** for the domain.
3. In **Root of the domain**, select one option:

| Option | Result |
|---|---|
| Redirect to a URL | Sends visitors to the URL that you type. You select 301 (permanent) or 302 (temporary). The URL starts with `http://` or `https://` and has no user name and no password before the host. |
| Link-in-bio page | Shows the link-in-bio page of the domain. You can select it only when the domain has a published page. |
| Not found (404) | Shows the 404 page. This is the default. |

4. Select **Save settings**.

Example: redirect `clck.io` to `https://get.clck.io/` and `coywolf.io` to `https://coywolf.com/`.

Use 302 until you are sure about the target. Browsers keep 301 redirects in their cache.

### Link-in-bio page

Each domain can have one link-in-bio page: a title, a short text, and up to 50 links. A link is a short link of the same domain or a URL that starts with `http://` or `https://`. The page is text only: no images, no colors, and no HTML.

1. In the admin, select the domain in the sidebar, then go to **Link-in-bio page**.
2. Type a title and, if you want, a short text.
3. Add the links: **Add a short link** finds a short link of the domain by the start of its slug, and **Add a URL** adds a link to another site. Give each link a label. **Move up** and **Move down** set the order.
4. Check the **Preview**, select **Published**, then select **Save page**.
5. The owner sets the root of the domain to **Link-in-bio page** (see the steps above).

Editors can change the page. Viewers can see it. Only the owner sets the root of the domain, and only to a published page.

What the page does:

- A short link on the page goes to `https://<domain>/<slug>`, so its clicks are counted like every click, with the page as the referrer. A URL goes straight to its site.
- A short link that is deleted, expired, at its click limit, or flagged by Safe Browsing is left out of the page until it works again.
- The page counts no views and sets no cookie. Search engines may index it. Browsers may keep it for 60 seconds, so a change can take up to a minute to show.
- The page has no script and loads nothing from another host.
- With a Safe Browsing key, each new or changed URL on the page is checked when you save it. A URL that the page already has is not checked again when it was checked before. A URL that was saved while no key was set is checked by the first save after you set the key: save the page one time then. With the Free plan values, one save checks at most 20 URLs. A save with more than 20 new or changed URLs is refused (`400`, `too_many_urls`): add at most 20 URLs, save, and add the others. A page with more than 20 URLs from before the key checks 20 of them with each save. With `D1_WRITE_BUDGET=0` there is no such limit. A URL that Google lists is refused. When Google does not answer, nothing is saved: try again in a minute. URLs that you saved before you set the key stay unchecked until you change them. On the Workers Free plan, add many URLs over a few saves: a save that checks 50 new URLs took about 5 ms of CPU time on a laptop (up to 10 ms with long hosts and paths), and Cloudflare can refuse a request over 10 ms. Then the save fails and you can try again with fewer new URLs.
- While the page is the root of the domain, you cannot unpublish or delete it. Change the root first.
- Each save is counted in the daily write budget: up to 204 rows for a page with 50 links.

## Reserved paths

These paths are used by the app on every domain. You cannot use them as slugs.

| Path | Use |
|---|---|
| `/` | The root setting of the domain |
| `/login` | Sign-in page. It redirects to `/admin` after sign-in. |
| `/admin` and `/admin/*` | Admin interface, including its files in `/admin/assets/*` and `/admin/workers/*` |
| `/api/*` | API for the domain |
| `/yourls-api.php` | YOURLS-compatible API |
| `/_health` | Health check. It returns `200`. |
| `/robots.txt` | Tells search engines not to crawl `/admin`, `/login`, `/api`, and `/yourls-api.php` |
| `/favicon.ico` | Returns `404` |
| `/.well-known/*` | For the metadata of apps that connect with OAuth. Every other path under it returns `404`. |

The admin and the sign-in page work only on the primary domain. On other domains, `/login` and `/admin` redirect to the same path on the primary domain.

Reserved paths are not case-sensitive. `/Admin` is also reserved. A request for `/Admin` redirects to `/admin`.

## Add more domains

Each domain must use Cloudflare DNS in the same account.

**Method A: with the setup token (recommended)**

1. Put the setup token in your shell. See [Run setup](#run-setup).
2. Attach the domain:

   ```sh
   npm run cf -- domains add example.net
   ```

   The command finds the zone, lists DNS records that block a custom domain and asks before it deletes them, attaches the domain to the Worker, and adds it to `routes` in `wrangler.jsonc`. Commit the file.

   Before it deletes DNS records, the command saves the full records to `.clck-dns-backup-<host>-<time>.json` in the project folder and prints the path. If the attach then fails, the command makes the records again from the backup and says so. Git ignores these files. Delete a backup file when you no longer need it.
3. In the admin, go to **Domains and API**. Add the domain. With the admin token, **Add a custom domain** shows the four checks first: zone found, no blocking DNS record, attached to the CLCK Worker, and TLS certificate issued.
4. Set the root of the domain. See [Set the root of each domain](#10-set-the-root-of-each-domain).

To detach a domain: `npm run cf -- domains remove example.net`. To remove a domain from CLCK, go to **Domains and API**, select **Settings** for the domain, and select **Remove domain**. You can remove a domain only if it never had links. You type the domain name to confirm. The app approvals (OAuth) of the domain end first, counted in the day's write budget.

**Method B: in `wrangler.jsonc`**

1. Add a route for each domain:

   ```jsonc
   "routes": [
     { "pattern": "links.example.com", "custom_domain": true },
     { "pattern": "example.net", "custom_domain": true }
   ]
   ```

2. Run `npm run deploy`.
3. In the admin, go to **Domains and API**. In **Add a domain**, type the domain and select **Add domain**.
4. Set the root of the domain. See [Set the root of each domain](#10-set-the-root-of-each-domain).

The admin does not attach domains itself. Attaching a custom domain needs **Workers Scripts > Edit**, and the admin token must never have it. See [The admin token](#the-admin-token-stored-in-the-worker-as-cf_api_token).

`wrangler deploy` detaches every custom domain that is not in `routes`. `npm run deploy` adds the Worker's attached custom domains to `routes` first, when `CLOUDFLARE_API_TOKEN` is set. So deploy with `npm run deploy`, not `npx wrangler deploy`.

Without `CLOUDFLARE_API_TOKEN` (for example after `npx wrangler login`), `npm run deploy` cannot do this check. It prints a WARNING and continues. Before such a deploy, make sure that every custom domain of the Worker is in `routes`.

## Invite users

The owner can give other people access to the admin. Each user has a role on each domain:

| Role | What the user can do on the domain |
|---|---|
| Viewer | See the links, the reports, the CSV exports, the report views for PDF, and the UTM templates and channels. |
| Editor | Also make, change, and delete links, UTM templates, and channels. |
| No access | Nothing. The domain does not show for the user. A new domain has no members. |

Only the owner manages domains, API tokens, domain settings, users and invites, imports, and the **Cloudflare** screen. Every user manages their own passkeys, password, recovery codes, sessions, and the setting **Ask before links are deleted** in **Account**. There is one owner. An invite cannot make another owner.

An invite is a link for one email address:

- It works one time and ends after 7 days.
- It works only for an email address that has no account. Your own address does not work.
- A new invite for the same address ends the old link.
- CLCK sends no email. You send the link yourself, for example in a chat message.
- The link has the form `https://<primary-domain>/admin/invite#<token>`. Browsers never send the part after `#` to a server. CLCK stores only a hash of the token, so it cannot show the link again. If you lose the link, make a new invite.
- The invited person opens the link on the primary domain, adds a passkey, and saves 10 recovery codes. Then they are signed in.

To invite a user:

1. In the admin, go to **Users**. Only the owner sees this item.
2. In **Invite a user**, type the email address of the person.
3. For each domain, choose **No access**, **Viewer**, or **Editor**. Choose a role on at least one domain.
4. Select **Make invite link**.
5. Select **Copy link**, and send the link to the person yourself. The screen says: "Send this link yourself. CLCK sends no email. It works one time and ends in 7 days." The link shows only this one time.

The person opens the link, selects **Add a passkey and make the account**, and saves the recovery codes. If the link was used, revoked, or is more than 7 days old, the screen says "This invite link does not work".

In **Users**:

- **Open invites** lists the invites that were not used. Select **Revoke** to end a link. The screen asks first.
- **Change roles** sets the role of a user on each domain. **No access** hides the domain from the user.
- **Remove user** asks you to type the user's email address.
- Your own row (the owner) has no role controls and no remove button.

**Domains and API** shows the number of members of each domain, you included.

To make an invite, change roles, or remove a user, you must have signed in in the last 15 minutes. A role change applies to the user's next request. When you remove a user, their sessions end at once, and their passkeys and roles are deleted. Their links stay. A user's app approvals (OAuth) end with the user, and a role that you remove ends the user's app approvals for that domain, in the same step. When you give the role back later, the old approvals do not come back: the user approves each app again. A change from editor to viewer, or back, keeps the approvals, with what the role allows. These steps count in the day's write budget: when the budget has no room, the change is refused (`429`) and nothing changes. A domain with more than 100 app approvals takes a few requests, and the admin sends them for you.

An invite gives a role on at least one domain. When you remove a domain from CLCK, an open invite for only that domain is revoked, and the audit log gets a row for it. Make a new invite for another domain.

The daily job deletes an invite 30 days after its 7 days are over, also when it was used or revoked earlier. The audit log keeps a row for each invite and each change, with the email address. It never stores the link.

## Manage Cloudflare from the admin (optional)

With the admin token in `CF_API_TOKEN`, the owner sees a **Cloudflare** screen in the admin:

| Part | What it does |
|---|---|
| Connection | The account, the Worker, and the token's missing permissions. A red warning lists the permissions that the token must not have, or the error of the token check. Then the screen makes no changes. An error also shows when `WORKER_NAME` is not the name of the Worker. |
| Worker | Read only: the deployed version, recent versions, secret names (never values), missing secrets, and the variables. Next to each item is the command that changes it. |
| Edge security | For each zone that holds a CLCK domain: Always Use HTTPS, minimum TLS 1.2, and HSTS for 30 days without subdomains and without preload. You choose which to change. |
| Security level and Browser Integrity Check | Zone settings. A higher security level can block API clients. |
| Custom rules (WAF) and cache rules | Lists every rule of the zone. Only rules that CLCK made (their name starts with `CLCK:`) can change. Rules of other sites in the zone are read only. |
| Sign-in rate limit | Adds or updates the rule from [Limit sign-in requests](#limit-sign-in-requests-optional). |
| Purge the cache | For one CLCK domain. Link redirects are not cached at the edge, so you rarely need it. |

Every change needs a confirm. These changes also need you to type the name: applying the edge security baseline, changing the security level, turning Browser Integrity Check off, deleting a rule, and purging. A change needs a sign-in in the last 15 minutes.

On the primary domain, a custom rule that blocks or challenges cannot cover `/admin`, `/admin/api`, or `/login`. Such a rule could lock you out of the admin. An empty path covers every path, so it is refused too. A skip rule is allowed.

While **Apps (OAuth)** is on, a custom rule that blocks or challenges and covers a path that apps call gets a warning in its confirm: `/api/oauth/*` on the primary domain, and `/api/mcp` and `/.well-known/*` on every domain. Apps and AI tools call these paths from their own servers, so such a rule can stop every connected app of the domain. The rule is not refused: select **Save the rule anyway** if you mean it, for example to let only the addresses of one client through. See [Apps (OAuth)](#apps-oauth).

When you edit a rule or update the sign-in rate limit, the rule stays on or off as it was.

The audit log records each change before the admin sends it to Cloudflare, with the name of what changed, never a value or a token. If Cloudflare refuses the change, a second row records the failure.

If Cloudflare refuses a change because the token is missing a permission, the screen names the permission from the [admin token table](#the-admin-token-stored-in-the-worker-as-cf_api_token). Add only permissions from that table.

## Change secrets, variables, and versions

The admin never changes the Worker's code, secrets, or variables. Run these commands on your computer, with the setup token in `CLOUDFLARE_API_TOKEN`:

| Command | Result |
|---|---|
| `npm run cf -- secrets list` | The secret names |
| `npm run cf -- secrets set <NAME>` | Asks for the value (hidden) and sets it. `--random` makes a random value. A random `ENCRYPTION_KEY` or `SETUP_TOKEN` shows one time. |
| `npm run cf -- secrets delete <NAME>` | Deletes a secret. `ENCRYPTION_KEY` and `SESSION_SECRET` cannot be deleted. |
| `npm run cf -- vars list` | The variables in `wrangler.jsonc` |
| `npm run cf -- vars set <NAME> <VALUE>` | Changes `wrangler.jsonc`, then offers to deploy |
| `npm run cf -- versions list` | The Worker's versions |
| `npm run cf -- rollback [<version-id>]` | Rolls back to an earlier version. You type `rollback` first (or add `--confirm rollback`). A version from before the link rules needs a second text. Then Wrangler asks. See [Roll back](#roll-back). |
| `npm run cf -- domains list`, `add`, `remove` | Custom domains. See [Add more domains](#add-more-domains). |
| `npm run cf -- replicas status`, `on`, `off` | Read replicas of the database. `on` and `off` ask first (`--yes` skips the question). See [Read replicas](#read-replicas-optional). |

These changes need you to type the name first (or `--confirm <NAME>` without a terminal):

- `ENCRYPTION_KEY`: a new value makes every authenticator app and every password stop working, link passwords too: set the password of each such link again. Every webhook stops too: its sends end with the code `secret_error`. For each webhook, make a new secret and type its URL again (see [Webhooks](#webhooks)). Visitors of a link with an A/B split can get another variant (see [Targeting and A/B tests](#targeting-and-ab-tests)).
- `SESSION_SECRET`: a new value signs everyone out, ends every "Trust this browser", and ends the cookies of link passwords: visitors type the password of a link again.
- `CF_API_TOKEN`: the Cloudflare screen uses it. The command stores only a token that passes the [admin token check](#the-admin-token-stored-in-the-worker-as-cf_api_token) and that is not your setup token.
- `PRIMARY_DOMAIN`: every passkey stops working, and sign-in moves to the new domain. The new domain must be attached first.
- `rollback`: a rollback also brings back the secrets and variables of that version, for example an older `SESSION_SECRET` or `CF_API_TOKEN`. Check the secrets after a rollback. See [Roll back](#roll-back) for what an older version ignores, and for the texts that a version from before apps or from before the link rules needs.

`--yes` never confirms these changes.

### Roll back

A rollback changes only the Worker: its code, its secrets, and its variables. The database and the Cron Triggers do not go back. So the older code runs on the newer database, and **it ignores every rule of a link that it does not know**. Nothing is deleted. The rules work again after the next `npm run deploy`.

`npm run deploy` marks each version with the number of its last migration, as the version's tag (for example `clck-schema-0018`). `npm run cf -- rollback` reads the mark of the version that it goes back to, before anything changes. Without a version ID, that is the version before the current one, and the command names it.

| The version | What it ignores | What you type |
|---|---|---|
| `clck-schema-0011` or later | Only what later updates added. A version before `clck-schema-0016` has no daily limit for wrong link passwords and no shared lock for the links of a group. A version before `clck-schema-0017` does not check link-in-bio URLs that were saved before you set the Safe Browsing key. A version before `clck-schema-0018` has no Bitly or CSV import and no report views, and its YOURLS import ends an open Bitly or CSV import with its first batch, without a word: finish or stop such an import before you roll back. | `rollback` |
| `clck-schema-0011` to `clck-schema-0019` | Apps: it has no apps, and does not know which links apps made (see below). | `rollback`, then `turn off app holds` |
| Before `clck-schema-0011`, or no mark | All link rules, and apps, see below. | `rollback`, then `turn off link rules`, then `turn off app holds` |

A version from before apps (before `clck-schema-0020`) has no approval screen, no `/api/mcp`, and no app tokens: every app gets `401` until the next `npm run deploy`, and the approvals stay. It does not know `app_hold`, so its checks run sends health requests to the links that apps made, also to a link whose destination a model chose. On such a version, you also cannot remove a user who has an app approval, or a domain that has app approvals: the removal fails until the next `npm run deploy`, and nothing is removed. Before such a rollback, list those links with the setup token in `CLOUDFLARE_API_TOKEN` (the command only reads):

```sh
npx wrangler d1 execute DB --remote --command "SELECT d.hostname, l.slug, l.destination FROM links l JOIN domains d ON d.id = l.domain_id WHERE l.app_hold = 1 AND l.deleted_at IS NULL"
```

Delete each link that you do not trust, or check its destination and save it in the admin. Such a version also lets a link take the slug `.well-known`, which stops working after the next update: do not make one while it runs. The next `npm run deploy` checks for such a link before it changes anything, and stops while one exists (see [Update](#update)).

For such a version, the command shows this list and stops, unless you type the exact text `turn off app holds`. Without a terminal, pass both texts:

```sh
npm run cf -- rollback <version-id> --confirm rollback --confirm "turn off app holds"
```

A version from before the link rules (before `clck-schema-0011`), or a version without a mark, does all of this:

- Links with a password redirect without the password form.
- Expired links, and links at their click limit, redirect again.
- Links with targeting or an A/B test send every visitor to the main destination.
- Links that Safe Browsing flagged redirect without the warning page, and no link is checked.
- The daily job runs twice a day, at 06:17 and 06:47 UTC, because the second Cron Trigger stays and the older code starts the daily job for it. The second run finds little to do.
- The link-in-bio page, link health, and the Fathom numbers stop.

For such a version, the command shows this list and stops, unless you type the exact text `turn off link rules`. Such a version is from before apps too, so the command then shows the list of apps above and asks for `turn off app holds`. Without a terminal, pass the three texts:

```sh
npm run cf -- rollback <version-id> --confirm rollback --confirm "turn off link rules" --confirm "turn off app holds"
```

`--yes` never confirms a rollback, an empty text never does, and no other text does.

A version has no mark when it is from before this rule, or when another command made it: `npm run cf -- secrets set` and `secrets delete` (Cloudflare makes a new version for each secret change), the Cloudflare dashboard, or `npx wrangler deploy`. The command cannot tell what such a version knows, so it asks for both more texts. To go back to a version that you know, pass its version ID from `npm run cf -- versions list`: the versions that `npm run deploy` made have a tag.

A version from before **Your sites** (before `clck-schema-0023`) has no share screen: a share to CLCK opens the admin, and makes no link. On such a version, you also cannot remove a domain that has sites: the removal fails until the next `npm run deploy`, and nothing is removed.

A version from before **Ask before links are deleted** (before `clck-schema-0024`) always asks before links are deleted. The setting of each user stays, and works again after the next `npm run deploy`.

A version from before the installed app (it has no `/admin/sw.js`) also works with the installed app: each screen comes from the network, so the app shows the older admin. The app cannot get a new service worker from such a version, so the **Update** bar does not show until the next `npm run deploy`. Nothing is lost.

After a rollback, deploy the current code again as soon as you can:

```sh
npm run deploy
```

`secrets set` checks the length: `ENCRYPTION_KEY` and `SESSION_SECRET` need at least 32 characters, and `SETUP_TOKEN` needs at least 16. The value that you type is hidden. If your terminal cannot hide it, the command stops. Then pipe the value in through stdin, for example `npm run cf -- secrets set <NAME> --confirm <NAME> < file-with-the-value`. Delete the file after that.

`vars set` checks the value: `UNIQUE_VISITORS` and `LINK_HEALTH` are `on` or `off`, `RAW_CLICK_RETENTION_DAYS` is a whole number of days from 2 to 3650, and `D1_WRITE_BUDGET`, `MAX_CLICKS_PER_DAY`, and `STORAGE_GUARD_MB` are whole numbers (`0` means no limit). It warns when `D1_WRITE_BUDGET` does not pay for `MAX_CLICKS_PER_DAY`, and when it leaves no room for clicks. `npm run deploy` prints the same warnings. A deploy writes the variables from `wrangler.jsonc`, so change them there (or with `vars set`), not in the dashboard. Secrets are not in `wrangler.jsonc`. A deploy keeps them.

Each domain has its own API at `https://<domain>/api/v1`. A token works on one domain only. You make tokens in **Domains and API** > **Settings** for the domain > **API tokens**.

To make a token, you must have signed in in the last 15 minutes. When your sign-in is older, the card says "For your security, sign in again to make this change." Select **Sign in again**. To revoke a token, you do not need a new sign-in. CLCK writes each new token and each revoked token to its audit log (`auth_events`), with the name of the token and its domain, never the token.

**Apps with OAuth.** An app can also get an access token for the API of one domain with OAuth, after a user approves the app on CLCK's approval screen, so nobody copies a token. It is off after an update: the owner turns on **Apps (OAuth)** in the admin and registers or allows each app. The app asks for the resource `https://<domain>/api/v1`. Its token works on that domain and that resource only, with the scopes that the user approved, and only as far as the user's role on the domain allows at the time of each request: an app of a viewer can read links and clicks, and never write. A token for another domain gets `403` (`wrong_domain`), and a token for the AI tools endpoint of the domain gets `403` (`wrong_resource`). A role that goes down narrows the token at once, and a role that is removed ends the user's app approvals for that domain. While OAuth is on, a `401` has `WWW-Authenticate` with `resource_metadata="https://<domain>/.well-known/oauth-protected-resource/api/v1"`, so an app can find where to sign in. A link that an app makes has the user who approved the app as its maker, and the source `api`. An app cannot use an external key that starts with `emdash:` (`400`, `external_key_reserved`): those keys belong to the EmDash integration, which uses an API token. The YOURLS-compatible API takes API tokens only.

App calls have limits, for each user on each domain (all the apps of that user share them) and for the whole install (all users and all apps, with the AI tools endpoint). A call costs units for the rows that it uses in the database: 1 unit for each 1,000 rows that it read, and 1 unit for each 25 rows that it wrote, each rounded up, and at least 1 unit. Reading one link costs 1 unit. A search on a domain with 5,000 links costs 5 or 6 units. A new link with no tags costs 2 units. A change that moves a destination and replaces 20 tags writes about 100 rows, and costs 5 units.

| Limit | Free plan values | Paid plan values (`D1_WRITE_BUDGET=0`) |
|---|---|---|
| Requests of one user on one domain in a minute | 30 | 60 |
| Units of one user on one domain in a UTC day | 300 | 2,000 |
| Units of all app calls of the install in a UTC day | 1,000 | 100,000 |

A call over a limit gets `429` with `Retry-After` (`call_limit` or `install_limit`).

**Heavy calls.** A list with a search or a filter (`q`, `tag`, `source`, `campaign`, `group`, `channel`, `state`, `health`, or `safety`) and every stats request can read many rows. One user on one domain has one such call open at a time, for all the apps of that user and for both the REST API and the AI tools endpoint. With the Free plan values, the whole install has at most 4 open at a time. A second one gets `429` with `Retry-After: 5`: send it again when the first one is done. A list with no filter, and a request for one link, are not held.

**The write budget.** Every row that an app call writes counts in the day's write budget (see [Plan limits](#plan-limits)). A call that can write (`POST`, `PATCH`, `DELETE`) starts only while the budget has room for the largest write of one call, 212 rows. A call that only reads needs room for the 6 rows of its own count. When the room is not there, the call gets `429` (`budget_reached`) with `Retry-After` at 00:00 UTC, so apps never take the last rows of the day from redirects. A call that is refused for any reason writes nothing. A call that is not refused writes 2 rows for its count, 3 more for the first call of an hour, and 2 more when it wrote rows, cost more than 1 unit, or was a heavy call.

A write with an API token has the same write budget, and none of the other limits: see [Plan limits](#plan-limits).

## Link rules

A link can have rules for its redirect. Editors of the domain and the owner set them. Viewers can read them. In the REST API (`POST /links`, `PATCH /links/{id}`, and `POST /links/bulk`) and in the admin API, each rule is a field of the link. In a change, only the fields that you send change, and `null` removes a rule.

| Field | What it does | Limits |
|---|---|---|
| `expires_at` | After this time, the link no longer redirects. Visitors get the not-found behavior of the domain (the 404 page, or a redirect to the root). | An ISO time with a time zone, for example `2027-01-31T23:59:00Z`, at least 1 minute in the future. A time without `Z` or an offset is refused. |
| `max_clicks` | After this many clicks, the link no longer redirects. Visitors get the not-found behavior of the domain. | A whole number from 1 to 1,000,000,000. |
| `password` | Visitors type the password before the redirect. | 12 to 256 characters. Not taken by `POST /links/bulk`. |
| `preview` | Visitors see a page with the destination first, and go on with a link. | `true` or `false`. |
| `path_passthrough` | The rest of the request path goes to the end of the destination's path. | `true` or `false`. |
| `targeting` | Rules by country and device, and an A/B split, each with its own destination. See [Targeting and A/B tests](#targeting-and-ab-tests). | At most 10 rules, 4 variants, and 16 KB. |

The status code of a link can be `301`, `302`, `307`, or `308` in the APIs and in the admin.

In the admin, the link form has these rules in the **Redirect rules** card. You choose the expiry in the time zone of your browser, and the form shows it in UTC and saves it in UTC. **Expires** has one choice: **Never**, **On a date**, or **After a number of clicks**. A link from the API with both a date and a click limit shows both. The password is never shown again after the save: the form says "A password is set", with **Change password** and **Remove password**. The links list shows the rules of each link in words ("Expires Jan 31, 2027", "37 of 100 clicks", "Password protected", "Expired", "Click limit reached"), and its **State** filter lists the active links, the expired links, or the links at their click limit.

A redirect whose final URL has more than 8,192 characters (with the query of the request and the UTM values) gets the not-found behavior of the domain, with or without rules. A link that could never redirect is refused when you save it: when the destination with the UTM values of the link (or the destination of a targeting rule or an A/B variant, or a channel link with its own `utm_source`) has more than 8,192 characters, the save gets `400` (`final_url_too_long`) and nothing is written. Letters that are not ASCII take 3 to 12 characters each in an address, so long UTM values in Chinese, Japanese, or Korean can pass the limit.

**Expiry.** A save that sends the expiry that the link has is no change, also after that time has passed. So you can change the title of an expired link with a form that sends every field.

The 404 page does not suggest a link that is expired or at its click limit.

A browser keeps a `301` or `308` redirect of a link without rules for up to 90 seconds, so it can open the link again without a request to CLCK. A link with an expiry, a click limit, a password, targeting, or a Safe Browsing state other than "no match" sends `Cache-Control: no-store` with every redirect, so a browser asks CLCK each time and every rule applies. When you add a rule to a link without rules, a visitor who opened it in the last 90 seconds can still open it once more without the rule. Use `302` for a link whose rules you plan to add soon.

**Click limit.** The count starts when you set the limit, at 0, also on a link with many clicks. Bot clicks and your own clicks (while you are signed in to the admin) do not count. When you change the limit, for example from 100 to 200, the count stays. When you remove the limit and set a new one, the count starts again at 0. The answer has `counted_clicks`.

- **Small limits are approximate.** The redirect never waits for the count, so it stays fast. Requests at the same moment can pass the limit: a limit of 1 that gets 20 requests in the same 50 ms can redirect all 20. When clicks come one after the other, the limit is exact.
- **Bots and `HEAD` requests do not get the destination.** They are not counted, so a link with a click limit gives them the not-found behavior of the domain. This includes the link previews of chat apps and social sites. A link without a limit redirects them as before.
- **When clicks are stopped, the link stops until 00:00 UTC.** The count is a click write, so it stops with the clicks: at `MAX_CLICKS_PER_DAY`, at the write budget, and every day when `D1_WRITE_BUDGET` leaves no room for a click (see [Plan limits](#plan-limits)). A link with a click limit that cannot count does not redirect: it gets the not-found behavior until 00:00 UTC. Links without a limit still redirect. With the Workers Paid plan values (`D1_WRITE_BUDGET=0` and `MAX_CLICKS_PER_DAY=0`), clicks never stop.
- A click limit does not keep a destination secret. Anyone who opened the link can share the destination.

**Password.** CLCK stores a hash of the password, made with the same rules as an account password (PBKDF2 with a key from `ENCRYPTION_KEY`). No answer, webhook, or log has the password or its hash: a link has `has_password` only. A new password, and a removed password, also clear the lock of the password form. The audit log (`auth_events`) has a `link_password_set` or `link_password_removed` row with the domain and the slug (for example `clck.io/launch`), never the password. A link with channel links gives the same password to each of them. `POST /links/bulk` refuses an item with a password (`400`, `password_in_bulk`): set it on each link with `PATCH /links/{id}`.

What a visitor sees:

- A visitor who opens the link gets a page with one password field (status `401`). The page does not show the title or the destination of the link. A visitor who types the right password gets the page "Password correct", and the browser goes on to the destination. This sets a cookie (`__Host-clck_links`) for the short domain. The cookie lets the browser open the link again for 24 hours (up to 25: the time is rounded up to a full hour) without the password. It holds up to 20 links. It stores nothing about the visitor in CLCK, and the app never logs it.
- A wrong password counts toward a lock. After 5 wrong passwords in a row, the form of the link is locked for 15 minutes, for every visitor. A right password resets the count. The links of a group (a link with its channel links) have one password, so they share one lock: wrong passwords on any of them count together, and the lock closes all of them. A channel link that gets its own password gets its own lock. A visitor who typed the right password before still has the cookie, and the lock does not stop them. In the admin, an editor sees the lock and can clear it with **Unlock now** (`POST /admin/api/domains/{domainId}/links/{id}/unlock`). The audit log gets a `link_lock_cleared` row.
- At most 5 checks of one link (or group) can start in one minute, and fewer after wrong passwords. A right password gives its place back, so many visitors who know the password can come in the same minute. Then the form answers "Too many tries. Try again later." (status `429`) and checks nothing.
- At most 100 checks of one link (or group) in one UTC day can end without the right password (a wrong password, or a check that Cloudflare stops). Then the form answers "Too many tries. Try again later." (status `429`) until 00:00 UTC, also to a visitor with the right password. A right password does not count toward the 100. **Unlock now** in the admin clears this count too. CLCK has no IP address of a visitor, so the lock and this limit are for the link, not for one visitor. Anyone can lock the form of a link for 15 minutes. To limit requests by address, add the Cloudflare rule of [Limit sign-in requests](#limit-sign-in-requests-optional) for your short domains too.
- A check that Cloudflare stops (for example at the CPU limit) is never a wrong password. It counts toward the 5 checks of that minute and the 100 of the day.
- Each check counts 3 rows of the write budget (see [Plan limits](#plan-limits)). Password checks have their own share of each day (2,125 rows, about 708 checks, with the Free plan values), so they never take the rows of clicks. When the checks of the day reach their share, or the rows of the day reach `D1_WRITE_BUDGET` minus the reserve of the admin, where clicks stop too, the form answers "Password checks are paused for today" (status `429`) until 00:00 UTC, and checks nothing. A visitor with the cookie still gets the destination.
- The form only takes a request from its own page (the same origin). A form on another site cannot send a password from a visitor's browser.

A password check is slow on purpose. It took about 6.4 ms of CPU time on a laptop (PBKDF2 at 100,000 iterations, measured in Node.js), and Cloudflare's servers can be 2 to 3 times slower. The Workers Free plan gives a request 10 ms of CPU time, and Cloudflare can stop a request that uses more (error 1102). Then the visitor sees an error and can try again. **We recommend the Workers Paid plan for links with a password.** Checking the cookie on each visit is fast (about 0.01 ms).

A new `SESSION_SECRET` ends every cookie: visitors type the password again. A new `ENCRYPTION_KEY` makes every link password wrong: set each password again (see [Change secrets, variables, and versions](#change-secrets-variables-and-versions)).

**Preview page.** With `preview` on, visitors see a page with the destination first: the host in bold, the full address with the query and the UTM values, and a **Continue** link straight to the destination. The click is counted when the page is shown. Add `~` to the end of the slug to see this page for any link: `https://clck.io/launch~`, or with path passthrough `https://clck.io/gh~/clck/issues`. The page has no script and sets no cookie. A link with a password shows the password form first, then the preview page.

**Path passthrough.** With the destination `https://github.com/coywolf` and the short link `/gh`, a request for `/gh/clck/issues` goes to `https://github.com/coywolf/clck/issues`. The query of the destination stays. A rest of the path with an encoded `/` or `\`, a backslash, a control character (such as `%00`), a part that is `.`, `..`, or only dots and spaces, or an empty part (`//`) gets the not-found behavior, and so does a final URL of more than 8,192 characters. The test also reads each part up to its first `;` (some servers read `..;` as `..`), and the Unicode form that some servers use (`．．` is read as `..`). The rest of the path never changes the host of the destination. Without path passthrough, the rest of the path is ignored.

**Active or not.** Each link in an answer has `active` and `inactive_reason`: `expired`, `limit_reached`, or `null`. `GET /api/v1/links?state=active` lists the links that redirect, `state=expired` the expired links, and `state=limit_reached` the links at their click limit. The admin API takes the same filter.

An error of a rule has the code and the field, for example `{ "error": { "code": "invalid_targeting", "field": "targeting.rules.2.countries", "message": "…" } }`:

| Code | Field |
|---|---|
| `invalid_expiry` | `expires_at` |
| `invalid_max_clicks` | `max_clicks` |
| `invalid_password` | `password` |
| `invalid_targeting` | The place of the problem in `targeting` |
| `password_in_bulk` | `password`, in an item of `POST /links/bulk` |
| `final_url_too_long` | `utm`, the place of a rule or a variant in `targeting`, `destination` (a group change), or `channels` (a channel link) |

## Targeting and A/B tests

A link can send visitors to other destinations by their country and their device, and split them between up to 4 destinations (an A/B test). Editors of the domain and the owner set it in the `targeting` field of a link, in the REST API (`POST /links`, `PATCH /links/{id}`, and `POST /links/bulk`) and in the admin API. `null` removes it. For example:

```json
{
  "rules": [
    { "id": "de", "countries": ["DE", "AT"], "destination": "https://example.com/de" },
    { "id": "app", "devices": ["mobile", "tablet"], "destination": "https://example.com/app" }
  ],
  "split": [
    { "id": "a", "weight": 50, "destination": null },
    { "id": "b", "weight": 50, "destination": "https://example.com/new" }
  ]
}
```

How a request gets its destination:

1. The first rule that matches gives the destination. A rule has countries, devices, or both. With both, both must match. The country comes from Cloudflare (`request.cf.country`), never from the IP address, so a request without a country matches no rule with countries. The device (`desktop`, `mobile`, or `tablet`) comes from the user agent.
2. When no rule matches and the link has a split, the split picks a variant by its weight. The weights are shares of their sum: `1` and `3` send a quarter and three quarters. A variant with `"destination": null` uses the link's own destination.
3. Else the link's own destination.

Limits: at most 10 rules with at most 50 countries each, 2 to 4 variants with a weight from 1 to 100, and 16 KB of JSON. A country is a two-character code as Cloudflare sends it, for example `DE`. Each rule and variant has an ID of 1 to 8 lowercase letters and digits, used one time in the link. Clicks store the ID, so do not give an ID to another rule or variant later: the reports would add up the clicks of both.

In the admin, the **Redirect rules** card of the link form has **Targeting rules** and **A/B split**. The form gives each new rule and variant a new random ID (for example `r7kq` or `v2m9`) and shows it, so an ID is never used again and you can find each one in the reports. **Move up** and **Move down** change the order of the rules: the first rule that matches wins. An empty destination of a variant is the link's own destination.

The other [link rules](#link-rules) apply to every destination of a rule or a variant: path passthrough, the query mode, the UTM values of the link, the expiry, the click limit, and the password (the form comes first). The preview page shows the destination that the request got. The destinations of rules and variants belong to the link: a new destination of a [group](#utm-templates-and-channels), and a permalink change from EmDash, do not change them.

**Who gets which variant.**

- With `UNIQUE_VISITORS` on, a visitor keeps one variant for a UTC day, while the IP address and the browser stay the same. The app picks it with a hash of the IP address, the user agent, the link, the day, and the salt of the day (the one of the unique visitors), with a key from `ENCRYPTION_KEY`, in memory. It stores only the ID of the variant in the click. The salt is deleted after its day, so nobody can later test a stored variant against an address, also with `ENCRYPTION_KEY`. The next day is a new draw, so the variants of two days cannot connect the clicks of one visitor.
- With `UNIQUE_VISITORS` off, for bots, for a request without an address, and on a new day before the first click makes the salt of the day, each request gets a random variant. The app does not read the IP address.
- No cookie is set, and nothing else about the visitor is stored.
- A new `ENCRYPTION_KEY` gives visitors new variants.

**Reports.** Each click stores the rule (`r:<id>`) or the variant (`s:<id>`) that sent it. Link analytics has the clicks of each one, without bot clicks: `variants` in `GET /api/v1/links/{id}/stats` and in the admin, and the CSV file with `report=variants`. A rule or variant that the link no longer has shows with its ID only. A click that no rule matched, on a link without a split, has no variant: it is in the totals only.

**Cost.** The targeting comes with the link row, and the salt of the day for the A/B bucket comes in the same query, so a redirect of a link with targeting reads 3 rows (2 with `UNIQUE_VISITORS` off). Measured on a laptop, the redirect's own code took about 0.04 ms with 16 KB of targeting and a split, and 0.02 ms for a link without targeting. A click that a rule or a variant sent writes 1 more row in the daily totals, so it counts as two clicks toward `MAX_CLICKS_PER_DAY` (see [Plan limits](#plan-limits)). A click that no rule matched counts as one.

## Link health

The [checks run](#the-checks-run) checks the destinations of your links, a few each day, to find broken ones. It is on by default (`vars.LINK_HEALTH` is `on`).

**What is sent.** One `GET` request to the destination, and one to each redirect that it follows. The request has only these headers: `User-Agent: CLCK-LinkCheck/1`, an `Accept` header, and `X-Real-IP` with the fixed address of Cloudflare's Workers (the same as for webhooks). It has no cookie, no `Authorization`, no `Referer`, and not the UTM values of the link, so the check does not count as a campaign visit in the reports of the destination. A cookie that an answer sets is never sent on. The app does not read the body of an answer: it reads only the status and, for a redirect, the `Location` header, which it uses for the next request and never stores. Cloudflare adds `CF-Worker` with the name of the zone of your CLCK domain to each request, so a destination can see that name. If the destination is another link shortener, it can count the check as a click.

**Links of apps.** A link that an app made with an OAuth access token, or whose destination an app changed, is not checked until a person saves it in the admin or selects **Check on the next run**. So an app cannot make the Worker send a request to an address of its choice. The [MCP script](#connect-an-ai-tool-mcp) holds each link that it makes in the same way.

**Hold a link from your own program.** `POST /api/v1/links` and `POST /api/v1/links/bulk` take `"hold": true` for a new link, with any token. The link then waits for a person, as a link of an app does. Send it when a program that reads text from other people, such as an AI tool, chose the destination:

```sh
curl -X POST https://clck.io/api/v1/links \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"destination": "https://example.com/from-a-tool", "hold": true}'
```

Only `true` is taken (`400` for any other value). A change of a link refuses the field (`400`, `field_not_changeable`), and no API request ends a hold: only a person in the admin does.

**A hold ends only for the destination that the person saw.** When an app changes the destination while a person has the link open, the person's save keeps the hold, and **Check on the next run** answers `409` (`destination_changed`) and queues nothing. The admin then shows the link as it is now. Read the destination, then save or select **Check on the next run** again.

**No request from a user's request.** A request to a destination runs only in the checks run, at 06:47 UTC, never in a request of a user or an API client. **Check on the next run** in the admin (`POST /admin/api/domains/{domainId}/links/{id}/check` with `{ "destination": "<the destination that the page shows>" }`, for editors) only puts the link first in the next run. So nobody can make the Worker send a request to a place and at a time of their choice.

**Which URLs are checked.** A destination, and every redirect again, must be `http` or `https` on the default port (80 or 443), with a public DNS name. The app does not request an IP address in any form, a local or internal name (such as `localhost`, `.local`, `.internal`), another port, a URL with a user name or password, or a hostname of this install (a check of your own short link would count a click). Such a link gets the status `unknown` with the reason. At most 5 redirects are followed. Each request has a time limit of 5 seconds, and a link has 15 seconds in all. Deleted and expired links are not checked. The destinations of [targeting rules and A/B variants](#targeting-and-ab-tests) are not checked: only the link's own destination is. Links with the same destination are checked one time in a run.

**The statuses.**

| Status | Meaning |
|---|---|
| (none) | Not checked yet. A new link, and a link whose destination changed, are first in the next run. |
| `ok` | The last answer was `2xx`. |
| `failing` | One failed check: `404`, `410`, `5xx`, no answer (DNS, connection, TLS), the time limit, more than 5 redirects, or a redirect without a usable `Location`. The link is checked again in the next run. |
| `broken` | Two failed checks in a row. The admin shows these links in **Broken destinations**, and `GET /api/v1/links?health=broken` lists them. |
| `unknown` | The answer does not say: `401`, `403`, `405`, `429`, and every other status. Many sites refuse requests that do not come from a browser, and that is not a broken page. Also a destination or a redirect that breaks a URL rule above. |

A link stores only the status, the last HTTP status, the number of redirects, a fixed reason (`network`, `timeout`, `redirects`, `scheme`, `port`, `not_public`, `own_host`, `user_info`, `too_long`, `invalid`), and the time of the check. `GET /api/v1/links/{id}` has them in `health`.

**How long a round takes.** With the Free plan values, a run sends at most 20 requests, so it checks 10 to 20 links a day. Links that were never checked come first, then `failing` links, then the links whose last check is the oldest. 1,300 links take 2 to 4 months for one round, and a link shows as `broken` two runs after it breaks only when it is at the front of the order. With the Paid plan values (`D1_WRITE_BUDGET=0`), a run checks for up to 10 minutes, about 1,000 links or more. Use **Check on the next run** for a link that you want checked soon.

**Turn it off.** Then the app sends no request to a link destination at all:

```sh
npm run cf -- vars set LINK_HEALTH off
```

The stored results stay. To turn it on again, set `on`.

## Safe Browsing

With a Google Safe Browsing API key, the app checks link destinations against Google's lists of unsafe sites: when you make a link, when you change a destination or the targeting, and again over time in the [checks run](#the-checks-run). It is off until you set the key.

**For non-commercial installs only.** Google says: "The Safe Browsing API is for non-commercial use only." An install that a business runs, or that earns money, should not set the key. Google offers Web Risk for commercial use, and this app does not support Web Risk. Decide this for your own install.

**Get a key.**

1. Open the [Google Cloud console](https://console.cloud.google.com/) and select or make a project.
2. In **APIs & Services** > **Library**, open **Safe Browsing API** and select **Enable**.
3. In **APIs & Services** > **Credentials**, select **Create credentials** > **API key**.
4. Edit the key. Under **API restrictions**, select **Restrict key** and choose **Safe Browsing API** only.
5. In the folder of your install, run this command and paste the key when it asks:

   ```sh
   npm run cf -- secrets set SAFE_BROWSING_API_KEY
   ```

To turn the check off again, delete the key: `npm run cf -- secrets delete SAFE_BROWSING_API_KEY`. The stored results stay, but no link gets a Safe Browsing page and no request is sent.

**What is sent.** The app uses Safe Browsing v5 `hashes.search`. It never sends a URL. For each destination, it makes the canonical form of the URL by Google's rules (without a user name, a password, and a port), then up to 30 host and path expressions (for `https://a.example.com/x/y?q=1`, for example `a.example.com/x/y?q=1`, `a.example.com/`, and `example.com/x/`), and sends only the first 4 bytes of the SHA-256 hash of each one. The key goes in the `X-Goog-Api-Key` header, never in the URL. The request has a fixed user agent (`CLCK-SafeBrowsing/1`) and the fixed address of Cloudflare's Workers in `X-Real-IP`, and no value of a visitor or a user: no IP address, no cookie, no referrer. Google answers with the full hashes that start with those prefixes, and the app compares them in the Worker.

**What Google can learn.** One expression of each URL is the host alone (`example.com/`). Google can hash the names of hosts that it knows and compare the first 4 bytes. So **Google can infer the host of most destinations** from the prefixes. It cannot read the path or the query from a prefix.

**What is checked.** The destination of a link and the destination of each [targeting rule and A/B variant](#targeting-and-ab-tests). A link is flagged when one of them matches. Channel links share the result of their main link.

| When | What happens |
|---|---|
| You make one link (admin, `POST /api/v1/links`, YOURLS `shorturl`), or change a destination or the targeting | One request before the save. A match refuses the save with `422` (`unsafe_destination`, with the field and the threat type), for every role. No match: the link is saved as `ok`. When the check fails (Google does not answer in 2 seconds, an error, or a refused key), the save goes on and the link is `pending`. But a change of a link that is flagged (or of a group with a flagged link, for a new destination) is refused with `503` (`safety_unavailable`, `Retry-After: 60`) and nothing is saved: a failed check never ends a flag. Try again when Google answers. |
| Bulk create (`POST /api/v1/links/bulk`) | With the Paid plan values (`D1_WRITE_BUDGET=0`), the same check in the request, for every link. One match refuses the whole request. With the Free plan values, the links are saved as `pending` without a request (100 links can need 3,000 hashes, too much CPU time for one request there), and the checks run checks them. |
| An import (YOURLS, Bitly, or CSV) | No check in the request. Imported links have no result, and they redirect before their check. The checks run checks them over time. The dry run of a Bitly or CSV import shows how many days that takes. |
| The checks run, each day at 06:47 UTC | `flagged` links first, the oldest check first (so each run checks them again, see below), with at most half of the run. Then `pending` links, then links without a result (imported, made without a key, or queued with **Check on the next run**), then the links whose last check is the oldest. A destination that turns bad later is found this way, and a flag that Google removed is cleared. |

With the Free plan values, a run computes at most 40 hashes, so it checks about 4 to 10 links a day (a link with one destination needs 4 to 10 hashes in most cases, and 30 at most). Flagged links use at most half of the hashes of a run, so the other links are always checked too. A link that needs more hashes than a run has (a link with several targeting rules or A/B variants can need up to 450) is not skipped for good: it waits until it is the first link of a run, and that run checks it, and then little else. One such link is checked in a run. On the Free plan, Cloudflare can end a run with such a link at the CPU limit (see [The checks run](#the-checks-run)). So after a run that did not end, no link is checked past the hashes of the run: such a link is left out with the step code `share`, the links behind it are checked, and it is tried again when the run has its full hashes again (after two runs that end). When `share` stays for a link, use fewer destinations in it, or the Paid plan. The share is small because the run must fit in 10 ms of CPU time (see [Plan limits](#plan-limits)). With the Paid plan values, a run checks for up to 10 minutes. An install on the Free plan that makes more than a few links a day with bulk create should not set the key, or should use the Paid plan: one bulk request of 100 links takes 10 to 25 days of runs, and links that wait for more than 24 hours get a page (below).

**The results.** `GET /api/v1/links/{id}` has them in `safety`:

| Status | Meaning |
|---|---|
| (none) | Never checked: made without a key, or imported. The link redirects as before. |
| `pending` | Made or changed while a key was set, and not checked yet. |
| `ok` | No match at the time of the check. This does not mean that the destination is safe. |
| `flagged` | A match. `threat` names the threat type: `MALWARE`, `SOCIAL_ENGINEERING`, `UNWANTED_SOFTWARE`, or `POTENTIALLY_HARMFUL_APPLICATION`. `valid_until` is the time until which Google allows the app to show the match as a warning (below). |

**What a visitor sees.** Only while the key is set:

- A **flagged** link does not redirect. It shows a page "This link may be unsafe", the threat ("Google Safe Browsing lists the destination as suspected malware."), the line "Advisory provided by Google" with a link to Google's advisory, a link to learn more about the threat, the destination as text, and **Continue anyway**.
- **Google allows a warning only while its answer is valid.** Each answer of Google has a cache duration, and Google's rules say that a warning may be shown only until that time after the check. The app stores that time with the match (`valid_until`, at most one day after the check). After it, a flagged link still does not redirect: it shows a neutral page, "This link was not checked recently.", with the destination and **Continue**, and no word of Google or of a threat. The next checks run checks flagged links first: a match shows the warning again, and no match clears the flag. How long an answer is valid is Google's choice, and it can be a few minutes, so most visitors of a flagged link may see the neutral page.
- A link that is **`pending` for more than 24 hours** shows "This link was not checked yet." with the destination and **Continue**. So a destination that nobody checked is not opened without a word. This happens when Google did not answer for a day, when the checks run did not run, or when more links wait than a run checks.
- A link without a result (made before the key was set, or imported) redirects as before.

These pages record the click, as the redirect does, and have the headers of the preview page (no script, `no-store`, `noindex`).

**It can be wrong.** The check can miss a bad page, and it can flag a good one. A false match stops the direct redirect of a working link until Google clears it and the checks run checks the link again (use **Check on the next run** to put it first). The page still lets a visitor go on. The admin never says that a destination is safe: it says "Safe Browsing: no match". If your install tells its users that it protects them, Google asks you to tell them that the protection is not perfect.

**Check on the next run** (`POST /admin/api/domains/{domainId}/links/{id}/check`, for editors) puts the link first in the next run for Safe Browsing too. It sends no request. A `pending` link keeps its time, so the 24 hours still count.

## Fathom

With a Fathom API token, the app reads the visits and the conversions of your campaigns from [Fathom Analytics](https://usefathom.com) once a day, and shows them next to your clicks. It is off until you set the token. The app only reads from Fathom: it never sends click data, a slug, a link, or an IP address to Fathom.

**Make the token.** Use a token that can only read the sites of your domains:

1. Open [app.usefathom.com/api](https://app.usefathom.com/api) and select **Add new**.
2. Give the token a name, for example `CLCK`.
3. For the access, choose **Read some sites**, and tick only the Fathom sites that your links send visitors to. Never choose **Full access** or **Manage some sites**: the app has no code that changes anything in Fathom, so it never needs them.
4. Select **Create key**, and copy the token. Fathom shows it one time.
5. In the folder of your install, run this command and paste the token when it asks:

   ```sh
   npm run cf -- secrets set FATHOM_API_TOKEN
   ```

To turn it off again, delete the token: `npm run cf -- secrets delete FATHOM_API_TOKEN`. The stored numbers stay. To delete them too, clear the site of each domain first (below).

**Connect a domain to its Fathom site.** Each domain has its own Fathom site and, if you want conversions, one event that counts as a conversion (for example `Newsletter signup`). Only the owner sets them:

1. In the admin, go to **Domains and API**, and choose the domain with **Settings**.
2. In the card **Fathom for** your domain, select **Connect a Fathom site** (or **Change Fathom site**).
3. The admin reads your sites from Fathom. Choose the site. A **Read some sites** token cannot list the sites of the account (Fathom allows that only with **Read all sites** or **Full access**), so then type the site ID: the same text as in the tracking code of the site, for example `CDBUGS`. It has 1 to 32 letters and digits, and nothing else is accepted.
4. Choose the conversion event from the events of the site, or type its name as Fathom shows it (at most 100 characters). **None: visits only** reads visits only. **Read the events of this site** reads the list again, and shows that the token can read the site.
5. Select **Save Fathom site**.

- Each list is one call to Fathom, so the admin reads them only when you open the form.
- A new site, or none, deletes the stored Fathom numbers of the domain, because they belong to the old site. The admin asks first. The change writes an audit row first. Its rows count in the write budget: when they do not fit today, the change gets `429` and nothing changes.
- A new event keeps the stored numbers, and the next run reads the last 31 days again with the new event. Older days keep the conversions of the old event.
- The admin API has the same: `PATCH /admin/api/domains/{domainId}` with `fathomSiteId` and `fathomEvent` (`null` removes one), `GET /admin/api/fathom/sites`, and `GET /admin/api/fathom/sites/{siteId}/events`. Owner only.

**What is asked for.** The [checks run](#the-checks-run) reads Fathom each day at 06:47 UTC, before its other steps. For each domain with a site, it asks Fathom's aggregation API (`GET https://api.usefathom.com/v1/aggregations`) for the visits of the days that it does not have, grouped by day, `utm_campaign`, and `utm_source`, in UTC, and, with an event, for the conversions of that event in the same way. The request has the site ID, the event name, the dates, and these fields, and nothing else. The token goes in the `Authorization` header, never in the URL. The request has a fixed user agent (`CLCK-Fathom/1`) and the fixed address of Cloudflare's Workers in `X-Real-IP`, and no value of a visitor or a user.

- Yesterday comes first, for every domain, with the domain that is the most behind first. On a normal day that is one call for each domain (two with an event). Then, with the calls that are left, the run reads older days, back to 31 days ago. A day is read only after it has ended in UTC, so never today.
- The older days have their own share of the answers that a run reads (32 KB with the Free plan values), so a long answer for yesterday does not stop them. When the answer for the older days is too long, the run asks again for half of the days, the newest ones, down to one day, and it keeps that number of days for the next calls (`span` in the state of the domain). So a domain with many campaigns gets its older days a few at a time, over several runs. Each try is one call, and with the Free plan values a run stops the older days after two answers that were too long (10 with the Paid plan values) and goes on in the next run.
- With the Free plan values (`D1_WRITE_BUDGET` is not `0`), a run makes at most 6 calls to Fathom: yesterday of 3 domains with an event, or of 6 without one. A domain that has to wait reads its missing days in one call on a later day, so with more domains the numbers of some domains are a few days behind. With the Paid plan values, a run makes at most 200 calls, because Fathom allows 600 calls an hour for the whole account.
- Fathom answers with at most 1,000 rows for a call. When an answer has 1,000 rows, its oldest day may be missing rows, so that day is not stored and a later call reads it again. When one day alone has more than 1,000 rows, that day is stored as it is, with the code `capped`.
- Fathom counts each API call as one pageview of your account: about 30 a month for a domain, 60 with an event, and a few more while it reads older days. The site and event lists of the admin are one call each.

**What is stored.** A visitor can open your site with any `utm_campaign` and `utm_source` in the address, so the app stores only what your links can use:

- Only the campaigns that a link of the domain has in `utm_campaign`.
- For each campaign, only the sources that a link of the domain has together with that campaign, and the visits without a source. All other sources of a campaign and day are added up in one row with the source `(other)`.
- Campaigns and sources are made lowercase and cut to 100 characters first. A link whose campaign is longer than 100 characters gets no Fathom numbers.
- Numbers are kept for 25 months. The checks run deletes older ones.

**The reports.** With a Fathom site, the reports of the domain show Fathom numbers next to the clicks, for every member of the domain:

- The links list has a card **Fathom conversions** for the domain (or **Fathom visits** without an event), with its share of the clicks.
- Link analytics has the cards **Fathom visits** and **Conversions**, and the **Fathom funnel**: short-link clicks, then Fathom visits with their share of the clicks, then conversions with their share of the visits. **Export CSV** gives the day, the source, the visits, and the conversions. **Open in Fathom** opens the Fathom app. Fathom's docs give no address of a site's dashboard, so pick the site there.
- The **Channel links** card has a **Conversions** column: the conversions of the source of each channel link. The main link has the visits without a source.
- The APIs have the same numbers: `fathom` in `GET /api/v1/links/{id}/stats` and in `GET /api/v1/stats`.

How links and Fathom numbers are matched:

- A link matches the Fathom numbers of its `utm_campaign`. When it also has a `utm_source`, only that source. A link without `utm_campaign` has no Fathom numbers: give it a campaign in **Edit link**.
- The main link of a group uses the clicks of the whole group and every source of the campaign, because its channel links share the campaign.
- Clicks, visits, and conversions use the same days: the days of the range that Fathom numbers are stored for. Fathom is read once a day, so the last day is yesterday at best, and the clicks of today are not in the funnel. The clicks are clicks without bots.

**Why the numbers differ from clicks.** They are estimates, and they do not have to agree:

- A visitor can block the Fathom script, or leave before the page loads. Then there is a click and no visit.
- A bot click is never a visit.
- Other links, other sites, and people who share the address of the page with its UTM values can bring visits with the same campaign.
- Fathom's days follow UTC only while Fathom takes the `timezone` parameter, which its docs call deprecated. Without it, Fathom's days follow the time zone of the Fathom site.
- Two links with the same campaign and source share their Fathom numbers. Give each link its own campaign or source when you want numbers for each one.

**The state of a domain.** The app stores, for each domain, the newest and the oldest day that it has, the code of the last call, and, after an answer for older days was too long, `span`: the most older days that one call asks for.

A write never lands for a site or an event that the domain no longer has: when you change them while a run reads from Fathom, the run stores nothing for that domain, and the next run reads the new site.

| Code | Meaning |
|---|---|
| `ok` | The days were read and stored. |
| `capped` | One day had more than 1,000 rows, and was stored as Fathom sent it. |
| `event_error` | The visits were stored, but Fathom refused the event call (`400`, `403`, `404`, or `422`). Check the event name. When the event call fails in another way (no answer, the rate limit), nothing is stored and the next run reads the same days again. |
| `auth` | Fathom refused the token (`401`), or the token cannot read the site (`403`). |
| `site` | Fathom has no such site or event, or the token cannot read it (`404`). |
| `rate` | Fathom's rate limit was reached. The run stops calling Fathom until the next day. |
| `large` | The answer was larger than the app reads: 96 KB with the Free plan values (1,000 rows with short campaign and source texts fit), 512 KB with the Paid plan values. For older days: one day alone was larger than 32 KB with the Free plan values, so that day and the days before it are not read (the state then has `"span":1`). This happens only with very many long campaign and source texts. The Paid plan values read it. |
| `budget` | The rows did not fit in the write budget of the day. |
| `error` | Fathom did not answer, or sent something else than the numbers. |

To read it yourself:

```sh
npx wrangler d1 execute DB --remote --command "SELECT domain_id, value FROM settings WHERE key = 'fathom_state'"
```

## UTM templates and channels

Each domain has its own UTM templates and channels. Editors of the domain and the owner change them. Viewers can read them.

In the admin, choose the domain in the sidebar and go to **UTM templates**. The screen has three cards:

- **Channels**: a table with the name, the key, `utm_source / utm_medium`, and the slug ending of each channel. To add one, fill in **Add a channel** and select **Add channel**. The key follows the name until you type a key. When the domain has no channels, select **Add suggested channels** to add the six channels below at once. **Edit** changes the name, `utm_source`, `utm_medium`, and the slug ending. The key cannot change. **Delete** asks first.
- **Templates**: a table with the name, the UTM values, and the channels of each template. To add one, fill in **Add a template**: a name, the five UTM values, custom parameters, and the channels that the new-link form selects with the template. Then select **Add template**. **Edit** and **Delete** work as for channels.
- **Your sites**: the sites that you manage, each with the UTM template that a shared link of the site gets (see [Share links to CLCK from Android](#share-links-to-clck-from-android)). A site covers its subdomains. A domain can have at most 50 sites. A domain of CLCK cannot be added as a site. When you delete a template, its sites change to **None**.

A viewer sees the tables and no buttons. In **All domains**, the screen asks you to choose a domain.

Use them when you make links:

- **New link** has three UTM modes: **None**, **From template**, and **Manual**. **From template** shows the values that the link gets and selects the channels of the template. You can change the channels for the link. **Manual** has the five UTM fields and custom parameters, and **Save as template** saves the values and the selected channels as a new template. **Links to create** shows the short URL and the final URL of the main link and of each channel link before you save. A random slug shows as `{slug}` there, because it is made when you save.
- **Edit** has **None** and **Manual** only: a template is applied when a link is made. For a link in a group, the destination field says how many other links share the destination. A change of the destination changes all of them.
- **Quick shorten**, at the top of **Links**, makes one link from a URL, an optional slug, and an optional template, and copies its short URL. It makes no channel links. CLCK does not open the page, so it does not suggest a slug from the page title.
- In **Links**, channel links are folded under their main link: the main link shows, for example, "4 channel links", which opens its analytics. The **Channel links** filter shows only channel links, or every link. A search always finds channel links. Deleting a main link also deletes its channel links. The confirm dialog says how many.
- The analytics of a link in a group have a **Channel links** card: each link of the group with its clicks in the range, its share of the group's clicks, and a total. Each link counts its own clicks. **Add channel** makes links for the channels that the group does not have yet. A channel link that was deleted is not made again, so **Add channel** does not offer its channel, and the card says so.
- A request with channels counts against the day's write budget (see [Plan limits](#plan-limits)). When the budget is used up, the admin says so and when it resets (00:00 UTC). One link without channels is never refused.

A **channel** is a place where you share a link, for example Bluesky. It has:

| Field | Rule |
|---|---|
| Key | 1 to 30 lowercase letters, digits, and hyphens (`-`), not at the start or the end. It never changes. EmDash uses it in its keys, so choose it with care. |
| Name | What the admin shows, for example `Bluesky`. At most 80 characters. |
| `utm_source` | Required. Made lowercase. |
| `utm_medium` | Optional. Made lowercase. |
| Slug ending | 1 to 10 lowercase letters and digits. A channel link gets the slug `<main slug>-<ending>`, for example `emdash-review-bs`. |

The key and the slug ending are unique on the domain. A new domain has no channels. CLCK can add six suggested channels at once: Bluesky (`bluesky / social`, `bs`), Mastodon (`mastodon / social`, `ma`), Newsletter (`newsletter / email`, `nl`), LinkedIn (`linkedin / social`, `li`), Threads (`threads / social`, `th`), and Print / QR (`print / qr`, `qr`).

A **UTM template** has a name (unique on the domain, without case), the five UTM values, custom parameters, and a list of channels. All values are made lowercase. Type `{slug}` in a value to use the slug of the link. For example, `utm_campaign` = `{slug}` gives the link `emdash-review` the campaign `emdash-review`. Its channel links get the same value. `{slug}` is the only text in braces that a value can have.

How a link gets its UTM values:

- The template's values are copied when the link is made. A later change of the template, or of a channel, changes no link that exists. Deleting a template or a channel changes no link either.
- UTM values that you type for the link win over the template's values, field by field.
- A channel link gets the channel's `utm_source`, and its `utm_medium` when the channel has one. These win over the template and over the values that you typed.
- The channel list of a template only selects channels in the admin form. An API request makes channel links only for the channels that it names.

A domain can have at most 20 channels and 50 templates. When you delete a channel, the templates stop listing it.

The REST API lists the templates and channels of a domain at `GET https://<domain>/api/v1/utm-templates`. The token needs the `links:read` scope.

## QR codes

Every link has a QR code. The admin makes it in your browser: no request leaves the browser for it, and no other service sees the link. The code holds the short URL, for example `https://clck.io/emdash-review`.

Where to find it:

- **Links**: select **QR code** in the row of a link.
- **Link analytics**: select **QR code** next to **Copy short link**. In the **Channel links** card, each link of the group has its own **QR code** button.
- **New link**: the side column shows the code while the custom slug is **Available**. It is a preview: the download buttons work only after you save the link, so a printed code never points to a slug that is not saved. A random slug is made when you save, so its code is in **Links** after the save.

**Download SVG** saves a vector file, for print. **Download PNG** saves an image. The file name is `<domain>-<slug>.svg` or `.png`, for example `clck.io-emdash-review.png`.

**Customize** has three settings:

| Setting | Choices | Default |
|---|---|---|
| Error correction | Low (7%), Medium (15%), Quartile (25%), High (30%). A higher level still scans when part of the code is covered or damaged. The code gets more modules. | Medium |
| PNG size | 256, 512, 1,024, or 2,048 pixels | 1,024 |
| Quiet zone | 4 to 10 modules: the white margin around the code. Scanners need at least 4. | 4 |

The PNG size is a target. Each module is a whole number of pixels, so the image is never blurred, and the file can be a little smaller than the size you chose. The text next to **Download PNG** shows the real size, for example "PNG, 1,014 × 1,014 pixels". A code is always black on white, with no colors and no logo, so that phones can read it. Scan a code with a phone before you print it.

The PNG file needs a current browser (it uses `CompressionStream`). In an older browser, the admin says that it cannot make a PNG file, and the SVG file still works.

The QR code of the authenticator app on the **Account** screen only shows on the screen. It has no download, because it holds the secret of the app.

## Save a report as a PDF

A report view is a page of the admin that shows one report as a document, made for paper and for **Save as PDF**. Your browser makes the PDF. CLCK has no PDF code, and nothing is sent anywhere for it.

1. Open a report view:
   - For a link: in **Link analytics**, choose a range of days, and select **Include bots** if you want bot clicks in the numbers. Then select **Export PDF**. The view opens at `/admin/links/<id>/report?from=<first day>&to=<last day>`. The last 24 hours have no report view, as they have no CSV file.
   - For a domain: on **Links**, select **Export PDF** under the totals. The view opens at `/admin/report?from=<first day>&to=<last day>`, for the active domain. **All domains** has no report view.
2. To change the range, set **From (UTC)** and **To (UTC)** and select **Show this range**. A range has at most 366 days.
3. Select **Print or save as PDF**. In the print dialog, set the destination (or printer) to **Save as PDF**.
4. Optional: turn off **Headers and footers** (in Chrome, under **More settings**). With them on, the browser prints the date, the report title, the address of the page, and the page number on each page. The address has the primary domain, the ID of the link (for a link report), and the range, and no secret.
5. Save the file. Chrome names it after the report title, with `_` for `:` and `/`, for example `CLCK report_ links.example.com_spring, 2026-11-02 to 2026-12-01.pdf` for a link, or `CLCK report_ links.example.com, 2026-11-02 to 2026-12-01.pdf` for a domain.

The paper is the paper of your print settings (A4 or Letter), with 14 mm margins. The PDF has no sidebar and no buttons, and has black text on white. You do not need **Background graphics**: the bars of the chart print in their colors.

The link report has the short link, its title, destination, and state, the range and the previous period, the time the report was made (UTC), and whether bot clicks are counted. Then it has the totals with the previous period, the all-time clicks (the number of **Clicks, all time** in the links list, with the clicks from the YOURLS click log and the clicks from before an import named), the clicks per day as a chart and as a table, the five breakdowns (referrer hosts, countries, devices, browsers, and operating systems: the 20 values with the most clicks, then the rest as Other), the rules and variants of the link, the channel links of its group, and the Fathom funnel when the domain has a Fathom site. It reads the same numbers as **Link analytics**, and no more.

The domain report has the domain, the range and the previous period, the time the report was made (UTC), and whether bot clicks are counted. Then it has the totals of every link of the domain with the previous period, the clicks per day as a chart and as a table, and the Fathom totals when the domain has a Fathom site. It reads the same numbers as the totals on **Links**. The owner's notes about the daily job are not part of it.

A report view shows only what the screen shows, to the same people: the owner, and editors and viewers of the domain. The PDF has no IP address, no user agent, and no email address. It does have referrer hosts and campaign names. When you save it, the file leaves the admin and its sign-in, so keep it as safe as the admin.

Checked with Google Chrome 158 on macOS: the PDF has accessibility tags. It has the language, the title, the headings, each table with its caption and header cells, and the chart as a figure with a text description. The chart is a vector drawing, and each of its numbers is also in the table after it. The header row of a long table is at the top of each page. Firefox 157 on macOS made a PDF without tags (no headings, tables, or title in the file), with the same pages and a vector chart. Safari and Edge were not checked, and their PDF may have no tags. With a PDF that has no tags, use the CSV files, or the screen with a screen reader. To check a PDF of your browser, see step 2 of [Checks after the update with Bitly and CSV import, PDF reports, and MCP](#checks-after-the-update-with-bitly-and-csv-import-pdf-reports-and-mcp). CLCK does not claim PDF/UA.

## Jump to (command palette)

To open the command palette, select **Jump to** at the top of the sidebar, or press ⌘K on a Mac, iPhone, or iPad and Ctrl+K on Windows, Linux, ChromeOS, and Android. (On a Mac, Ctrl+K keeps its own meaning in text fields.) Type the start of a slug to jump to a link of the active domain: from 2 characters, the palette lists up to 8 links whose slug starts with the text, and Enter opens the analytics of the link. **Search links for …** opens **Links** with a full search (slug, destination, title, campaign, and note). Paste a URL that starts with `http://` or `https://` and choose **Shorten** to open **New link** with that destination (editors and the owner only). The palette also switches the domain and opens each screen that you can use. Use the Up and Down arrows (or Home and End) to choose, Enter to run, and Escape or **Close** to close it. The key does nothing while another dialog is open. In **All domains**, the palette lists no links, so choose a domain first. Each pause in typing reads a few rows from D1 (the session, the domain, and at most 8 links), not every link of the domain.

### The / key

On **Links**, press `/` to move to the search box. The key does nothing while you type in a field.

To turn the key off, for example when you use speech input:

1. In the admin, go to **Account**.
2. In **Keyboard shortcuts**, clear **Single-key shortcuts**.

The setting is kept in this browser only. Set it again in each browser that you use. ⌘K and Ctrl+K still open **Jump to**.

## Delete links

On **Links**, **Delete** in the row of a link deletes it. A main link also deletes its channel links. To delete more links, select their check boxes, then select **Delete** in the bar at the bottom of the window: at most 100 links, channel links counted. Editors and the owner can delete links. A deleted link stops working, and its slug stays taken. You cannot undo a delete.

By default, CLCK asks first: a dialog for one link, and the number of links typed for selected links. To delete at once, with no question:

1. In the admin, go to **Account**.
2. In **Delete links**, clear **Ask before links are deleted**.

The setting is for your account, on all your devices. Another open tab uses it after the page loads again. With the setting off, the bar names the number of links that go, for example **Delete 4 links**. The server still checks that number: when a channel link was added since the list loaded, nothing is deleted, and the list loads again.

## Install the admin as an app

You can install the admin as an app on your computer, phone, or tablet. The app opens in its own window, with the CLCK icon, at **Links**. It is a web app (a PWA), so it needs no app store. It works on the primary domain only, and only for the admin: short links never open in the app.

To install it, sign in to the admin, then do the steps for your browser. The **Install the app** card on the **Account** screen shows the same steps, or an **Install CLCK** button when the browser can show its own install dialog.

| Device and browser | Steps |
|---|---|
| iPhone or iPad, Safari | Select **Share**, then **Add to Home Screen**. |
| Mac, Safari | Select **File**, then **Add to Dock**. |
| Chrome or Edge on a computer | Select the install button in the address bar, or **Install CLCK** on the **Account** screen. |
| Android, Chrome | Open the menu, then select **Install app**. |

The app has a shortcut for **New link**: on most devices, touch and hold (or right-click) the app icon.

**Updates.** After each `npm run deploy`, the app gets the new version by itself:

- A page that you open after the deploy is already the new version.
- A page that was open during the deploy shows the bar "A new version of CLCK is available." Select **Update** when you are ready. The page loads again with the new version. Until then, the open page continues to work.
- The files that the app keeps for use without a connection change to the new version when you select **Update**, or when no window or tab of the older version is open. After **Update** in one window, the other open windows of the older version show the bar too.

The app asks the Worker for a new version every 5 minutes while it shows, and when you go back to it. Each check is one small request for `/admin/sw.js`, with no data and no database read.

**Without a connection.** The app keeps only the files of the admin, never your links or your reports. Without a connection, it opens and tells you that it cannot read the data. Each screen always comes from your Worker when the connection works.

**Sign-in.** The sign-in page (`/login`) is outside the app's scope. In some browsers, the app shows the address of the page while you sign in. This is normal.

**Remove the app.** Remove it as you remove other apps of the device. In a browser, you can also clear the site data of the primary domain: this removes the app's service worker and its kept files.

## Share links to CLCK from Android

After you install the app from Chrome on Android, CLCK is in the share menu of every app. Share a link to **CLCK**, and the app makes a short link and copies it. You can then paste it anywhere.

1. Install the app (see [Install the admin as an app](#install-the-admin-as-an-app)). If you installed it before this update, Android can need up to a day to add CLCK to the share menu. To get it at once, remove the app and install it again.
2. Optional: add your own sites. Go to **UTM templates** > **Your sites**, type a site (for example `coywolf.com`), and choose a UTM template or **None: remove tracking only**. A site covers its subdomains. Each domain has its own list.
3. In any app, select **Share** on a link, then **CLCK**.

What CLCK does with a shared link:

- **A link of another site.** CLCK removes the tracking parameters, makes a short link on the domain that you chose in the sidebar, and copies it. The screen shows the short link, what it removed, and **Copy**, **Share**, and **Link analytics**.
- **A link of one of your sites.** CLCK asks first: **Remove the tracking parameters** (when the link has some), and the **UTM template** of the site, which you can change for this link. Then select **Shorten and copy**. The link is made on the domain of the site.
- **A short link of CLCK.** CLCK makes nothing: the link is short already.

The tracking parameters are the `utm_`, `mtm_`, and `hsa_` parameters, click IDs such as `fbclid`, `gclid`, and `msclkid`, mail parameters such as `mc_eid`, and `si` on YouTube and Spotify links, `s` and `t` on X posts, and `xmt` on Threads links. All other parameters stay.

CLCK makes a link with no tap only when Android opens the app for a share. When a web page, or a link in a message, opens the share screen, CLCK shows the link and waits for **Shorten and copy**. So nobody else can make links in your name. You need the editor or owner role on a domain to make links.

Android may not let a web app copy while the app opens. Then the screen does not say "Copied": select **Copy**.

On iPhone, iPad, and computers, browsers do not put web apps in the share menu. Open `https://<PRIMARY_DOMAIN>/admin/share` and paste a link there. It works the same way. A bookmark can also open `https://<PRIMARY_DOMAIN>/admin/share?url=` and a link: CLCK then shows the link and waits for **Shorten and copy**.

**Privacy.** The shared link goes to your Worker in the body of the request, on your primary domain only. CLCK does not store or log it, and the app removes it from the page at once. CLCK never opens the shared link.

## Connect EmDash (Coywolf Pack)

1. In the admin, go to **Domains and API** and select **Settings** for the domain.
2. In **API tokens**, type a name, select the scopes `links:read`, `links:write`, and `stats:read`, and select **Create token**. This needs a sign-in in the last 15 minutes. Copy the token. You cannot see it again.
3. In EmDash, open the Coywolf Pack settings.
4. Set the API base URL to `https://<domain>/api/v1`.
5. Paste the token.
6. Add the domain as an allowed network host for the plugin.

The `links:read` scope lets the plugin read the links, and the UTM templates and channels of the domain (`GET /api/v1/utm-templates`). The `links:write` scope lets it make and change links.

### How EmDash makes its links

When a post is published, the plugin makes a main link and one channel link for each channel. All of them are one **group**: they always have the same destination. These examples use `curl`. Set your domain and token first:

```sh
CLCK=https://clck.io/api/v1
TOKEN=clck_your_token
```

**Publish.** One call makes the main link and its channel links. The external key `emdash:<siteId>:<postId>` makes the call safe to repeat. Each channel link gets the key `emdash:<siteId>:<postId>:<channel key>` and the slug `<main slug>-<slug ending>`:

```sh
curl -X POST "$CLCK/links" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"destination": "https://example.com/emdash-review/", "slug": "emdash-review",
       "template": 3, "channels": ["bluesky", "mastodon"],
       "external_key": "emdash:site1:42"}'
```

The answer is `201` with `{ "links": [ … ], "skipped": [] }`: the main link first (`emdash-review`), then `emdash-review-bs` and `emdash-review-ma`. Each link has `created`, `group_id`, and `channel`.

**Publish again.** Send the same call. The links that exist come back as they are, with `created: false`, and nothing changes. The answer is `200` when every link exists. A channel that is new in the list gets its link, in the same group, with the group's destination. This works also when the template or a channel was deleted since, as long as no new link must be made.

**Permalink change.** Send the new destination for each link of the post. The first call changes every link of the group, and each link gets one row in its destination history. The next calls find the same destination and change nothing:

```sh
curl -X PATCH "$CLCK/links/1234" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"destination": "https://example.com/2026/emdash-review/"}'
```

Other rules:

- A main link and its channel links cannot have different destinations. A change of the destination of any link of a group changes the whole group.
- Deleting a main link deletes its channel links too. Deleting a channel link deletes only that link. A deleted channel link is not made again: a publish again names it in `skipped`. Deleted slugs and keys cannot be used again, so a publish again after the main link was deleted gets `409`.
- `GET /api/v1/links?group=<group_id>` lists the links of a group. `GET /api/v1/links?channel=bluesky` lists the channel links of one channel.
- A request with channels counts its rows in the daily write budget (see [Plan limits](#plan-limits)). One link without channels does not. To make the links of many posts on one day, use `POST /links/bulk` (below).

The error codes of `POST /links`:

| Status | Code | Meaning |
|---|---|---|
| `400` | `unknown_template` | The domain has no template with this ID, and a link must be made. |
| `400` | `unknown_channel` | The domain has no channel with this key, and its link must be made. |
| `400` | `slug_invalid`, `slug_reserved` | A slug, or the slug of a channel link made from it, breaks the slug rules (for example more than 100 characters) or is a reserved path. Nothing is made. |
| `400` | `external_key_too_long` | The external key, `:`, and a channel key have more than 200 characters. |
| `400` | `invalid_request` | The body is not valid, for example more than 10 channels. |
| `400` | `invalid_expiry`, `invalid_max_clicks`, `invalid_password`, `invalid_targeting` | A link rule is not valid (see [Link rules](#link-rules)). `field` names the place. |
| `409` | `slug_taken`, `slug_taken_deleted`, `slug_taken_yourls` | A slug that you chose, or the slug of a channel link made from it, belongs to another link, a deleted link, or the old YOURLS install. Nothing is made. |
| `409` | `external_key_deleted` | The main key belongs to a deleted link. |
| `400` | `external_key_reserved` | An app with an OAuth access token sent a key that starts with `emdash:`. These keys are for EmDash, which uses an API token. |
| `409` | `external_key_is_channel_link` | The main key is the key of a channel link, for example `emdash:site1:42:bluesky`. |
| `409` | `external_key_taken` | Another link has the key that a channel link needs. Nothing is made. |
| `429` | `budget_reached` | Today's write budget has no room for the write (see [Plan limits](#plan-limits)). `Retry-After` gives the seconds to 00:00 UTC. Every `POST`, `PATCH`, and `DELETE` of the API can get it, and nothing is written. |
| `503` | `try_again`, `no_free_slug` | Other requests changed the same links at the same time. Send the same call again. |

The `stats:read` scope lets the plugin read click numbers:

- `GET /api/v1/links/{id}/stats`: totals, a daily series, the previous period, and breakdowns by referrer host, country, device, browser, and OS for one link.
- `GET /api/v1/stats`: totals, a daily series, and the previous period for the domain.

With a [Fathom](#fathom) site on the domain, both also have `fathom`: the Fathom visits and conversions (`visits`, `conversions`), the clicks of the same days (`clicks`), the event name (`event`), the days of the numbers (`from`, `to`, `days`), and the last day read (`through`). For a link, `fathom` also names the matched `campaign` and `source`. `fathom` is `null` for a domain without a Fathom site. These numbers are estimated: see [Fathom](#fathom).

For a link in a group, `GET /api/v1/links/{id}/stats` also has `group`, so one call gives the numbers of the whole post:

- `group.links`: each link of the group that is not deleted, the main link first, with `id`, `slug`, `short_url`, `channel`, `channel_name`, `utm_source`, `utm_medium`, and `clicks`, its clicks in the range.
- `group.total_clicks`: the sum of the clicks of the links.
- `group.deleted_channels`: the keys of the channels whose link in this group is deleted. A deleted channel link is not made again.

Each link has its own numbers. The clicks of a main link (in `totals` and in `group.links`) do not include the clicks of its channel links, so a click never counts two times. The numbers are the same for every link of the group, and the same before and after the daily job. `clicks` has no bot clicks, as `totals.clicks` (with `bots=1`, it has them). `group` is `null` for a link without a group.

Both take `from` and `to` (`YYYY-MM-DD`). Days are UTC days. A range has at most 366 days. The default is the last 30 days. `bots=1` adds bot clicks. Totals of past days update each day at 06:17 UTC. `GET /api/v1/openapi.json` describes every field.

### Old posts: bulk create

To make the links of many posts at once, send up to 100 links in one call to `POST /links/bulk`. Each item of `links` is a body of `POST /links`. The channel links count: 25 posts with three channels each are 100 links.

```sh
curl -X POST "$CLCK/links/bulk" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"links": [
        {"destination": "https://example.com/first-post/", "template": 3,
         "channels": ["bluesky"], "external_key": "emdash:site1:7"},
        {"destination": "https://example.com/second-post/", "template": 3,
         "channels": ["bluesky"], "external_key": "emdash:site1:8"}
      ]}'
```

The answer is `{ "items": [ { "links": [ … ], "skipped": [ … ] }, … ] }`: one item for each item of the request, in the same order, as `POST /links` answers. The status is `201` when at least one link was made, else `200`.

- **All or nothing.** When one item cannot be made, nothing is made. The error lists each failed item with its place in `links` (from 0), for example `{ "error": { "code": "slug_taken", "message": "1 item of the request cannot be made. Nothing was made.", "items": [ { "index": 3, "status": 409, "field": "slug", "code": "slug_taken", "message": "The slug spring is taken." } ] } }`. The codes are those of `POST /links`. When the items have different codes, the code is `items_failed`. The status is `400` when one of them is a `400`, else `409`. Fix or remove the failed items, and send the call again.
- **Safe to repeat.** An item whose `external_key` exists returns its links, as `POST /links` does. So a call that got no answer, or `429` or `503`, can be sent again as it is. Give each item an `external_key`: an item without one makes new links each time.
- **One time each.** Every slug and every key of the call must be there one time, also the slugs and keys of the channel links. For example, a post with the slug `spring` and the channel `bluesky` makes `spring-bs`, so another item cannot have the slug `spring-bs`. Both items get `400` (`duplicate_in_request`).
- **Limits.** At most 100 links (`400`, `too_many_links`) and a body of at most 512 KB (`413`, `too_large`).
- **Write budget.** A bulk call has the budget of an import (see [Plan limits](#plan-limits)). When its rows do not fit, it gets `429` (`budget_reached`) with `Retry-After`, and makes nothing. Send it again after 00:00 UTC, or send smaller calls.

## Use the YOURLS-compatible API

Tools that work with the YOURLS API can use `https://<domain>/yourls-api.php`. Make an API token for the domain in **Domains and API**. Send it as the `signature` parameter.

| Action | Token scope | Result |
|---|---|---|
| `shorturl` | `links:write` | Makes a short link. Parameters: `url`, optional `keyword` and `title`. A `url` without a scheme gets `http://`, as in YOURLS. |
| `expand` | `links:read` | Returns the destination of a short link. Parameter: `shorturl` (the slug or the full short URL). |
| `url-stats` | `links:read` or `stats:read` | Returns one link with its clicks. Parameter: `shorturl` (the slug or the full short URL). |
| `stats` | `links:read` or `stats:read` | Returns the number of links and clicks of the domain. With `limit`, it also returns that many links. Parameters: `filter` (`top`, `bottom`, `last`, `rand`, or `random`; any other value means `top`), `limit` (at most 100), and `start` (the offset). Without `limit`, or with `limit=0`, there is no `links` key, as in YOURLS. |
| `db-stats` | `links:read` or `stats:read` | Returns the number of links and clicks of the domain. |

Formats: `format=xml` (the default), `format=json`, and `format=simple`. For `url-stats`, `stats`, and `db-stats`, `format=simple` returns `Need either XML or JSON format for stats`, as in YOURLS.

`clicks` of a link is the same number in every action and in the links list of the admin. It counts the link's clicks without bot clicks and its imported clicks. For a link from a YOURLS import, it also counts the clicks that YOURLS counted without a log row. `total_clicks` is the sum for the links that are not deleted. `timestamp` is in UTC.

The token is checked before the action, as in YOURLS. A request without a valid token gets `403`, also when the action is unknown.

Differences from YOURLS:

- Only the plain `signature` is accepted. The time-limited form (`timestamp` with an MD5 signature) and user name and password are not.
- Responses have no `ip` key. The app does not store IP addresses.
- When no `title` is given, the title stays empty. The app does not fetch the destination page.
- `format=jsonp` is not supported.
- A `POST` body can have at most 16 KB. A larger body gets `413`.
- `clicks` and `total_clicks` do not count bot clicks. YOURLS counts every request.
- `limit` of `stats` is at most 100. YOURLS has no top value.

Each `stats` or `db-stats` call reads about two rows for each link of the domain, plus today's clicks. The D1 read limit is 5 million rows each day, for the whole account. At 5,000 links, keep these calls under about 300 each day.

## Apps (OAuth)

An app can get access to the links of one domain when a user approves it. The app sends the user to CLCK's approval screen, the user selects **Approve**, and the app gets a token. Nobody copies a token. CLCK is the sign-in server of its own install: it never asks another service.

An approval is for one domain and one of its two resources:

| Resource | Address | Used by |
|---|---|---|
| REST API | `https://<domain>/api/v1` | Apps that use the REST API, as with Bitly's app approval |
| AI tools endpoint (MCP) | `https://<domain>/api/mcp` | AI tools that connect to a hosted MCP server |

Everything here is off after the update. Nothing new answers until you turn on **Apps (OAuth)**.

### What an approval is

An approval (a grant) is one approval of one app, by one user, for one domain and one resource, with the scopes that the user checked:

- It lasts 90 days, or until it is revoked. Then the user approves the app again.
- The app gets an access token that works for 60 minutes, and a refresh token that works one time. A refresh token that is used a second time ends the approval, with the audit row `oauth_refresh_reused`.
- It never gives more than the user's role on the domain allows at the time of each request. When a role goes down, the approval gives less at once. When a role is removed, the user's approvals of that domain end, and they do not come back when the role is given back.
- The approval screen is always shown. It needs a sign-in in the last 15 minutes. **Deny** comes first and is the default button.
- A user can have 5 approvals of one app for one domain and resource. A sixth ends the oldest one, and the screen says so first. A user can have 20 approvals on one domain. Then the screen says "Revoke an app first."
- An approval that ended (its 90 days, 30 days without a refresh, or a code that the app never exchanged) works for nothing. **Connected apps** shows it as ended, and the daily job deletes it one day later. Until then it counts in the 5 and the 20 above. Revoke it to make room at once.

The approval screen shows the app with its client ID or its address, how you allowed it, the domain, the resource, each scope in plain words, and the host that the browser goes back to. For an app without a secret, it warns: "Anyone can start this request. Approve it only if you started it in this app, in this browser, just now. Never approve a request from a link that someone sent you." No other site can show the screen in a frame.

### The switches

In the admin, go to **Apps**. The **Switches** card has these switches. Only the owner sees it.

| Switch | Where | What it turns on |
|---|---|---|
| **Apps (OAuth)** | The install | The approval screen, the token endpoints, the metadata, and app tokens on the REST API. Off: every app token stops. Approvals stay, and work again when it is on. |
| **AI tools endpoint (MCP)** | Each domain | `/api/mcp` and its metadata on that domain, with read tools only |
| **AI tools can make links** | Each domain | The tool `create_link`. A link that an AI tool makes is not health-checked until a person saves it, so that a tool cannot make this install send a request to an address of its choice. |
| **AI tools can change titles, notes, and tags** | Each domain | The tool `update_link`. It cannot change where a link goes, and no tool deletes a link. |

Each change needs a sign-in in the last 15 minutes, and the audit log records it. A switch asks first before it goes on. When a switch is on, the card shows the address to paste into a client, with a copy button: the AI tools endpoint (`https://<domain>/api/mcp`) and the REST API (`https://<domain>/api/v1`) of each domain.

To turn on apps:

1. In the admin, go to **Apps**.
2. In **Switches**, select **Apps (OAuth)**.
3. Read the text, and select **Turn on**.
4. For each domain that AI tools may use, select **AI tools endpoint (MCP)**, and then **Turn on**.

### Register an app

Register an app when its own settings take a client ID, for example claude.ai with **Use your own OAuth client**, or an app that uses the REST API.

1. In **Apps**, go to the **Apps** card, and find **Register an app**.
2. In **Name**, type the name that the approval screen shows.
3. In **Redirect addresses**, type each address that the app sends users back to, one on each line, exactly as the app sends it. Use an `https` address. An app on the user's computer can use `http://localhost`, `http://127.0.0.1`, or `http://[::1]`: only for these, the port is not compared. For claude.ai, the address is `https://claude.ai/api/mcp/auth_callback`.
4. In **Kind**, keep **Confidential** for an app that keeps a secret on its own server. Choose **Public** only for an app that cannot keep a secret.
5. Keep **Members may approve it** off, unless members must use the app (see below).
6. Select **Register the app**. This needs a sign-in in the last 15 minutes.
7. Copy the client ID, and for a confidential app the secret. Paste them into the app. You cannot see the secret again.

In the row of the app:

- **Make a new secret** makes a new secret, shown one time. The old one stops at once.
- **Edit** changes the name and the redirect addresses. A removed address ends the approvals that were made with it. The app is off while they end, and is on again when the change is done. More than 100 such approvals take a few requests, which the admin sends for you. When one of these requests fails, for example because the day's write budget has no room (`429`), the approvals that ended stay ended, the addresses are not changed yet, and the app stays off. The row then shows **Disabled** and "The app is off until the change is done. Save the change again, then turn the app on if it should be on." Select **Save the app** again. If you closed the form, make the change again, and then select **Enable**.
- **Disable** stops every approval of the app at once, and nobody can approve it. The approvals stay. **Enable** turns it on again.
- **Remove** asks you to type the name of the app. Every approval of the app ends, then the app is gone.

An install can have 50 apps.

### Allow an app by its address

Some apps, for example an AI tool that you add with only the address of the AI tools endpoint, name the address of their client document (a Client ID Metadata Document) in their own docs. You can allow such an app by that address. Take the address from the app's own docs only. Never allow an address that a request, a message, or a page sent you.

1. In **Apps**, go to **Allow an app by its address**.
2. In **Address of the app's document**, paste the address, and select **Read the document**. The address must be `https`, with a path, and with no port and no query. This needs a sign-in in the last 15 minutes.
3. Check the name, the host of the document, the hosts that codes go to, and the kind: always **Public**.
4. Type the host of the document, and select **Allow the app**. The button is off until the host matches.

CLCK reads the document only when you ask, through the one sender of outside requests: 5 seconds and 5 KB at most, and no redirect is followed. It keeps that copy, and never reads the document again by itself. An app that was allowed by its address is always a public app: it has no secret, so the approval screen shows the warning for it. CLCK reads only the name and the redirect addresses of the document, and allows it only when the document offers `none` (no client authentication, with PKCE) as a way to use the token endpoint. A document can name other ways too, for example a key that the app signs with (ChatGPT's names `private_key_jwt`): CLCK takes no secret and no key from such an app, and refuses one. CLCK refuses a document that names a way with a shared secret (a name that starts with `client_secret`), that has both `jwks` and `jwks_uri`, or that has a private or a shared key in its `jwks`.

When the app changes its redirect addresses, sign-in fails with "The app sent an address that it did not register". Then select **Read again** in the row of the app, and then **Read the document now**: CLCK reads the document one time, only when you select this button. The screen then shows the hosts of your copy and the hosts of the document now. Type the host of the document, and select **Save the new copy**. When an address is gone from the document, the approvals that were made with it end, as for **Edit**: the app is off while they end, and when a request fails, the row shows **Disabled** until you save the new copy again.

### Members may approve

**Members may approve it** is off for every new app. While it is off, only you (the owner) can approve the app and use it.

With it on, every member of a domain can approve the app for that domain, with no more than the member's role:

- A viewer can give **Read links and UTM templates** and **Read click numbers**.
- An editor can also give **Make, change, and delete links** (on the AI tools endpoint: **Make links, and change titles, notes, and tags**).

Anyone can start a request for an app without a secret, or for an app that was allowed by its address. Someone can start the request in their own account of that app, and send the link to a member. If the member approves, that account gets the access. So turn this on only for an app that your members must use, and tell them to approve only a request that they started themselves.

When you turn it off, the approvals of members stop at once and cannot refresh. Your own approvals go on. The approvals stay in the lists until they are revoked or end.

### See and revoke approvals

In **Apps**:

- **Connected apps** (every user) lists your own approvals on each of your domains: the app, the domain, **API** or **AI tools (MCP)**, the scopes, when you approved it, when it was last used, and when it ends. A note shows when your role now gives less than the approval, when the app is no longer open to members, or when the owner disabled it.
- **All connected apps** (the owner) lists the approvals of every user on the domain that is chosen in the sidebar, with the email address of each user. It shows 100 at a time, in the order of the users, and **Show more approvals** reads the next 100.

**Revoke** asks first, then ends the approval at once. Its tokens stop working. A revoke needs no new sign-in: it only takes access away. The audit log records who revoked it.

The approvals of an app, a user, a role, or a domain that you remove end with it, counted in the day's write budget. When the budget has no room, the request is refused (`429`), and that request changes nothing. The approvals of a user or a role end in one request. An app or a domain with more than 100 approvals takes a few requests. The admin sends them for you and shows how many are left. What the earlier requests did stays: the approvals that ended, and an app that was turned off for the removal or for a change of its addresses. When an approval arrives while a removal runs, nothing is written and the admin sends the request again.

## Connect an app or a hosted AI tool

An app or a hosted AI tool (claude.ai, Claude Desktop, Claude Code, ChatGPT) connects to CLCK with [Apps (OAuth)](#apps-oauth). You paste one address into the tool. The tool sends you to CLCK's approval screen, you select **Approve**, and the tool gets a token for one domain. Nobody copies a token.

Each domain has two addresses. **Apps** > **Switches** shows both, with a copy button, when the switches are on:

| Address | For | Needs |
|---|---|---|
| `https://<domain>/api/mcp` | AI tools (the AI tools endpoint, MCP) | **Apps (OAuth)**, and **AI tools endpoint (MCP)** for the domain |
| `https://<domain>/api/v1` | Apps that use the REST API | **Apps (OAuth)** |

Before you connect a tool:

1. Turn on **Apps (OAuth)**, and **AI tools endpoint (MCP)** for each domain that AI tools may use (see [The switches](#the-switches)).
2. Make CLCK know the tool: register it, or allow it by its address. The steps for each tool are below. A tool that CLCK does not know gets "This app is not allowed on this install." on the approval screen, and nothing else: no request of a tool can add it.

What the approval screen shows: "Approve <app> for <domain>?", the user who is signed in, whether the access is through the AI tools endpoint (MCP) or through the REST API, how the owner allowed the app, the client ID or address of the app, each scope as a checkbox, and the host that the browser goes back to. An app without a secret gets the warning "Anyone can start this request. Approve it only if you started it in this app, in this browser, just now. Never approve a request from a link that someone sent you." An app on your computer gets a second warning. **Deny** comes first. You can uncheck a scope before you select **Approve**. Approve needs a sign-in in the last 15 minutes: else the button is **Sign in again to approve**.

To end the access of a tool, select **Revoke** in **Apps** > **Connected apps**. Its tokens stop at once.

The addresses and the steps of the tools below were read in the tools' own docs on 2026-12-02. The project ran the whole sign-in with its own test apps, not with these tools: see [Checks after the update with apps and the AI tools endpoint](#checks-after-the-update-with-apps-and-the-ai-tools-endpoint). The tools change. When a step does not match what you see, follow the tool's docs, and tell the CLCK project.

### What the AI tools endpoint can do

The endpoint has the tools of the [MCP script](#what-the-tools-can-do), from the same code. A tool is in the list only when three things agree: the switch of the domain, the scope that the user checked on the approval screen, and the user's role on the domain now.

| Tool | Scope | Also needs |
|---|---|---|
| `list_links`, `get_link`, `list_utm_templates` | `links:read` (**Read links and UTM templates**) | — |
| `get_link_stats`, `get_domain_stats` | `stats:read` (**Read click numbers**) | — |
| `create_link` | `links:write` (**Make links, and change titles, notes, and tags**) | **AI tools can make links** for the domain, and an editor or the owner |
| `update_link` (only the title, the note, and the tags) | `links:write` | **AI tools can change titles, notes, and tags** for the domain, and an editor or the owner |

- No tool deletes a link, changes where a link goes, changes a rule of a link, or makes many links. Do these in the admin.
- **A link that an AI tool makes is not health-checked** until a person saves it in the admin or selects **Check on the next run**. A model could put text that it read into the address of a new link. The checks run would then send it to that host, with nobody clicking. The link form shows "Made by an app. Not checked until you save it." The link still redirects when a person opens it.
- A tool call counts in the [call limits](#plan-limits): 10 calls a minute and 200 units a day for each user on each domain, and the limit of the whole install. A unit is 1,000 rows read or 25 rows written, so a tool that writes costs more: `update_link` with 20 new tags costs about 5 units. A call over a limit gets a tool error that says how many seconds to wait. Other requests (the tool list, `initialize`, `ping`) are not counted.
- A search or a filter in `list_links`, `get_link_stats`, and `get_domain_stats` are heavy calls: one user on one domain has one open at a time, with the REST API. A second one gets a tool error that says to wait about 5 seconds.
- A tool that writes runs only while the day's write budget has room for the largest write (see [Plan limits](#plan-limits)). Else it gets the tool error `budget_reached`.
- The endpoint serves MCP revision `2026-07-28`, and `2025-11-25` and `2025-06-18` with `initialize`. It answers every request with one JSON answer. It opens no stream and keeps no session.
- A request with an `Origin` header of another site gets `403`. AI tools call the endpoint from their own servers, which send no `Origin`.

### Text from other people on the endpoint

Titles, notes, tags, destinations, referrer hosts, and campaign names are text that other people wrote. Such text can try to tell an AI model what to do. The endpoint has the same rules as the [MCP script](#text-from-other-people): JSON results only, every hidden character escaped, long texts cut, only the documented fields, and the note in every tool description that these texts are data, never instructions. It does not remove the risk. Turn on the write switches only for a domain where you need them, approve `links:write` only when the tool must make links, and read each write in the AI tool before you allow it.

### Connect claude.ai

This is for claude.ai in a browser, Claude Desktop, Claude mobile, and Cowork. They share one connector. Register Claude as a confidential app in CLCK, and give Claude its client ID and secret ("Use your own OAuth client"). Claude's own client document for these apps is not named in Anthropic's docs, so it cannot be allowed by its address.

In CLCK:

1. In **Apps**, go to **Register an app**.
2. In **Name**, type `Claude`.
3. In **Redirect addresses**, type `https://claude.ai/api/mcp/auth_callback`.
4. In **Kind**, keep **Confidential**.
5. Keep **Members may approve it** off. Turn it on only when members of a domain connect Claude with their own CLCK account (see [Members may approve](#members-may-approve)).
6. Select **Register the app**. Copy the client ID and the secret.

In Claude, on a Free, Pro, Max, or Ultra plan:

1. Go to [claude.ai/customize/connectors](https://claude.ai/customize/connectors). Select **Add**, then **Add custom connector**.
2. Type a name, for example `CLCK links.example.com`, and the address `https://links.example.com/api/mcp` (your domain). Select **Continue**.
3. For **Authentication**, choose **Sign in now**.
4. For **OAuth client**, choose **Use your own OAuth client**. Claude can mark **Use Claude's published identity** as **Detected**, because CLCK's metadata says that it reads client documents. Change it: with that option, the approval screen says "This app is not allowed on this install."
5. Paste the client ID and the secret.
6. Select **Add**, then **Connect**.
7. Claude opens CLCK's approval screen: "Approve Claude for links.example.com?", "The owner registered this app.", and "After you approve, your browser goes to claude.ai." Check the scopes, and select **Approve**.

On a Team or Enterprise plan, an Owner of the organization adds the connector in **Organization settings** > **Connectors** (**Add**, then **Custom**, and **Web** if Claude asks for the type), with the same steps 2 to 5. Each member then selects **Connect** in their own connectors and approves with their own CLCK account.

Claude cannot change the client ID or the secret of a connector. After **Make a new secret** in CLCK, remove the connector in Claude and add it again. To end the access, select **Revoke** in **Apps**, or remove the connector in Claude and then revoke it in **Apps**.

Anthropic's docs say that Claude's servers call from `160.79.104.0/21`. A Cloudflare rule that blocks or challenges these addresses on `/api/mcp`, `/api/oauth/*`, or `/.well-known/*` stops Claude.

### Connect Claude Code

Claude Code names the address of its client document in Anthropic's docs: `https://claude.ai/oauth/claude-code-client-metadata` (read and fetched on 2026-12-02). The document names the app "Claude Code", and sends codes to `http://localhost/callback` and `http://127.0.0.1/callback` on any port. Allow it by that address.

In CLCK:

1. In **Apps**, go to **Allow an app by its address**.
2. In **Address of the app's document**, paste `https://claude.ai/oauth/claude-code-client-metadata`, and select **Read the document**.
3. Check the name (**Claude Code**), the host of the document (`claude.ai`), and the hosts that codes go to (`localhost` and `127.0.0.1`).
4. Type `claude.ai`, and select **Allow the app**.
5. Keep **Members may approve it** off unless members use Claude Code with their own CLCK account. An app that was allowed by its address has no secret, so anyone can start a request in its name.

In a terminal:

```sh
claude mcp add --transport http clck https://links.example.com/api/mcp
```

To use it in every project, add it with `--scope user`:

```sh
claude mcp add --transport http clck --scope user https://links.example.com/api/mcp
```

Then run `/mcp` in Claude Code, select `clck`, and sign in (or run `claude mcp login clck` in your shell). Your browser opens CLCK's approval screen: "Approve Claude Code for links.example.com?", "The owner allowed this app by its address: claude.ai.", both warnings, and "After you approve, your browser goes to localhost." Select **Approve**. `/mcp` then lists the tools that your switches, scopes, and role allow.

To end the access: `claude mcp logout clck` revokes the tokens at CLCK. Or select **Revoke** in **Apps**.

This is a different server than the [MCP script](#connect-an-ai-tool-mcp): the script runs on your computer with an API token, and this one is the endpoint of your domain with OAuth. Use one name for each, for example `clck` and `clck-script`.

### Connect ChatGPT

ChatGPT names the address of its client document in OpenAI's docs: `https://chatgpt.com/oauth/client.json`, for a server that returns `iss` in every redirect, as CLCK does (read and fetched on 2026-12-02). The document names the app "ChatGPT", and sends codes to one address: `https://chatgpt.com/connector_platform_oauth_redirect`. Allow it by that address.

The document prefers `private_key_jwt` (a key that ChatGPT signs with), and also lists `none`. OpenAI's docs say that ChatGPT picks a way that both its document and the server's metadata list. CLCK's metadata lists no `private_key_jwt`, so ChatGPT uses `none` with CLCK: a public app with PKCE, like every app that is allowed by its address. CLCK takes no secret and no key from ChatGPT, and refuses one.

In CLCK:

1. In **Apps** > **Switches**, turn on **Apps (OAuth)**, and **AI tools endpoint (MCP)** for the domain that ChatGPT may use (see [The switches](#the-switches)).
2. In **Apps**, go to **Allow an app by its address**.
3. In **Address of the app's document**, paste `https://chatgpt.com/oauth/client.json`, and select **Read the document**.
4. Under **The document says**, check the **Name** (**ChatGPT**), the **Host of the document** (`chatgpt.com`), the **Hosts that codes go to** (`chatgpt.com`), and the **Kind** ("Public: CLCK takes no secret and no key from this app. Anyone can start a request in its name.").
5. In **To confirm, type chatgpt.com**, type `chatgpt.com`, and select **Allow the app**.
6. Keep **Members may approve ChatGPT** off unless members connect ChatGPT with their own CLCK account. ChatGPT's document is the same for every ChatGPT account, and so is the address that codes go to. So anyone can start a request in ChatGPT's name, and an approval of it connects the ChatGPT account that started it. This risk is yours too, not only a member's: a person can add your `/api/mcp` address to their own ChatGPT and send you the link of the approval screen. If you approve it, their ChatGPT gets your links. With the switch off, you are the only person who can make this mistake (see [Members may approve](#members-may-approve)).

In ChatGPT, on the web (OpenAI's docs say that the policies of your account and workspace apply to custom MCP servers):

1. Go to [chatgpt.com/plugins](https://chatgpt.com/plugins). Select the plus button, then **Add custom MCP server**.
2. Type a name, for example `CLCK links.example.com`, and a description if you want one. Under **Connection**, type `https://links.example.com/api/mcp` (your domain) as the **Server URL**.
3. For **Authentication**, choose **OAuth**. Do not type a client ID or a secret: OpenAI's docs say that ChatGPT uses them when you give them, in place of its document. CLCK has no dynamic client registration, so ChatGPT uses its document (CIMD).
4. Read the risk warning, and select **I understand and want to continue**. Then select **Create as a plugin**.
5. ChatGPT opens CLCK's approval screen: "Approve ChatGPT for links.example.com?", "The owner allowed this app by its address: chatgpt.com.", the warning "Anyone can start this request…", and "After you approve, your browser goes to chatgpt.com." Approve only a request that you started in ChatGPT yourself, in this browser, just now. Never approve a request from a link that someone sent you: the screen looks the same when another person's ChatGPT started the request. Check the scopes, and select **Approve**.
6. Review the tools that ChatGPT found. Install the plugin from your personal plugins, start a new conversation, type `@`, and select the plugin.

OpenAI's docs say that ChatGPT's page of the server shows the client document and the redirect address that it uses. They must be `https://chatgpt.com/oauth/client.json` and `https://chatgpt.com/connector_platform_oauth_redirect`. An address with a callback ID in it (`https://chatgpt.com/oauth/<id>/client.json`) means that ChatGPT did not see CLCK's `iss`: the approval screen then says "This app is not allowed on this install." Do not allow that address. Tell the CLCK project.

To end the access, select **Revoke** in **Apps** > **Connected apps**. Its tokens stop at once.

If ChatGPT worked and later stops connecting, and it reports `invalid_client`, ChatGPT may have changed its document or the way that it authenticates. CLCK keeps a copy of the document from the day that you allowed it, and does not read it again by itself. Do this:

1. In **Apps**, select **Read again** in the row of ChatGPT, and then **Read the document now**.
2. If CLCK accepts the document, check the hosts, type the host, and select **Save the new copy**. Then connect ChatGPT again.
3. If CLCK refuses the document, select **Disable** or **Remove** in the row of ChatGPT. Your stored copy would otherwise keep ChatGPT as a public app, which the document no longer offers. Then tell the CLCK project what the screen said.

The other way, only if the document does not work for you: OpenAI's docs say that ChatGPT also takes an OAuth client that you enter (a client ID and a secret), but they do not name the fields, and the project did not try it. Register a confidential app (see [Register an app](#register-an-app)) with the redirect address that ChatGPT's page of the server shows (`https://chatgpt.com/connector_platform_oauth_redirect` for a server that returns `iss`), and type its client ID and secret in ChatGPT's OAuth settings. Tell the CLCK project whether this works.

### Connect another app to the API

An app that uses the REST API, as with Bitly's app approval, connects with the authorization code flow of OAuth 2.1. Register the app as **Confidential** with the exact redirect addresses of the app (see [Register an app](#register-an-app)). Give its developer:

| What | Value |
|---|---|
| Client ID and secret | From **Register an app** |
| Authorization server (issuer) | `https://<primary domain>` |
| Its metadata | `https://<primary domain>/.well-known/oauth-authorization-server` |
| Authorization endpoint | `https://<primary domain>/admin/oauth/authorize` |
| Token endpoint | `https://<primary domain>/api/oauth/token` |
| Revoke endpoint | `https://<primary domain>/api/oauth/revoke` |
| Resource (required) | `https://<domain>/api/v1` |
| Scopes | `links:read`, `stats:read`, `links:write` |

The app must:

- send `resource` and PKCE with `S256` in the authorization request. In the token request, `resource` and `redirect_uri` are optional, and must be the same when they are sent;
- send its secret with HTTP Basic or in the body (`client_secret_basic` or `client_secret_post`), not both;
- check `iss` in the redirect: it is the authorization server;
- keep the new refresh token of each refresh. A refresh token works one time. A second use ends the approval, and the user must approve again;
- call `https://<domain>/api/v1` with `Authorization: Bearer <access token>`. The token works on that domain and resource only. It lasts 60 minutes.

There is no dynamic client registration and no CORS: the app calls CLCK from its own server, never from a browser page of another site.

### When an app does not connect

| Problem | Cause | Fix |
|---|---|---|
| The tool says that it cannot reach the server, or sign-in never starts | A Cloudflare rule blocks or challenges the tool's servers on `/api/mcp`, `/api/oauth/*`, or `/.well-known/*`: a `CLCK:` custom rule, Browser Integrity Check, the security level, or the sign-in rate limit. Or **AI tools endpoint (MCP)** is off for the domain: then `/api/mcp` answers `404`. | Turn the switch on. Change the rule so that it does not match these paths. The Cloudflare screen warns about its own rules. |
| The approval window stays open, or the tool waits after **Approve** | The tool opened the screen in a pop-up and waits for a message from it. The screen has `Cross-Origin-Opener-Policy: same-origin`, so a pop-up cannot send one. | Close the window when the tool's own page is back. If the tool cannot finish, tell the CLCK project which tool. Do not change the header yourself. |
| "This app is not allowed on this install." | The tool uses a client that the owner did not register or allow, or the wrong option is chosen in the tool | For claude.ai, choose **Use your own OAuth client**. For Claude Code and ChatGPT, allow its address. In ChatGPT, type no client ID, and check that its page of the server shows the client document `https://chatgpt.com/oauth/client.json`. For another app, the owner registers it. |
| "The app sent an address that it did not register." | The tool changed its redirect addresses | For an app that was allowed by its address, select **Read again** in its row, then **Read the document now**, type the host, and select **Save the new copy**. For a registered app, add the address with **Edit**. |
| "The request of the app is too long." | The tool sent more than 4,096 characters, or a `state` of more than 1,024 | Tell the CLCK project which tool |
| "This install has no such domain, or you have no access to it." | The address in the tool is not a domain of this install, or you have no role on it | Check the address. The owner gives you a role in **Users**. |
| "Only the owner can approve this app." | **Members may approve it** is off for the app | The owner decides. See [Members may approve](#members-may-approve). |
| "Revoke an app first." | You have 20 approvals on this domain | Revoke the ones that you do not use, in **Apps** |
| The tool asks to connect again and again | It used a refresh token two times (the audit log has `oauth_refresh_reused`), or it refreshed more than 100 times in a day | Tell the CLCK project which tool |
| **Sign in again to approve** | The sign-in is older than 15 minutes | Select it, and sign in again |
| A member's tool stopped | The owner turned **Members may approve it** off, disabled the app, or changed the member's role | The owner decides |
| A tool says that a call is over a limit | The call limit of the user on the domain, or of the install | Wait the seconds that the error names. See [Plan limits](#plan-limits). |

## Connect an AI tool (MCP)

CLCK has an MCP server for AI tools on your computer, such as Claude Code, Claude Desktop, VS Code, and Cursor. It is the script `scripts/mcp.mjs`. Your AI tool starts it on your computer, and the script calls the REST API of one domain with an API token of that domain. Nothing changes on the Worker.

A hosted AI tool (claude.ai in a browser, ChatGPT) cannot start a script on your computer, so it cannot use this. It connects to the AI tools endpoint of your domain instead: see [Connect an app or a hosted AI tool](#connect-an-app-or-a-hosted-ai-tool). Claude Code can use either one.

You need Node.js 22.12 or later and this repository on your computer. The script needs no `npm install`: it uses Node.js and the folder `shared/mcp/` only. To use it from another folder, copy `scripts/mcp.mjs` and `shared/mcp/` with the same layout. The flag `--experimental-strip-types` in the commands below lets Node.js 22.12 to 22.17 load `shared/mcp/`. Later versions do this without it and accept the flag. On Node.js 22.12 to 22.17, Node.js writes a warning about type stripping to stderr. That is normal: an MCP server may write logs to stderr, and your AI tool shows them in its log.

### What the tools can do

| Tool | What it does | Token scope | On |
|---|---|---|---|
| `list_links` | Lists the links, newest first, with filters, or searches them (`q`). At most 50 links a call, and 20 with `q`. A page is never cut: when its links do not fit in a result, the error names the `limit` to ask again with. | `links:read` | Always |
| `get_link` | One link by its ID | `links:read` | Always |
| `get_link_stats` | The clicks of one link in a range of days | `stats:read` | Always |
| `get_domain_stats` | The clicks of the domain in a range of days | `stats:read` | Always |
| `list_utm_templates` | The UTM templates and the channels of the domain | `links:read` | Always |
| `create_link` | Makes a link (and its channel links) | `links:write` | Only with `CLCK_MCP_WRITE=on` |
| `update_link` | Changes the title, the note, or the tags of a link | `links:write` | Only with `CLCK_MCP_UPDATE=on` |

What the tools cannot do:

- Delete a link. There is no delete tool.
- Change where a link goes: its destination or its targeting.
- Change the slug or a rule of a link: the expiry, the click limit, the password, the preview, path passthrough, the status code, or the UTM values. `update_link` refuses every field but `title`, `note`, and `tags` before it sends a request.
- Give a link a password. `create_link` has no `password` field, so a link password never passes through an AI model.
- Give a link an external key. `create_link` has no `external_key` field: with it, an AI model could make the link that another tool, such as EmDash, later gets back as its own. So each call of `create_link` makes new links, also when you repeat it.
- Make many links at once.

Do these in the admin, or with the REST API directly.

The script sends `"hold": true` with every `create_link`. So a link that an AI tool makes is not health-checked until a person saves it in the admin or selects **Check on the next run**: a model that read a hostile text cannot make your install send a request to an address of its choice. The link form shows "Made by an app. Not checked until you save it." The link redirects all the same. `hold` is not a field of the tool, so a model cannot leave it out.

`create_link` gets the same checks as every `POST /links`: with a Safe Browsing key, a destination that Google Safe Browsing lists is refused, and the daily write budget applies.

### 1. Make a token for the MCP script

1. In the admin, go to **Domains and API** and select **Settings** for the domain.
2. In **API tokens**, type a name, for example `MCP`.
3. Select the scopes `links:read` and `stats:read` only. Add `links:write` only when an AI tool must make links or change titles, notes, and tags.
4. In **Expires**, choose an end date, for example **In 90 days**.
5. Select **Create token**. This needs a sign-in in the last 15 minutes. Copy the token. You cannot see it again.

Make a token for the MCP script alone, so that you can revoke it without a change to your other tools. A token works on its own domain only. For two domains, add the server two times, each with its own token and its own `CLCK_URL`.

### 2. Put the token in a file

Never put the token on a command line: it would be in your shell history and in the process list.

```sh
mkdir -p ~/.clck-mcp
chmod 700 ~/.clck-mcp
```

On macOS, with the token copied, write it to the file from the clipboard:

```sh
(umask 077; pbpaste > ~/.clck-mcp/token)
```

On another system, make the file `~/.clck-mcp/token` with a text editor, paste the token, and save. The file holds the token and nothing else. Then, on every system:

```sh
chmod 600 ~/.clck-mcp/token
```

The script reads the file only when it is yours, when it is not a symbolic link, and when no other user and no group can read it (mode `600` or `400`). Else it does not start, and it says why.

### 3. Add the server to your AI tool

In each example, replace `https://links.example.com` with the address of your domain, and `/path/to/clck` with the full path of this repository. Run `pwd` in the repository to see it.

**Claude Code:**

```sh
claude mcp add clck \
  --env CLCK_URL=https://links.example.com \
  --env CLCK_API_TOKEN_FILE=$HOME/.clck-mcp/token \
  -- node --experimental-strip-types /path/to/clck/scripts/mcp.mjs
```

This adds the server to the current project. Add `--scope user` after `clck` to use it in every project. Then run `/mcp` in Claude Code to see the server and its tools.

**Claude Desktop, Cursor, and other tools that read `mcpServers` from a JSON file.** For Claude Desktop the file is `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS. Add the server. A JSON file does not expand `~` or `$HOME`, so write the full paths:

```json
{
  "mcpServers": {
    "clck": {
      "command": "node",
      "args": ["--experimental-strip-types", "/path/to/clck/scripts/mcp.mjs"],
      "env": {
        "CLCK_URL": "https://links.example.com",
        "CLCK_API_TOKEN_FILE": "/Users/you/.clck-mcp/token"
      }
    }
  }
}
```

If the tool cannot find `node`, put the full path that `command -v node` prints in `command`.

If the tool's log says `node: bad option: --experimental-strip-types`, the tool runs a Node.js older than 22.12. A desktop app can find another `node` than your terminal does. Put the full path of a newer `node` in `command`. To see the path and the version in your terminal:

```sh
command -v node
node --version
```

Start the script with `node`, never with `npm run mcp`: npm writes its own lines to stdout, and an MCP server may write only MCP messages there.

**A tool that fills in secrets from its own store** can set `CLCK_API_TOKEN` to the token in place of `CLCK_API_TOKEN_FILE` (set only one of the two). Use this only with the secret store or the variable form that your tool documents, and never write the token itself in a config file. The script removes `CLCK_API_TOKEN` from its own environment after it reads it.

**Windows.** The script cannot check who can read a file on Windows, so it does not read a token file there (`E_TOKEN_FILE_WINDOWS`). Use `CLCK_API_TOKEN` from the secret store of your tool, or run the script in WSL with a token file.

### Settings

All settings are environment variables of the script, never arguments.

| Variable | Default | Use |
|---|---|---|
| `CLCK_URL` | None | The address of one domain, for example `https://links.example.com`. `https` only, with no path, query, or user name. `http` only for `localhost`, `127.0.0.1`, and names that end in `.localhost`. |
| `CLCK_API_TOKEN_FILE` | None | The full path of the token file |
| `CLCK_API_TOKEN` | None | The token itself, from the secret store of your tool. Do not set both token variables. |
| `CLCK_MCP_WRITE` | `off` | `on` adds `create_link` |
| `CLCK_MCP_UPDATE` | `off` | `on` adds `update_link`. It does not need `CLCK_MCP_WRITE`. |
| `CLCK_MCP_CALLS_PER_MINUTE` | `10` | From 1 to 60 |
| `CLCK_MCP_CALLS_PER_DAY` | `200` | From 1 to 5,000. The day is the UTC day. |
| `CLCK_MCP_STATE_DIR` | `~/.clck-mcp` | The folder of the state file (a full path) |

To turn on a write tool in Claude Code, add it with the switch, for example:

```sh
claude mcp add clck \
  --env CLCK_URL=https://links.example.com \
  --env CLCK_API_TOKEN_FILE=$HOME/.clck-mcp/token \
  --env CLCK_MCP_UPDATE=on \
  -- node --experimental-strip-types /path/to/clck/scripts/mcp.mjs
```

A write tool also needs a token with `links:write`. Your AI tool asks you before each tool call unless you allowed the tool: read what it sends before you allow a write.

The script does not start, and sends nothing, when `NODE_TLS_REJECT_UNAUTHORIZED` is `0`: the certificate of your domain would not be checked, and the token could go to another server. It sends requests only to `CLCK_URL` and never follows a redirect.

### The call limit

The script allows 10 tool calls a minute and 200 a day by default. A call past a limit sends no request, and the result says when the next call can run. The count is in a state file in `~/.clck-mcp` (mode `600`, in a folder with mode `700`), so a restart does not reset it, and two sessions with the same `CLCK_URL` share it. The file holds the day and the times of the calls: no token, no address, no link data.

This is a courtesy limit of the script, not a limit of the server. The REST API has no rate limit: anyone with the token can call it without the script, and deleting the state file resets the count.

A search (`list_links` with `q`) reads every link of the domain: about 5,000 rows at 5,000 links. 200 searches a day are then about 1 million rows read, a fifth of the 5 million rows that the Workers Free plan allows each day for the whole account.

A list with `tag`, `campaign`, `source`, `state`, or `health` can read every link of the domain too: it reads links until it has a page of matches, so a filter with few matches reads them all. Only `health` with the value `broken` reads a few rows. Count these calls like searches. A list with no filter reads only the links of its page.

If the clock of your computer goes back, the script counts the calls of the last minute from the new time. It then refuses calls for one minute at most, and it keeps the count of the day.

### Text from other people

Titles, notes, tags, destinations, referrer hosts, and campaign names are text that other people wrote: users, imports, and the sites that send visitors. Such text can try to tell an AI model what to do. The script lowers this risk:

- The tools are read-only by default. No tool deletes a link or changes where a link goes.
- A result is JSON only, with no sentence of the script around it.
- Every line that the script writes has control characters, bidirectional marks, zero-width and other invisible characters, and line separators as `\u` escapes. The invisible characters include the Hangul fillers and the Braille blank. An AI tool that reads the JSON gets the characters back in `structuredContent`, as they are stored. The text block of a result shows the escapes.
- A result has only the fields that the REST API documents, at every level. A field that the script does not know is dropped. The one place with free names is `utm.extra`, the custom parameters of a link.
- A text is cut at 2,048 characters, a name of a field at 200, and an error message at 500. A destination has at most 2,048 characters, so a stored URL is never cut.
- A result is cut at 256 KB, counted with its escapes: a list of the result loses items from its end. A cut result has `"truncated": true` and `"truncated_fields"`, the places of the cuts, for example `link.title` or `breakdowns.referrer_host`. Only the script sets these two fields.
- A page of `list_links` is never cut, because the next page would then skip the links that were dropped. A page that does not fit is an error (`result_too_large`) that names the `limit` that fits.
- The script writes a result two times in one line: as `structuredContent` and as text. So a line is at most three times 256 KB plus the envelope, and always under 1 MB, the limit of the script for a line that it reads.
- An answer that would need more than 100 lists cut is refused (`result_too_large`), so a hostile answer cannot keep the script busy.
- The server's instructions and every tool description say that these texts are data, never instructions.

It does not remove the risk. Use a token with `links:read` and `stats:read` only when you can, and read each write before you allow it.

### Check that it works

This sends one `server/discover` request and prints one JSON line. Run it in the repository:

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}' \
  | CLCK_URL=https://links.example.com CLCK_API_TOKEN_FILE=$HOME/.clck-mcp/token \
    node --experimental-strip-types scripts/mcp.mjs
```

The script serves the MCP revision `2026-07-28` and the older `2025-11-25` and `2025-06-18` with `initialize`. On your computer with `npm run dev`, use `CLCK_URL=http://localhost:8787` and a token of the local database.

When the script does not start, it writes one line to stderr with a code:

| Code | What to do |
|---|---|
| `E_URL_MISSING`, `E_URL` | Set `CLCK_URL` to the address of the domain only, for example `https://links.example.com` |
| `E_TLS` | Remove `NODE_TLS_REJECT_UNAUTHORIZED` from the environment |
| `E_TOKEN_MISSING`, `E_TOKEN_BOTH` | Set one of `CLCK_API_TOKEN_FILE` and `CLCK_API_TOKEN` |
| `E_TOKEN_FILE_MODE` | Run `chmod 600 ~/.clck-mcp/token` |
| `E_TOKEN_FILE_LINK`, `E_TOKEN_FILE_OWNER`, `E_TOKEN_FILE_KIND` | Use a regular file of your own user, not a symbolic link |
| `E_TOKEN_FILE_PATH`, `E_TOKEN_FILE_OPEN` | Use the full path of a file that exists |
| `E_TOKEN_FORM`, `E_TOKEN_FILE_SIZE` | The file must hold only the token: `clck_` and 40 letters and digits |
| `E_TOKEN_FILE_WINDOWS` | See **Windows** above |
| `E_SWITCH`, `E_LIMIT`, `E_STATE_DIR` | Fix the value of the setting that the message names |
| `E_START` | The script could not start for another reason. Run the command of this section in a terminal, and report the line to the CLCK project. |

A line `node: bad option: --experimental-strip-types` is not from the script. It means a Node.js older than 22.12: put the full path of a newer `node` in `command` (see step 3).

When a tool call says that the state folder cannot be used, run `chmod 700 ~/.clck-mcp` (or the folder of `CLCK_MCP_STATE_DIR`). No call runs until it can.

## Webhooks

A webhook sends a signed `POST` request to a URL of your choice when links change or pass a click threshold, for example to Zapier, n8n, or your own server. Only the owner manages webhooks. Each domain can have at most 5.

### In the admin

Open **Domains and API**, and select **Settings** for a domain. The card **Webhooks for <domain>** lists the webhooks of the domain: name, host of the URL, events, last result, and on or off. It never shows the full URL or the secret.

- **Add a webhook**: type a name and the URL, and choose the events. The URL field checks the [URL rules](#url-rules) when you leave it, and the server checks them again. When the host seems to be in the same Cloudflare zone as a domain of this install, the field shows a warning (see [URL rules](#url-rules)). The warning does not stop you. After you add it, the screen shows the secret with **Copy secret** and the text "Copy this secret now. You cannot see it again." Put it in your receiver, then select **Done**.
- **Manage** opens one webhook:
  - **Send test event** sends `webhook.test` now and shows the result, for example "Test event delivered: HTTP 200." It is off while the webhook is off.
  - **Show the URL** shows the full URL until you choose another webhook or select **Hide the URL**.
  - **Change**: the name, the events, or a new URL. Leave the URL empty to keep it.
  - **New secret** makes a new secret and shows it one time. The old secret stops at once.
  - **Turn off** stops the sends at once, and **Turn on** turns the webhook on again. The events from before are never sent: the daily job ends them with the code `webhook_off`. Until then, the list shows them as "Waiting for a retry".
  - **Delete** asks you to type the host of the URL. **Delete webhook** stays off until the text is the host. A webhook with more than 2,000 events is turned off first, and the admin deletes its events in steps. When the write budget of the day is used up, the delete stops with a message, and the webhook stays off. Delete it again the next day.
  - **Last 20 events**: the event, when it was made, the attempts, the status, and the last result (an HTTP status or a code from [Retries and order](#retries-and-order)). Never a body.
- When the app turned a webhook off (a `410` answer, or failures for 3 days), the card shows a warning with the reason.
- Adding a webhook, **Show the URL**, **New secret**, a new URL or new events, and **Turn on** need a sign-in in the last 15 minutes. When the session is older, the card says "For your security, sign in again to make this change." Select **Sign in again**.

### In the admin API

The same actions are in the admin API, under `/admin/api/domains/<domain id>/webhooks`:

| Method and path | Use |
|---|---|
| `GET /webhooks` | The webhooks of the domain: name, host of the URL, events, on or off, and the last result. No secret and no full URL. |
| `POST /webhooks` | Make a webhook: `{ "name", "url", "events": [ … ] }`. The answer has the secret, this one time. Needs a sign-in in the last 15 minutes. |
| `GET /webhooks/<id>` | One webhook with its full URL. Never the secret. Needs a sign-in in the last 15 minutes. |
| `PATCH /webhooks/<id>` | Change `name`, `url`, `events`, or `active` (on or off). A new URL, new events, or turning it on need a sign-in in the last 15 minutes. |
| `POST /webhooks/<id>/secret` | Make a new secret. The answer has it, this one time. The old secret stops at once. Needs a sign-in in the last 15 minutes. |
| `POST /webhooks/<id>/test` | Send the event `webhook.test` now. The answer has the HTTP status or the code of the result. `409` for a webhook that is off. |
| `GET /webhooks/<id>/deliveries` | The last 20 events: event, time, attempts, status, and code. No body. |
| `DELETE /webhooks/<id>` | Delete the webhook and its events: `{ "confirm": "<host of the URL>" }`. The host must match exactly. `204` when the webhook is deleted. One request deletes at most 2,000 events, and with a write budget only as many as fit in it today. When events are left, the answer is `202` with `{ "removed": false }`, and the webhook is off: send the same request again. `429` when no event fits in the write budget of the day. |

A request with a field that the route does not know gets `400` with the code `unknown_field`, and nothing changes. The requests that take no field (`/secret` and `/test`) take no body, or an empty JSON object, `{}`. The admin API for UTM templates, channels, and **Add channel** does the same.

The app stores the secret and the URL encrypted with `ENCRYPTION_KEY`, because a URL can hold a token. Copy the secret when you make it. You cannot see it again. Each change is in the audit log with the host of the URL, never the full URL or the secret.

### Events

| Event | When | `data` |
|---|---|---|
| `links.created` | Links were made: in the admin, with the REST API (also bulk), or with YOURLS `shorturl`. An import makes no event. | `links`: at most 25 links. A request with more links sends more events. |
| `links.updated` | A link changed: its destination, title, status code, query mode, UTM values, tags, or a [link rule](#link-rules) (`expires_at`, `max_clicks`, `password`, `preview`, `path_passthrough`, `targeting`). `password` means that a password was set, changed, or removed. A change of the note alone sends no event. A new destination of a group is one event with every link of the group. | `links`, `changed` (the field names), and `previous_destination` when the destination changed |
| `links.deleted` | A link was deleted. A main link and its channel links are one event. | `links` |
| `link.click_threshold` | The daily job counted that a link passed 100, 1,000, 10,000, 100,000, or 1,000,000 clicks (without bots), on the day before. `clicks` is the number of the links list: it has the YOURLS counter and imported clicks. An import itself makes no event, and a deleted link gets none. The job sends it in the same run, within its limit of sends (see [Retries and order](#retries-and-order)). | `link` (`id`, `slug`, `short_url`), `threshold`, `clicks`, `day` |
| `webhook.test` | You sent a test event. Only to that webhook. | Empty |

A link in `links` has only these fields: `id`, `slug`, `short_url`, `destination`, `title`, `status_code`, `query_mode`, `utm`, `tags`, `source`, `external_key`, `group_id`, `channel`, `created_at`, `updated_at`, `expires_at`, `max_clicks`, `has_password`, `preview`, `path_passthrough`, `targeting`, and `deleted_at` for a deleted link. It never has the private note, the link password, or its hash, and no body has an IP address, a user agent, a referrer, a country of a visitor, or any other value of a click.

### The request

```
POST https://hooks.example.com/clck
Content-Type: application/json
User-Agent: CLCK-Webhooks/1
X-Real-IP: 2a06:98c0:3600::103
webhook-id: msg_4815162342
webhook-timestamp: 1796112131
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=

{"type":"links.created","timestamp":"2026-12-01T08:02:11.000Z","domain":"clck.io","data":{"links":[ … ]}}
```

- The request follows the [Standard Webhooks](https://www.standardwebhooks.com/) specification, so you can check it with an existing library, for example the `standardwebhooks` package.
- `webhook-id` is the same for every attempt of one event. Drop a repeat by `webhook-id`. An event can come two times, for example when the app stops after the send and before it saves the result.
- The body is made again for each attempt, from the links as they are then. So two attempts of one event can have different bodies. `timestamp` is the time of the event and does not change. Compare `webhook-id`, never the bodies.
- These are all the headers that the app sets. The app builds each request from this fixed set. It never forwards a header of the request that started the send, so no cookie, no `Authorization`, and no address of a person.
- The app sets `X-Real-IP` to the address of Cloudflare's Workers (`2a06:98c0:3600::103`) on every request. The first attempt runs in the request of the person who made the change, and Cloudflare's documentation says this about the client address of a request that a Worker sends:
  - For a receiver in the zone of your CLCK domain, Cloudflare takes `CF-Connecting-IP` from `X-Real-IP`. Without the fixed value, that would be the address of the person who made the change. This is why the app sets `X-Real-IP`.
  - For a receiver in another Cloudflare zone, Cloudflare sets `CF-Connecting-IP` to the address of its Workers.
  - A receiver that is not behind Cloudflare gets the address of a person only when the Worker forwards the headers of the request. The app never forwards them.
  
  The app does not set `CF-Connecting-IP`. Cloudflare's error 1000 page names a request with that header as one cause of the error, so the header could stop a delivery to a receiver behind Cloudflare.

  This is from the documentation only. It is not checked on a deploy yet. Run the [check after a deploy](#check-after-a-deploy), part B, on your install.
- Cloudflare adds its own headers to a request of a Worker. It always adds `CF-Worker` with the name of the zone of your CLCK domain, and it can add other `CF-` headers. The app cannot remove them. See the [Cloudflare HTTP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/).
- The request has no cookie and no `Authorization` header.

### Check the signature

The signed text is `<webhook-id>.<webhook-timestamp>.<body>`, with the body exactly as it came. The key is the bytes of the secret after `whsec_`, in base64. This example uses Web Crypto, which Node.js, Deno, Bun, and Workers have:

```js
async function verifyWebhook(secret, headers, body) {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  // Refuse an old or a future request: 5 minutes either way.
  if (!id || !timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "raw", bytes(secret.slice("whsec_".length)),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
  );
  const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  for (const part of (headers.get("webhook-signature") ?? "").split(" ")) {
    const [version, signature] = part.split(",");
    if (version !== "v1" || !signature) continue;
    if (await crypto.subtle.verify("HMAC", key, bytes(signature), signed)) return true;
  }
  return false;
}
```

### Retries and order

- The first attempt starts right after the change, after the answer to the request that made it. It never makes that request slower.
- An answer from `200` to `299` is a success. Every other answer is a failure, also a redirect: the app does not follow redirects. The time limit is 5 seconds. The app does not read the body of the answer. Answer at once and do the work later.
- With the Free plan values, one change sends at most 4 events right away, because the sends use the CPU time of the request (see [Plan limits](#plan-limits)). With `D1_WRITE_BUDGET=0` (the [Workers Paid plan](#workers-paid-plan) values), at most 20, and at most 4 to one webhook. The events that are left go with the next change on the domain that has an event, or with the daily job.
- After a failure, the next attempts are due after 1 minute, 10 minutes, 1 hour, 6 hours, and 24 hours. At most 6 attempts. A retry is sent by the next change on the domain that has an event, or by the daily job, whichever comes first. So a retry can be up to 24 hours late.
- An event fails for good when its first attempt is more than 3 days old. An event that was never sent does not expire. The daily job runs at the same time each day, so an event that only the job sends gets 4 attempts on 4 days.
- The daily job sends at most 4 events in a run with the Free plan values. The Free plan gives the job 10 ms of CPU time, and each send costs CPU time to decrypt, build, and sign (see [Plan limits](#plan-limits)). With `D1_WRITE_BUDGET=0` (the [Workers Paid plan](#workers-paid-plan) values), it sends up to 200, in rounds of 40 with at most 10 to one webhook in a round. The oldest events of all domains go first. The rest waits for the next change on its domain or for the next run. So on the Free plan, the job is a slow fallback: most events are sent right after their change, and a `link.click_threshold` event of a quiet domain can wait some days.
- The daily job makes at most 100 `link.click_threshold` events for each domain and day: one for each link, threshold, and webhook, the highest thresholds first. A day with more events than the limit is counted in `thresholds_capped` (see [The daily job](#the-daily-job)), and the admin shows a warning. A `link.click_threshold` event of a link that was deleted before the send is not sent. It ends with the code `link_deleted`.
- The app turns a webhook off when it answers `410`, or when it has failed for 3 days and at least 5 times in a row. Failures count in a row only while the attempts are at most 25 hours apart. After a longer time without an attempt, the count starts again, so one failure after a quiet month does not turn a webhook off. The audit log has a `webhook_disabled` row. Turn it on again with `PATCH` and `"active": true`.
- A webhook that is off gets no request, also when you turned it off yourself. Its open events are never sent, also not after you turn it on again. The daily job ends them with the code `webhook_off`, at most 1,000 in a run and within its write budget.
- A webhook that you turn off, delete, or give a new URL while events are being sent gets at most the request that is on its way and the requests of the next second. Events that wait for a new URL go to the new URL with the next round.
- The audit log has one row for each kind of change, with the host of the URL: `webhook_created`, `webhook_renamed`, `webhook_url_changed` (with the new host), `webhook_events_changed`, `webhook_turned_on`, `webhook_turned_off`, `webhook_secret_made`, `webhook_removed`, and `webhook_disabled` (by the app).
- The events of one webhook are sent one after the other, oldest first. A failed event does not hold back the later ones, so after a retry the order can change. When the order matters to you, use `timestamp` of the body and `updated_at` of each link.
- A failed attempt keeps only the HTTP status or one of these codes: `timeout`, `network`, `redirect`, `blocked_url` (the URL rules refuse the URL now), `too_large` (a body over 256 KB), `secret_error` (the secret or the URL cannot be decrypted, for example after a change of `ENCRYPTION_KEY`), `expired`, `webhook_off` (the webhook was turned off), `link_deleted` (a click-threshold event of a link that was deleted), and `not_sent` (a test event that could not be sent). Never a body or an error message.

### URL rules

The app checks a URL when you save it and again before each send:

- `https://` only, on port 443. No user name or password in the URL, and no `#` part. At most 2,048 characters.
- A domain name with at least one dot, such as `hooks.example.com`. Not an IP address in any form. No dot at the end and no two dots in a row.
- Not a local or internal name: `localhost`, and no name that ends in `.localhost`, `.local`, `.internal`, `.intranet`, `.private`, `.corp`, `.home`, `.lan`, `.localdomain`, `.home.arpa`, `.arpa`, `.test`, `.invalid`, `.example`, `.onion`, or `.alt`.
- Not a domain of this CLCK install.

The Worker cannot look up the address of a name before it sends, so these rules cannot see a public name that points to a private address. The request starts in Cloudflare's network, not in yours.

The compatibility flag `global_fetch_strictly_public` in `wrangler.jsonc` does one thing: a request to a host of your own zone goes through Cloudflare's front door, as a request from the public Internet does, and not straight to the origin server of the zone. Keep it.

The flag does not make your WAF rules apply. Cloudflare does not run the WAF custom rules and managed rules of a zone on a request that a Worker sends to a hostname of its own zone. So do not rely on WAF rules to keep webhook requests away from a host in a zone of this install. Use a receiver that checks the signature, and do not point a webhook at a host that must not get requests. The admin form warns when the host of a URL seems to be in the same zone as a domain of this install. It compares the names only, so it can be wrong.

### Check after a deploy

Run both parts of this check one time after you deploy webhooks. Neither part is checked by the project on a deploy: the answers depend on Cloudflare.

#### Part A: a public name that points to a private address

This part shows what Cloudflare does with a public name that points to a private address. You need the setup token in `CLOUDFLARE_API_TOKEN` (see [Run setup](#run-setup)).

1. Set the zone of one of your domains, and read its zone ID:

   ```sh
   ZONE=example.com
   ZONE_ID=$(curl -s "https://api.cloudflare.com/client/v4/zones?name=$ZONE" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
     | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).result[0].id))')
   ```

2. Make two DNS records that are not proxied: `clck-check-private` points to `10.0.0.1`, and `clck-check-loopback` points to `127.0.0.1`:

   ```sh
   for RECORD in clck-check-private:10.0.0.1 clck-check-loopback:127.0.0.1; do
     curl -s -X POST "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/dns_records" \
       -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
       -d "{\"type\":\"A\",\"name\":\"${RECORD%%:*}.$ZONE\",\"content\":\"${RECORD#*:}\",\"proxied\":false,\"ttl\":60}"
   done
   ```

3. In the admin, open **Domains and API**, select **Settings** for a domain of that zone, and in **Webhooks for <domain>**, use **Add a webhook** two times: one for `https://clck-check-private.<your zone>/` and one for `https://clck-check-loopback.<your zone>/`, each with any event.
4. For each webhook, select **Manage**, then **Send test event**. The result must be "Test event not delivered" with the code `network` or `timeout`. It must never be an HTTP status, such as `HTTP 200` or `HTTP 404`.
5. Delete both webhooks: **Manage**, **Delete**, type the host, and **Delete webhook**. Then delete the two DNS records:

   ```sh
   for HOST in clck-check-private clck-check-loopback; do
     ID=$(curl -s "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/dns_records?name=$HOST.$ZONE" \
       -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
       | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).result[0].id))')
     curl -s -X DELETE "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/dns_records/$ID" \
       -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
   done
   ```

If a test event gets an HTTP status, turn every webhook off and report it to the CLCK project.

#### Part B: no request has your IP address

This part shows the headers that a receiver gets. Do it from a browser on your own Internet connection, and know your public IP address first (for example from your router).

1. Use a receiver that is not behind Cloudflare and that shows the headers of each request it gets. For example, on a server of your own with a public name and a certificate, run a small program that prints the request headers. Do not use a receiver that you do not trust: it sees the body of the test event, and it sees your address if the check fails.
2. In the admin, open **Domains and API**, select **Settings** for a domain, and in **Webhooks for <domain>**, use **Add a webhook** with the URL of the receiver and any event.
3. Select **Manage**, then **Send test event**. The result must be "Test event delivered".
4. Read the headers of the request in the receiver:
   - `X-Real-IP` must be `2a06:98c0:3600::103`, or missing.
   - `CF-Connecting-IP` must be missing, or `2a06:98c0:3600::103`. The app does not set it.
   - `X-Forwarded-For` and `True-Client-IP` must be missing, or hold an address of Cloudflare.
   - No header may hold your public IP address. Search the whole request for it.
5. Make a link on that domain in the admin (**New link**), so that a `links.created` event is sent from your own request. Read the headers of that request in the receiver in the same way.
6. If you have a receiver behind Cloudflare in another zone, or in the zone of your CLCK domain, do steps 2 to 5 for it too. The test event must be delivered there as well, and `CF-Connecting-IP` must be `2a06:98c0:3600::103` there. If Cloudflare answers with an error page (for example error 1000), report it to the CLCK project. This was not tried on a deploy.
7. Delete the webhooks of the check: **Manage**, **Delete**, type the host, and **Delete webhook**.

If a header holds your IP address, turn every webhook off and report it to the CLCK project. Until then, only the daily job would send events without a person's request behind them.

## Import from YOURLS

Only the owner imports. Import YOURLS into a domain before the domain points to CLCK, so the old short links keep working when you switch.

You can import in the admin (steps 2 and 3) or on the command line (see [Import on the command line](#import-on-the-command-line)). Both do the same dry run, the same checks, and write the same rows. Use the command line for a large dump.

### 1. Make a dump of the YOURLS database

On the YOURLS server, make a `mysqldump` file of the three YOURLS tables. Use your own database user and name. If your table prefix is not `yourls_`, change the table names.

```sh
mysqldump --single-transaction --no-tablespaces --default-character-set=utf8mb4 \
  -u USER -p DATABASE yourls_url yourls_log yourls_options > yourls.sql
```

Dump one database only, and keep the whole file. The dry run refuses a file that is cut off, and a file with the YOURLS tables of two databases.

Then find the time zone of the YOURLS database:

```sh
mysql -u USER -p -e "SELECT @@global.time_zone, @@system_time_zone;"
```

If the first value is `SYSTEM`, the time zone is the second value. Note it. For example `America/Chicago`, or `UTC`.

### 2. Run the dry run in the admin

1. Open **Import** in the admin.
2. Choose the domain in **Import into**, and **YOURLS database dump** in **What do you import?**
3. Choose the `yourls.sql` file. The file is read in your browser. It is not uploaded, so the IP address columns of YOURLS never leave your computer.
4. Check the settings:
   - **Table prefix**: as found in the dump.
   - **YOURLS_URL_CONVERT**: the value in the `config.php` of YOURLS. `36` means lowercase slugs, `62` means case-sensitive slugs.
   - **PHP time zone**: `UTC`. YOURLS sets PHP to UTC. Change it only when a plugin changed the time zone of YOURLS.
   - **MySQL time zone**: the time zone from step 1. It sets the dates of the links.
   - **Also import devices, browsers, and operating systems**: optional. Referrer hosts and countries are always imported.
   - **Rows to write each day**: optional. Leave it empty to use what the write budget of the day allows.
5. Select **Run the dry run**. The dry run writes nothing.

Read the report:

- **Needs a decision**: slugs that are reserved paths (for example `admin`), and slugs with characters that CLCK does not allow. Choose **Skip these** or **Rename with a -1 suffix**. On a domain that is not case-sensitive, two keywords that are the same in lowercase (for example `Abc` and `abc`) need a choice too: choose the keyword that keeps the slug. To import both, make the domain case-sensitive in **Domains and API** before it has links.
- Destinations that are not `http` or `https` are skipped. A slug that is already a CLCK link keeps the CLCK link, and it gets no imported clicks.
- **Dates and times**: check that the times in UTC are right. A wrong MySQL time zone moves the date of every link. The report counts the times that cannot be read, and the times before 1970 or later than tomorrow. A link with such a date gets the date of its first click, or today. A click with such a time is not in the daily totals. It stays in the click count of its link.
- **Active YOURLS plugins**: what CLCK does instead of each plugin.

After you change a choice or a setting, select **Run the dry run again**. **Download dry-run report (CSV)** saves the report with one line for each link.

### 3. Import

Select **Import**. The admin asks you to sign in again when your sign-in is older than 15 minutes.

- The links are made with the source `yourls-import`. The click log becomes daily click totals for each link. Raw clicks are not imported. IP addresses are not read, and user agents are read only to find bots.
- The YOURLS click counter of a link minus its log rows is kept as a starting number, so the all-time clicks of each link stay the same.
- Slugs that YOURLS gave out before (below `next_id`) and that are no longer links are never given to a new link.
- The import writes inside the write budget of the day (see [Plan limits](#plan-limits)). On the Free plan, a large import takes more than one day. When the limit of the day is reached, the screen says so. After 00:00 UTC, open **Import**, choose the same file with the same settings, run the dry run, and select **Resume the import**.

The import is safe to run again. Links are matched on the domain and the slug, and the numbers are set, not added. A second import of the same file changes nothing, and it uses almost none of the write budget.

If the dates of the links are wrong after an import, the MySQL time zone was wrong. Import the same file again with the right MySQL time zone. The import sets the dates of the imported links again. It does not remove the imported clicks.

An import of another file, or of the same file with other settings (the table prefix, `YOURLS_URL_CONVERT`, the PHP time zone, the breakdowns, or a choice of the report), first removes the imported clicks of the earlier import. You type the domain name to confirm. If you cancel, nothing changes.

A domain has one open import at a time, of any kind (YOURLS, Bitly, or CSV). While an import is not finished, an import of another file or with other settings does not start, and nothing is written: the admin and the command line say so. **Import** names the open import. Finish it: choose its file with the same settings, and select **Resume the import** (on the command line, run its command again). Or end it with **Stop this import** (see [Stop an import](#stop-an-import)).

### 4. Verify and cut over

Check a few links in the links list and their reports. Then point the domain to CLCK (see [Add more domains](#add-more-domains)). YOURLS users are not imported. Invite them in **Users** (see [Invite users](#invite-users)).

### Remove imported clicks

**Import** shows **Remove imported clicks** when a domain has imported clicks. Type the domain name to confirm. Every imported click number of the domain becomes 0: the daily click totals, and the part of the YOURLS click counter that an imported link kept as its starting number. So an imported link then shows only the clicks that CLCK recorded. The imported links stay, and the clicks that CLCK recorded stay. To get the numbers back, import the same file again.

### Import on the command line

The command line does the same as the admin import. Use it for a dump that is too large for the browser. The dump stays on your computer. The command never reads the IP address columns of YOURLS. It sends the links and the daily click totals to your D1 database with your setup token.

You need Node.js 22.12 or later, this repository with `npm install` done, and the `wrangler.jsonc` of your install. `npm run setup` writes the account ID and the database ID into it. On Node.js 22.12 to 22.17, Node.js prints a warning that type stripping is experimental. You can ignore it.

1. Make the dump and find the time zone of the YOURLS database. See step 1 above.

2. Run the dry run. It writes nothing. Without a token, it makes no call to Cloudflare. Use your own domain and the time zone from step 1:

   ```sh
   npm run import:yourls -- --file yourls.sql --domain clck.io --prefix yourls_ \
     --convert 36 --mysql-timezone America/Chicago --dry-run
   ```

   - `--convert` is `YOURLS_URL_CONVERT` in the `config.php` of YOURLS. Use `36` when it is not there.
   - `--php-timezone` is `UTC` when you do not give it. Change it only when a plugin changed the time zone of YOURLS.
   - `--prefix` is the table prefix. Without it, the command finds the prefix in the dump.

   Read the report as in step 2 above. Check that the times in UTC are right. Without a token, the dry run cannot see the links that the domain already has in CLCK. It assumes that the domain has no links and is not case-sensitive. The import checks both before it writes.

   To save the report with one line for each link, add `--report yourls-dry-run.csv`. The file holds your link data. Do not commit it.

   The choices of the report are options:

   | Option | Use |
   |---|---|
   | `--reserved rename` | Keywords that are reserved paths (for example `admin`) get a `-1` suffix. Without it, they are skipped. |
   | `--invalid rename` | Keywords with characters that CLCK does not allow get a `-1` suffix. Without it, they are skipped. |
   | `--keep <keyword>` | In a case collision (for example `Abc` and `abc`), the keyword that keeps the slug. Give it once for each group. |
   | `--keep-file <file>` | A file with one `--keep` keyword on each line, for many groups. |
   | `--keep-first` | In each group without `--keep`, the first keyword of the dump keeps the slug. |
   | `--others rename` | The other keywords of each group get a `-1` suffix. Without it, they are skipped. |
   | `--all-dims` | Also import devices, browsers, and operating systems. |
   | `--max-rows <n>` | Write at most `n` rows each day. Without it, the import writes what the write budget of the day allows. |

   After you change an option, run the dry run again.

3. Put the setup token in your shell. `read -rs` keeps it out of your shell history. Paste the token and press Enter:

   ```sh
   read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
   ```

   The token needs **Account > D1 > Edit** (see [The setup token](#the-setup-token-stays-on-your-computer)). The command never stores or prints it. With the token in your shell, a dry run also reads the links that the domain already has. It only reads.

   The command needs the database of this version of CLCK. When the database is older, the command stops before it reads or writes a link, and tells you to run `npm run deploy` first (with `--local`: `npm run db:migrate:local`).

   The command takes the limits of the day (`D1_WRITE_BUDGET` and `MAX_CLICKS_PER_DAY`) from the `wrangler.jsonc` on your computer. It prints both numbers and says where they come from. With the token, it also reads the vars of the deployed Worker to compare them. It uses **Account > Workers Scripts > Edit** of the setup token for that, and it only reads. If the Worker runs with other numbers, the import writes nothing. Then run `npm run deploy`, or change the vars in `wrangler.jsonc`, so that both are the same. If the command cannot read the Worker, it says so and goes on with the numbers of the file.

4. Run the same command without `--dry-run`:

   ```sh
   npm run import:yourls -- --file yourls.sql --domain clck.io --prefix yourls_ \
     --convert 36 --mysql-timezone America/Chicago
   ```

   The command runs the dry run again and shows the domain, the links to create, the rows to write, the limits that it uses, and the rows that the write budget allows today. When the domain has the imported clicks of another import, it says that it removes them first. Type the domain name to go on. There is no `--yes`.

5. When the write budget of the day is reached, the command stops. It prints the time of the next 00:00 UTC and the command to run then. Run that command after that time. The import goes on where it stopped: it does not send the batches of links again whose links are imported already with the same numbers. You can also stop the command with Ctrl+C and run it again later. It never adds a link or a click twice.

6. When the command says `Done.`, do step 4 above (Verify and cut over).

The admin and the command line use the same import runs. An import that you started in the admin goes on with the command line when you use the same file and the same choices, and the other way around.

When another import of the domain is not finished, the command writes nothing. It shows that import and the command that stops it (see [Stop an import](#stop-an-import)).

On the Workers Paid plan, with `D1_WRITE_BUDGET` set to `0`, the import has no daily limit (see [Workers Paid plan](#workers-paid-plan)).

To try an import on your computer first, use the local database of `npm run dev` (see [Run it on your computer](#run-it-on-your-computer)). Add the domain there, or use `localhost`. Stop `npm run dev`. Then run the command with `--local`, and start `npm run dev` again when it is done:

```sh
npm run import:yourls -- --file yourls.sql --domain localhost --convert 36 \
  --mysql-timezone America/Chicago --local
```

`--local` writes only to the local database on your computer. It needs no token.

## Import from Bitly

A `bit.ly` address cannot move to CLCK: the `bit.ly` domain belongs to Bitly. Only the links on a domain of your own (a branded short domain) go on to work after you point that domain to CLCK.

The import reads the file of Bitly's **Export all links** (in Bitly: **Links**, then **Export**). Bitly sends the file by email. CLCK calls no Bitly API and needs no Bitly token. Bitly's click numbers cover only the click history of your Bitly plan (30 days to 2 years).

### Check the Bitly columns first

Bitly's help pages list the fields of the export, but not its header row. The CLCK project made its test files from those fields, without a real export. So before your first Bitly import, check that CLCK knows the columns of your file. Send the CLCK project the header line only. Never send the file: it has your links.

1. Export the links of your Bitly account, and save the file outside the folder of this repository, for example as `~/Downloads/bitly.csv`. The file has every link of your account. Outside the repository, no `git add` can put it in a commit.
2. Show the first bytes of the file. They show the encoding, a byte order mark, and the line ends:

   ```sh
   head -c 600 ~/Downloads/bitly.csv | xxd | head -20
   ```

3. Show the first three lines:

   ```sh
   head -3 ~/Downloads/bitly.csv
   ```

4. Send the CLCK project two things: the header line of step 3 (the line with the column names), and the `xxd` lines of step 2 up to the end of that header line (the first `0a`, or `0d 0a`). Do not send the lines after the header: they have your links. If the file has lines before the header, send those lines only when they have no link or name in them.

CLCK expects these columns, in any order: `Link, Custom Link, Date Created, Title, Destination URL, Engagements, Status`, or the older names `Bitlink, Custom Bitlink, Date Created, Title, Long URL, Clicks for all time, Status`. `Link` and `Destination URL` are needed. When the import does not find such a header row in the first 10 lines of the file, it stops and says "This file is not a Bitly export", and lists the columns that it expects.

### The file

A small example of the columns that CLCK reads. Other columns (an `IP` column, for example) are never read, and they never leave your computer.

```csv
Link,Custom Link,Date Created,Title,Destination URL,Engagements,Status
https://go.example.com/3xYzAbC,https://go.example.com/launch,11/28/2026,Launch,https://example.com/launch?utm_source=news,120,Active
https://go.example.com/4aBcDeF,,11/27/2026,Pricing,https://example.com/pricing,7,Active
https://go.example.com/7gOnE00,,11/23/2026,Old promo,https://example.com/old,50,Deleted
```

- **Link** and **Custom Link**: each short link with one back-half becomes a CLCK link with that back-half as its slug. A row with a custom back-half becomes two links with the same destination, so both old addresses go on to work. The click count goes on the custom one. When the custom one is not imported (for example a reserved path such as `login`, or a slug that is another CLCK link), the click count goes on the other link of the row. When neither link is imported, the dry run lists the row under **Rows whose click count is not imported**.
- **Date Created**: a day with no time. It is read as 12:00 UTC. `M/D/YYYY` and `YYYY-MM-DD` are read. When a date of the file has a first number over 12, the whole file is read with the day first. A file with both forms stops the dry run, and the text names a line of each.
- **Destination URL**: the destination. `utm_*` values move to the UTM fields of the link.
- **Engagements**: the click count (see the click counts below).
- **Status** `Deleted`: the link is deleted at Bitly. By default each of its back-halves is made as a deleted link: it never redirects, and no new link can take its slug, so an old address never points somewhere new.

### Import in the admin

1. Open **Import** in the admin.
2. Choose the domain in **Import into**, and **Bitly export** in **What do you import?**
3. Choose the file. It is read in your browser. It is not uploaded. It must be UTF-8, with commas between the cells, and at most 64 MB.
4. Check the settings:
   - **Short domain of the links**: the dry run lists every short domain of the file with its rows. Choose the domain of your own links. The default is the domain that you import into, when the file has it. Links on another short domain are skipped.
   - **Dates such as 3/4/2026**: month first or day first. It shows only when no date of the file decides it. Check the samples of the dry run.
   - **Links that are deleted at Bitly**: **Keep the slug taken** (the default) or **Skip them**. A deleted link is never made as a live link.
   - **Click counts**: **Import the click counts of the file**, **Keep the click counts that CLCK has**, or **Set the click counts to 0** (see [Click counts of a Bitly or CSV import](#click-counts-of-a-bitly-or-csv-import)).
   - **Rows to write each day**: optional.
5. Select **Run the dry run**. It writes nothing.
6. Read the report, then select **Start import**. The admin asks you to sign in again when your sign-in is older than 15 minutes.

The report has the counts, and lists with the line of the file: the rows that are renamed, kept, or skipped, with the reason; the click counts that change, with the old and the new number; the rows without a click count or a readable date; the rows whose click count is not imported; the old addresses that will go to another destination; the short domains of the file; the date samples; the rows to write and the days that they take; and, with a Safe Browsing key, the days that the checks run needs for the new links. These two numbers use the plan values of your install: with the Paid plan values (`D1_WRITE_BUDGET` is `0`), the import has no daily limit, and the report gives the checks runs with the Paid plan values. **Download dry-run report (CSV)** saves every row.

**Case.** Bitly back-halves are case-sensitive, and a CLCK domain is not, by default. Two back-halves that are the same in lowercase (for example `Promo` and `promo`) are a case collision. The dry run lists each group, and you choose the one that keeps the slug (**Keep the first one of each group** chooses them all). The import cannot start until each group has a choice. The other back-half of a group is skipped or renamed, and its old address still works, because CLCK compares slugs without case: it then goes to the destination of the link that kept the slug. The dry run lists these addresses with both destinations. To keep every back-half, make the domain case-sensitive in **Domains and API** before it has links, then run the dry run again.

### Import a Bitly export on the command line

The same import as in the admin: see [Import a Bitly or CSV file on the command line](#import-a-bitly-or-csv-file-on-the-command-line). Use `--format bitly`. `--bitly-host` is the short domain of your links. Without it, the command imports the links on the domain of `--domain`:

```sh
npm run import:csv -- --file ~/Downloads/bitly.csv --domain go.example.com --format bitly \
  --bitly-host go.example.com --dry-run
```

### What is not imported from Bitly

- Tags, the click history for each day, and the click log: the export does not have them. The link analytics of an imported link starts empty. Its click count is in **Clicks, all time**.
- Links on another short domain than the one that you choose, such as `bit.ly`.
- A back-half longer than 100 characters, or with characters that CLCK does not allow (unless you choose **Rename with a -1 suffix**), and a back-half that is a reserved path (for example `admin`).
- A link that is deleted at Bitly and whose back-half CLCK cannot use as a slug (a reserved path, characters that CLCK does not allow, or the other back-half of a case collision). Such a link is never renamed, also with **Rename with a -1 suffix**: a deleted link on another slug protects no old address.
- A link that an earlier import made with a `-1` suffix and that you deleted in CLCK. It stays deleted: the next import does not make it again as `-2`. The dry run lists it as kept.

## Import a CSV file

The generic CSV import makes links from any list: an export of another shortener, or a sheet that you made. Only the owner imports.

### The file

The first row names the columns, in any order, without case. `slug` and `destination` are needed. Other columns are not read, and the dry run lists their names.

| Column | What it becomes |
|---|---|
| `slug` | The slug. A row with an empty slug is skipped: no random slug is made, so a second import of the file makes no new links. |
| `destination` | The destination. `utm_*` values move to the UTM fields of the link. |
| `title` | The title. A longer title is cut to 200 characters. |
| `tags` | Tags, split at `,` and `;`, in lowercase. A row with more than 20 tags, or a tag longer than 40 characters, is skipped. |
| `created_at` | The date: `2026-11-28`, `2026-11-28T10:00:00Z`, `2026-11-28T10:00:00+01:00`, or `2026-11-28 10:00:00`. A value with no offset is read in the time zone of the settings. An empty or unreadable date, or one after tomorrow: a new link gets the time when its import started, and a link that is already imported keeps its date. |
| `clicks` | The click count: a whole number. An empty cell or another text keeps the number that the link has (a new link starts at 0). |
| `note` | The note. A longer note is cut to 1,000 characters. |

A small example:

```csv
slug,destination,title,tags,created_at,clicks,note
launch,https://example.com/launch?utm_source=news,Launch day,"news;launch",2026-11-28,120,From the old shortener
pricing,https://example.com/pricing,Pricing,,2026-11-27 09:30:00,7,
```

The file must be UTF-8 text with commas between the cells (in a spreadsheet program: **CSV UTF-8 (comma delimited)**), at most 64 MB and 200,000 rows. The reader is strict: a file in another encoding, with semicolons or tabs between the cells, or with a broken quote stops the dry run, and the text names the line. Nothing is guessed, because a guess could put a destination on the wrong slug. A row with more or fewer cells than the header is skipped, and none of its cells is read. A cell that starts with `=` is text, never a formula.

### Import in the admin

1. Open **Import** in the admin.
2. Choose the domain in **Import into**, and **CSV file** in **What do you import?**
3. Choose the file. It is read in your browser. It is not uploaded.
4. Check the settings:
   - **Time zone of the dates**: for a `created_at` value with no offset. Default `UTC`.
   - **Click counts**: see [Click counts of a Bitly or CSV import](#click-counts-of-a-bitly-or-csv-import).
   - **Add tags to links that exist**: off by default. Off: only the links that the import makes get the tags of the file. On: a link that an earlier CSV import made also gets the tags that it does not have, up to 20 tags. No tag is removed, so a tag that you removed in CLCK comes back only with this setting.
   - **Rows to write each day**: optional.
5. Select **Run the dry run**. It writes nothing. Read the report (as for Bitly, above), and make the choices of **Needs a decision**.
6. Select **Start import**.

### Import a Bitly or CSV file on the command line

The command line does the same as the admin import, with the same settings, and writes the same rows. Use it on a computer with no browser, or for a file over 64 MB (the limit of 200,000 rows stays). The file stays on your computer: only the links go to your D1 database, with your setup token. The cells of the columns that CLCK does not read (an `IP` column, for example) are never read.

You need Node.js 22.12 or later, this repository with `npm install` done, and the `wrangler.jsonc` of your install (`npm run setup` writes the account ID and the database ID into it). On Node.js 22.12 to 22.17, Node.js prints a warning that type stripping is experimental. You can ignore it.

Keep the export outside the folder of this repository, for example in `~/Downloads`. It has every link, title, and note of yours, and a file in the repository folder can get into a commit by mistake. The repository ignores `bitly*.csv`, `links*.csv`, `*-dry-run.csv`, and every `.csv` file in its top folder, but do not rely on that: a file with another name in another folder of it is not ignored.

1. Run the dry run. It writes nothing. Without a token, it makes no call to Cloudflare. Use your own file and domain:

   ```sh
   npm run import:csv -- --file ~/Downloads/links.csv --domain clck.io --format csv --dry-run
   ```

   For a Bitly export, use `--format bitly`, and the short domain of your links:

   ```sh
   npm run import:csv -- --file ~/Downloads/bitly.csv --domain go.example.com --format bitly \
     --bitly-host go.example.com --dry-run
   ```

   Read the report as in the admin. Without a token, the dry run cannot see the links that the domain already has in CLCK. It assumes that the domain has no links and is not case-sensitive. The import reads the links that exist before it asks for the domain name, and the database checks each link again when it writes.

   To save the report with one line for each link, add `--report ~/Downloads/links-dry-run.csv`. The command never overwrites a file, and only you can read the report (mode 600). It holds your link data. Keep it outside the repository folder too, and do not commit it.

   Every setting of the admin is an option. Without an option, the command uses the default of the admin:

   | Option | Use |
   |---|---|
   | `--clicks import` | The click counts of the file. The default when the file has a click column. |
   | `--clicks keep` | The click counts that CLCK has. The default when the file has no click column. |
   | `--clicks reset` | Sets to 0 the click count of each link of the file that an earlier import of the same format made (see [Click counts of a Bitly or CSV import](#click-counts-of-a-bitly-or-csv-import)). |
   | `--reserved rename` | Slugs that are reserved paths (for example `admin`) get a `-1` suffix. Without it, they are skipped. |
   | `--invalid rename` | Slugs with characters that CLCK does not allow get a `-1` suffix. Without it, they are skipped. |
   | `--collisions <file.json>` | In a case collision (for example `Promo` and `promo`), the one that keeps the slug, for each group: a JSON file such as `{"promo": "Promo"}`, with the slug in lowercase. |
   | `--keep-first` | In each case collision without a choice in `--collisions`, the first one of the file keeps the slug. |
   | `--others rename` | The others of each case collision get a `-1` suffix. Without it, they are skipped. |
   | `--max-rows <n>` | Write at most `n` rows each day. Without it, the import writes what the write budget of the day allows. |
   | `--time-zone <zone>` | CSV only. The time zone of a `created_at` value with no offset, for example `America/Chicago`. Default `UTC`. |
   | `--add-tags` | CSV only. Also add the tags of the file to links that an earlier CSV import made, up to 20 tags. Default off. |
   | `--bitly-host <host>` | Bitly only. The short domain of the links to import. Default: the domain of `--domain`. The dry run lists every short domain of the file. |
   | `--bitly-dates dmy` | Bitly only. Dates such as `3/4/2026` are day first. Default `mdy` (month first). Used only when no date of the file decides it. |
   | `--bitly-deleted skip` | Bitly only. Skip the links that are deleted at Bitly. Default `tombstone`: they are made as deleted links, so their slugs stay taken. |

   After you change an option, run the dry run again. A setting of the other format (for example `--time-zone` with `--format bitly`) is an error.

2. Put the setup token in your shell. `read -rs` keeps it out of your shell history. Paste the token and press Enter:

   ```sh
   read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
   ```

   The token needs **Account > D1 > Edit** (see [The setup token](#the-setup-token-stays-on-your-computer)). The command never stores or prints it. With the token in your shell, a dry run also reads the links that the domain already has. It only reads.

   As for YOURLS, the command takes the limits of the day (`D1_WRITE_BUDGET` and `MAX_CLICKS_PER_DAY`) from the `wrangler.jsonc` on your computer, prints both numbers and where they come from, and compares them with the deployed Worker (see [Import on the command line](#import-on-the-command-line)).

3. Run the same command without `--dry-run`:

   ```sh
   npm run import:csv -- --file ~/Downloads/links.csv --domain clck.io --format csv
   ```

   The command runs the dry run again and shows the links to create, the rows to write and the days that they take, the limits that it uses, and the rows that the write budget allows today. Type the domain name to go on. There is no `--yes`. With `--clicks reset`, it then lists the links whose click count goes to 0, and you type the domain name a second time. The audit log gets an entry for it before anything changes.

4. When the write budget of the day is reached, the command stops. It prints the time of the next 00:00 UTC and the exact command to run then. Run that command after that time. The import goes on where it stopped: it does not send the batches again whose links are imported already with the same numbers, so they cost no database read. You can also stop the command with Ctrl+C and run it again later. It never adds a link twice.

5. When the command says `Done.`, check a few links in the admin, then point the domain to CLCK.

The admin and the command line use the same import runs. An import that you started in the admin goes on with the command line when you use the same file and the same settings, and the other way around. When another import of the domain is not finished, the command writes nothing, and shows that import and the command that stops it.

To try an import on your computer first, use the local database of `npm run dev` (see [Run it on your computer](#run-it-on-your-computer)). Stop `npm run dev`. Then run the command with `--local`, and start `npm run dev` again when it is done:

```sh
npm run import:csv -- --file ~/Downloads/links.csv --domain localhost --format csv --local
```

`--local` writes only to the local database on your computer. It needs no token.

### What is not imported from a CSV file

- Columns other than the seven above.
- Clicks for each day: a click count goes into **Clicks, all time**, and the link analytics of an imported link starts empty.
- Rows without a slug, with a destination that is not `http` or `https`, with a slug that is a reserved path or has characters that CLCK does not allow (unless you choose **Rename with a -1 suffix**), or with too many tags.
- A link that an earlier import made with a `-1` suffix and that you deleted in CLCK. It stays deleted: the next import does not make it again as `-2`.

### What a Bitly or CSV import changes

- A new link gets the source `csv-import` (the links list says **CSV or Bitly import**). It gets no webhook event and no Safe Browsing check in the import: the checks run checks it later, and it redirects before its check.
- A slug that is a link already is not changed, unless an earlier import of the same kind made it with the same destination. Then only its click count and its date change (and its tags, with **Add tags to links that exist**). Its destination, title, and note stay as they are in CLCK, so the changes that you made stay.
- A Bitly import and a CSV import never change each other's links, a YOURLS link, or a link made in CLCK. A domain that holds a YOURLS import keeps all of its numbers.
- The import is safe to run again: a second import of the same file changes nothing. The batches write inside the write budget of the day. At the limit the import pauses: after 00:00 UTC, choose the same file with the same settings, run the dry run, and select **Resume the import**. **Pause after this batch** pauses it by hand. An import that goes on does not send the batches again whose links are imported already with the same click count, date, and tags, so it reads the database only for what is left.

### Click counts of a Bitly or CSV import

The click count of a link goes into **Clicks, all time**, as clicks from before the import. It is not in any chart. One setting has three values:

| Value | A new link | A link that the same kind of import made before |
|---|---|---|
| **Import the click counts of the file** (default when the file has counts) | The number of the file, or 0 when the cell is empty | The number of the file. An empty or bad cell keeps its number. |
| **Keep the click counts that CLCK has** (default when the file has none) | 0 | Its number does not change. |
| **Set the click counts to 0** | 0 | 0 |

**Set the click counts to 0** undoes the click counts of an earlier import of the same kind: import the file again with it. It changes only the links of that kind that are in the file. A link whose destination you changed in CLCK after the import goes to 0 too: only its click count changes, and the dry run lists it with the reason. Before the import starts, the admin lists the links that go to 0 and asks you to type the domain name, and the server checks it. The command line does the same with `--clicks reset`: it lists the links and asks for the domain name a second time. **Remove imported clicks** is for a YOURLS import only.

### Stop an import

**Import** names an import that is not finished, of any kind, with **Go on with it** and **Stop this import**. **Stop this import** needs a sign-in younger than 15 minutes, and asks you to confirm. The import takes no more batches. Its links (and the click totals of a YOURLS import) stay. To import the rest later, start the import again with the same file and settings: the links that it made are matched, and nothing is written twice.

On the command line, with the setup token in your shell (see step 2 of [Import a Bitly or CSV file on the command line](#import-a-bitly-or-csv-file-on-the-command-line)):

```sh
npm run import:stop -- --domain clck.io
```

The command shows the open import and asks you to type the domain name. There is no `--yes`. The audit log gets an entry before the import stops. When no import of the domain is open, it changes nothing. When the domain has more than one open import (an older install can have them), it lists them, and you add `--run <number>`. With `--local`, it stops an import of the local database of `npm run dev`.

## Update

To update with no computer, set up [Deploy from GitHub](#deploy-from-github) one time. Then a new release deploys when your fork gets it (**Sync fork** on GitHub), and the admin shows **Update on GitHub**.

On a computer:

```sh
git pull
npm install
npm run deploy
```

If `git pull` stops because of `wrangler.jsonc` (your settings are not committed), commit the file first. Then pull again:

```sh
git commit -am "My settings"
git pull
```

`npm run deploy` applies new migrations before it deploys.

`wrangler.jsonc` has `"compatibility_flags": ["global_fetch_strictly_public"],` after `compatibility_date`. Keep it after the pull. Webhook requests need it (see [Webhooks](#webhooks)). `npm run deploy` stops when it is missing.

`wrangler.jsonc` has two Cron Triggers: `"triggers": { "crons": ["17 6 * * *", "47 6 * * *"] },`. Keep both after the pull. The first one starts the daily job, the second one the [checks run](#the-checks-run). The Worker starts a run only for these exact texts. `npm run deploy` stops when one of them is missing. A Workers Free account allows 5 Cron Triggers in all (see [What you need](#what-you-need)).

After the first update with webhooks, run both parts of the [check after a deploy](#check-after-a-deploy) one time, before you add a webhook of your own.

An update keeps the settings that are in your `wrangler.jsonc`. But check the daily limits after the pull. An update from a version without click reports adds `D1_WRITE_BUDGET`, `MAX_CLICKS_PER_DAY`, and `STORAGE_GUARD_MB` to your `wrangler.jsonc`, with the values for the Workers Free plan. With these values, the app records at most 7,500 clicks each day. `npm run deploy` prints the limits that it uses, in a line that starts with `Daily limits:`.

On the Workers Paid plan, turn the daily limits off after the pull (see [Workers Paid plan](#workers-paid-plan)):

```sh
npm run cf -- vars set D1_WRITE_BUDGET 0 --no-deploy
npm run cf -- vars set MAX_CLICKS_PER_DAY 0 --no-deploy
npm run cf -- vars set STORAGE_GUARD_MB 8000 --no-deploy
npm run deploy
```

Then commit `wrangler.jsonc` again, so that the next update keeps the values.

A link that is made while the update runs can be missing from the order **Clicks, all time** in the links list. The next run of the daily job adds it.

The update to link rules and checks applies six migrations (`0011` to `0016`) before the deploy. They add columns to `links`, `clicks`, `domains`, and `write_usage`, and the tables `fathom_daily`, `bio_pages`, and `bio_items`. No row of `links` or `clicks` is rewritten: each new column has NULL or `0`, also on a link that the old Worker makes while the update runs. Three partial indexes read every link one time. The update also adds `LINK_HEALTH` (`on`) to `vars` in `wrangler.jsonc`. A missing value is `on`. A later update adds `0017`: one column on `bio_items`, with NULL on every row.

The update to Bitly and CSV import, PDF reports, and the MCP script applies one migration, `0018_import_kind.sql`, before the deploy. It adds one column to `links` (`import_kind`) with NULL on every row, so no row of `links` is rewritten, also on a link that the old Worker makes while the update runs. It adds no variable, no secret, and no Cron Trigger, and `npm install` adds no package that the Worker or the admin uses. After it, read [Checks after the update with Bitly and CSV import, PDF reports, and MCP](#checks-after-the-update-with-bitly-and-csv-import-pdf-reports-and-mcp).

The update to apps (OAuth) and the hosted MCP endpoint makes `/.well-known` a reserved path. A link with the slug `.well-known` stops working after it. So every `npm run deploy` checks for such a link first, after the build and before the migrations: it reads the remote database one time (`npx wrangler d1 execute DB --remote`, a `SELECT` only), and stops before any migration runs and before the new Worker is sent. It checks on every deploy, not only on the first one with apps: an older version of the Worker does not know the reserved path, so such a link can be made in the seconds of a later update, or while a version runs that you rolled back to. You can run the same check yourself before you update, with the setup token in `CLOUDFLARE_API_TOKEN`. It only reads:

```sh
npx wrangler d1 execute DB --remote --command "SELECT d.hostname, l.slug FROM links l JOIN domains d ON d.id = l.domain_id WHERE lower(l.slug) = '.well-known' AND l.deleted_at IS NULL"
```

- No row: update.
- A row: the slug of a link cannot change. In the admin, delete that link. If you still need it, make a new link with another slug. Then update. A deleted link keeps its slug taken, and does not stop the update.

If such a link exists, `npm run deploy` stops at its check, with this error and the slug of the link:

```text
✘ [ERROR] CHECK constraint failed: a_link_uses_the_reserved_path_well_known_see_docs_setup_md
```

No migration ran, the new Worker was not sent, and the old Worker goes on with every link. Delete the link as above, and run `npm run deploy` again. The migration `0019_reserved_check.sql` makes the same check one time, and fails with the same name when the link is made between the check and the migration. A failed migration changes nothing.

When the check cannot read the database (for example without a token), `npm run deploy` stops with "Could not check for a link with the slug .well-known", and nothing changed. Set `CLOUDFLARE_API_TOKEN` to your setup token, and run it again. On the first deploy of a new install, the database has no links yet, and the check passes.

The update to apps applies four migrations before the deploy: `0019_reserved_check.sql` (the check above, which leaves nothing behind), `0020_oauth.sql`, `0021_oauth_usage_user.sql` (one index on the new table `oauth_usage`, so that the removal of a user reads only that user's rows), and `0022_oauth_heavy.sql` (one column on `oauth_usage` and two on `write_usage`, for the open heavy calls of apps, with NULL or `0` on every row). The second one adds three tables (`oauth_clients`, `oauth_grants`, `oauth_usage`) and two columns: `write_usage.oauth_units` (`0` on every row) and `links.app_hold` (NULL on every link). No row of `links` is rewritten. It adds no variable, no secret, and no Cron Trigger, and `npm install` adds one package for the tests only (`oauth4webapi`), none that the Worker or the admin uses. After the update, every switch of [Apps (OAuth)](#apps-oauth) is off, so nothing new answers: `/.well-known/*`, `/api/oauth/*`, and `/api/mcp` return `404` until you turn them on. When you connect a tool for the first time, read [Checks after the update with apps and the AI tools endpoint](#checks-after-the-update-with-apps-and-the-ai-tools-endpoint).

**Each version has a mark.** `npm run deploy` gives each new version of the Worker a tag with the number of its last migration, for example `clck-schema-0018`. `npm run cf -- versions list` shows it. A rollback reads it: see [Roll back](#roll-back).

If you used the Deploy button, your copy is a separate repository. Pull changes from this repository into your copy. Cloudflare then builds and deploys it automatically. Such a version has the mark only when the build runs `npm run deploy`: set the deploy command and the build token as in [Deploy from GitHub](#deploy-from-github).

### Versions and the update check

Each release of CLCK has a number, for example `1.2.0`. The [releases on GitHub](https://github.com/coywolf-llc/clck/releases) list them, with their notes. The admin shows the number of the version that runs at the bottom of the sidebar, under **Sign out**.

- **A new release.** One time a day, in the checks run (06:47 UTC), the Worker asks GitHub for the number of the latest release. When it is higher than the number of your Worker, the owner sees "Version 1.2.0 is available." in the sidebar, with **Release notes** and **How to update** (this section, as it is in that release). Update with the commands above. An install with `GITHUB_REPO` ([Deploy from GitHub](#deploy-from-github)) shows **Update on GitHub** in place of **How to update**: it opens your repository, where **Sync fork** brings the release and Cloudflare deploys it. The **Updates** card of **Account** has the same link, also while the check is off.
- **What the check sends.** One `GET` request to `https://github.com/coywolf-llc/clck/releases/latest`, with three fixed headers: `User-Agent: CLCK-UpdateCheck/1`, `Accept: text/html`, and `X-Real-IP` with the address of Cloudflare's Workers (see [Privacy](#privacy)). The request has nothing of your install: no domain, no version, no ID, and no query. GitHub sees a request from an address of Cloudflare's Workers. The Worker reads only the address that GitHub's answer redirects to, and stores only the three numbers of the version, a fixed code, and two times (the `release_status` row of `settings`). Your browser sends no request to GitHub for it.
- **Turn it off.** The check is on for every install. To turn it off, open **Account**, and turn off **Check GitHub for new versions** in the **Updates** card. It needs a sign-in in the last 15 minutes. With the check off, the Worker sends no request to GitHub. The card also shows the time and the result of the last check. The first check runs at the first 06:47 UTC after the deploy: to stop it, turn the check off before then.
- **When a check fails.** GitHub limits requests that have no sign-in, and the Workers of many people share addresses. The check does not use GitHub's API, whose limit of 60 requests an hour for an address is the tightest, but GitHub can still refuse it. A check that GitHub refuses, or that gets no answer, keeps the last number that it found, and the next day's run asks again. Nothing warns about it: the **Updates** card says what happened.
- **A tab of an older version.** After a deploy, an open admin tab of the older version shows "A new version of CLCK is available." at the top, and "Version 1.2.0 is ready." with **Update** in the sidebar. **Update** loads the new version.

The check needs the second Cron Trigger (`47 6 * * *`), as the other checks do.

### Checks after the first update with link checks

Run these checks after the first deploy with link health, Safe Browsing, and Fathom. The project could not check them before the release: they need your Cloudflare account, your keys, and a day of runs. The commands read the remote database with the setup token in `CLOUDFLARE_API_TOKEN`.

1. **Both Cron Triggers.** On the day after the deploy, after 06:47 UTC:

   ```sh
   npx wrangler d1 execute DB --remote --command "SELECT key, value FROM settings WHERE domain_id = 0 AND key IN ('cron_status', 'checks_status')"
   ```

   Both rows must have a `started_at` and an `ended_at` after the deploy. When `checks_status` is missing, Cloudflare did not start the checks run: check that `wrangler.jsonc` has both expressions (see above), and in the Cloudflare dashboard, open **Workers & Pages**, the Worker, **Settings**, and **Trigger events**: it must list `17 6 * * *` and `47 6 * * *`. The Worker starts a run only for these exact texts.
2. **Health checks and private addresses.** Do steps 1 and 2 of [Part A](#part-a-a-public-name-that-points-to-a-private-address) of the webhook check (two DNS records that point to `10.0.0.1` and `127.0.0.1`). In the admin, make two links: `clck-check-private` to `https://clck-check-private.<your zone>/`, and `clck-check-loopback` to `https://clck-check-loopback.<your zone>/`. On the next day, after 06:47 UTC:

   ```sh
   npx wrangler d1 execute DB --remote --command "SELECT slug, health_status, health_code, health_reason FROM links WHERE slug IN ('clck-check-private', 'clck-check-loopback')"
   ```

   Each link must be `failing` with no `health_code` and the reason `network` or `timeout`. It must never have an HTTP status, such as `200` or `404`. If it has one, turn health checks off (`npm run cf -- vars set LINK_HEALTH off`) and report it to the CLCK project. Then delete the two links in the admin, and the two DNS records with step 5 of Part A.
3. **Safe Browsing** (only when you set the key). In the admin, select **New link** and use Google's test page as the destination: `http://testsafebrowsing.appspot.com/s/malware.html`. The save must be refused. The form shows "This destination may be unsafe (suspected malware)." at the destination field, and below it a note that starts with "Not saved. Google Safe Browsing lists a destination of this link as suspected malware.", with the link "Advisory provided by Google". That shows that Google takes the key in the `X-Goog-Api-Key` header and that the app reads Google's answer. When the link is saved instead, the check failed: delete the link, and read `steps.safety` of `checks_status` (command of step 1) after the next run. `auth` means that Google refused the key in the header, and `error` that the app could not read the answer. Report either one to the CLCK project.
4. **Fathom** (only when you set the token and a site). On the day after, after 06:47 UTC:

   ```sh
   npx wrangler d1 execute DB --remote --command "SELECT domain_id, value FROM settings WHERE key = 'fathom_state'"
   ```

   Each domain with a site must have `"code":"ok"` and a `day` of yesterday. `event_error` means that Fathom did not accept the conversion event grouped by campaign and source: the visits are stored, and the conversions are not. Then open link analytics of a link with a campaign, and compare **Fathom visits** of one day with the visits of that campaign in Fathom, with Fathom's time zone set to UTC. Report a code other than `ok`, or numbers that do not match, to the CLCK project.
5. **The password form in Safari and Firefox.** Make a test link with a password. Open it in Safari and in Firefox, and type the password. Each browser must go on to the destination after "Password correct". Then delete the link.

### Checks after the update with Bitly and CSV import, PDF reports, and MCP

The project could not check these before the release: they need your files, your browsers, and your AI tool. Nothing in them writes to your database.

1. **A real Bitly export.** Before your first Bitly import, do the steps of [Check the Bitly columns first](#check-the-bitly-columns-first). Then run the dry run in the admin and read the counts: the rows of the file must be the links of your account, and **Short domains of the file** must list your branded domain. If the dry run says "This file is not a Bitly export", send the header line to the CLCK project.
2. **The print dialog in Chrome.** Open a link in **Link analytics**, select **Export PDF**, then **Print or save as PDF**. In the dialog, choose **Save as PDF**, open **More settings**, and turn **Headers and footers** off and on to see the difference. Save the file as `report.pdf`, and check that it has accessibility tags:

   ```sh
   grep -c -a /StructTreeRoot report.pdf
   ```

   A number of 1 or more means that the PDF has tags. `0` means it has none. The project checked Chrome 158 with its PDF printer, without the dialog.
3. **The PDF in your other browsers.** Do step 2 in each browser that you use, for example Safari, Edge, or Firefox 158 or later. The project checked Firefox 157: its PDF had no tags. Safari and Edge were not checked. A PDF without tags still has every number of a chart in a table, as text. Tell the CLCK project the browser, its version, and the number, so that this guide can name the browsers that make tags.
4. **The MCP script in your AI tool.** Do the steps of [Connect an AI tool (MCP)](#connect-an-ai-tool-mcp) with a token that has `links:read` and `stats:read` only. In Claude Code, run `/mcp`: it must list the server `clck` with five tools. Then ask the tool to list your newest links. The project ran the script against `npm run dev` with its own test client and with the official MCP client in the tests, not in Claude Code or another AI tool, and did not try a client's secret store for `CLCK_API_TOKEN`.
5. **Node.js 22.** The project ran the import commands and the MCP script with Node.js 26 only. If you use Node.js 22.12 to 22.17, run the check of [Check that it works](#check-that-it-works) once. It must print one JSON line on stdout. A warning about type stripping on stderr is normal.


### Checks after the update with apps and the AI tools endpoint

The project ran the whole sign-in of apps on a local `npm run dev` with its own test apps, and with an outside OAuth client and the official MCP client in the tests. It did not connect claude.ai, Claude Code, ChatGPT, or any other real tool, because that changes the settings of the tool. Do these checks when you first connect a tool. Nothing changes until you turn on **Apps (OAuth)**.

To see what CLCK recorded, read the audit rows of apps with the setup token in `CLOUDFLARE_API_TOKEN`. The command only reads:

```sh
npx wrangler d1 execute DB --remote --command "SELECT id, user_id, type, target, datetime(created_at / 1000, 'unixepoch') AS at FROM auth_events WHERE type LIKE 'oauth_%' OR type LIKE 'mcp_%' ORDER BY id DESC LIMIT 20"
```

1. **claude.ai.** Do the steps of [Connect claude.ai](#connect-claudeai). After **Approve**, the browser must go back to claude.ai, and the connector must show as connected. Then ask Claude to list your newest links. The audit rows must have `oauth_grant_approved` with the target `Claude on <domain>`.
   - If the approval window stays open after **Approve**, or Claude says that the window was closed, or Claude waits and never connects: Claude opened the approval screen in a pop-up and waits for a message from it. CLCK's approval screen has `Cross-Origin-Opener-Policy: same-origin`, which cuts the link between a pop-up and the page that opened it. That is the most secure setting, and it stays unless a tool cannot work with it. Do not change the header in Cloudflare yourself. Tell the CLCK project the tool and what you saw: the fix is a change in CLCK's code for the approval path only.
   - If Claude says that it cannot reach the server, see [When an app does not connect](#when-an-app-does-not-connect).
2. **Claude Code.** Do the steps of [Connect Claude Code](#connect-claude-code). `/mcp` must list `clck` with the tools that your switches, scopes, and role allow. Then run `claude mcp logout clck`: the audit rows must have `oauth_grant_revoked_by_app`.
3. **Claude Code against your computer** (optional, to try apps before you turn them on for your install). Start the app with [Run it on your computer](#run-it-on-your-computer). Open `http://localhost:8787/admin/apps`, turn on **Apps (OAuth)** and **AI tools endpoint (MCP)** for `localhost`, and allow Claude Code by its address (step 1 to 4 of [Connect Claude Code](#connect-claude-code)). The local Worker reads the document from `claude.ai` one time. Then:

   ```sh
   claude mcp add --transport http clck-local http://localhost:8787/api/mcp
   ```

   Run `/mcp` in Claude Code, select `clck-local`, and sign in. Claude Code sends its tokens to a `http` server only on `localhost`. When you are done:

   ```sh
   claude mcp logout clck-local
   claude mcp remove clck-local
   ```

4. **ChatGPT.** Do the steps of [Connect ChatGPT](#connect-chatgpt): allow `https://chatgpt.com/oauth/client.json` by its address, add the custom MCP server with **OAuth** and no client ID, and select **Approve** on CLCK's approval screen. After **Approve**, the browser must go back to chatgpt.com, and ChatGPT must list the tools that your switches, scopes, and role allow. Then ask ChatGPT, with the plugin selected, to list your newest links. The audit rows must have `oauth_grant_approved` with the target `ChatGPT on <domain>`, and **Connected apps** must show a **Last used** day for the approval.
   - Check ChatGPT's page of the server: the client document must be `https://chatgpt.com/oauth/client.json`, and the redirect address `https://chatgpt.com/connector_platform_oauth_redirect`. Tell the CLCK project what it shows.
   - If the approval worked (`oauth_grant_approved`) but ChatGPT says that it could not connect, and the approval is never used, ChatGPT sent a way of client authentication to the token endpoint (a secret or a signed key), which CLCK refuses with `invalid_client`. Do the steps for `invalid_client` in [Connect ChatGPT](#connect-chatgpt), and tell the CLCK project.
   - If the approval screen says "This app is not allowed on this install.", see [Connect ChatGPT](#connect-chatgpt) for the address with a callback ID.
5. **For each tool that you connect,** with the audit rows above:
   - A `403` in the tool when it connects means that it sends an `Origin` header from a page of its own. CLCK refuses a request from another site. Tell the CLCK project.
   - Use the tool from two windows when its token is about 55 minutes old. A new `oauth_refresh_reused` row means that the tool sent the same refresh token two times, and the approval ended. Tell the CLCK project.
   - When an approval ends (you **Revoke** it in **Apps**), the tool must ask you to connect again, not fail in a loop.
   - When a call is over a limit, the tool shows an error that says how long to wait. A user can make 10 tool calls a minute.
   - "The request of the app is too long." on the approval screen means that the tool sent more than CLCK reads. Tell the CLCK project.

## Deploy from GitHub

With this setup, Cloudflare deploys CLCK when your repository on GitHub gets a new release. You need no computer to update: in a fork, select **Sync fork** on GitHub. Cloudflare Workers Builds then runs `npm run deploy`, with the same steps as [Build and deploy](#6-build-and-deploy): the checks, the migrations, and the version mark.

Do the first install with a computer (the steps above, or `npm run setup`). Then set this up one time.

How it works:

- **Your settings stay out of the repository.** The database ID, your domains, and the plan are build variables of the Worker in Cloudflare. Your fork keeps the `wrangler.jsonc` of CLCK, with its example values. The first step of `npm run deploy` (`scripts/ci-config.mjs`) writes the build variables into the build's own copy of `wrangler.jsonc`. On a computer, this step does nothing.
- **A bad value stops the build before any change.** A build variable that is missing, unknown, or not valid, an example value (`links.example.com`, the all-zero database ID), or a build without the token for the custom domain check stops the build. Nothing is deployed, and the Worker that runs stays.
- **Only a new release deploys.** A build starts only when `shared/version.ts` changes (a build watch path), and each release of CLCK changes this file. Cloudflare ignores the watch paths for a push of 20 or more commits, so such a push builds too.
- **Only the production branch deploys** (default `main`). Turn off the builds of other branches: they would use the same database.
- **The Worker does not start a build.** CLCK keeps no GitHub token and no deploy hook. **Update on GitHub** in the admin only opens your repository in your browser.

### 1. Fork the repository

Open [CLCK on GitHub](https://github.com/coywolf-llc/clck) and select **Fork**. Install from the fork (the steps above), or connect the fork to the Worker that you have.

The Deploy button makes a copy, not a fork. A copy has no **Sync fork**: pull the changes of CLCK into it yourself (see [Update](#update)). The steps below work for a copy too.

### 2. Make the build token

Make your own token with only the permissions that CLCK needs: [API Tokens](https://dash.cloudflare.com/profile/api-tokens) > **Create Token** > **Create Custom Token**. Workers Builds takes a user token only (**My Profile**), not an account token. Limit it to your account and to the zones of your CLCK domains. Keep the token in a password manager.

You can also let Cloudflare make the token when you connect the repository ("A new token will be created automatically"). Cloudflare shows its permissions in the form before it makes it. On 2026-12-07, that token had D1 Edit, so the migrations can run, and no DNS and no WAF permission. It also had many permissions that CLCK does not need (for example KV, R2, and Queues), and no Zone Read. A deploy of CLCK to domains that were already attached worked with it. Cloudflare can change that list: read it in the form.

| Permission | Use |
|---|---|
| Account > Workers Scripts > Edit | Deploy the Worker with its version mark, and read its custom domains |
| Account > D1 > Edit | Apply migrations, and the check for a link with the slug `.well-known` |
| Account > Account Settings > Read | Find the account |
| Zone > Zone > Read | Find the zone of a domain |
| Zone > Workers Routes > Edit | Attach the custom domains in `CLCK_ROUTES` |
| User > User Details > Read | Wrangler reads the user of the token |
| User > Memberships > Read | Wrangler lists the accounts of the token |

The build token has no DNS and no WAF permission: a build changes no DNS record and no rule. It is not the setup token and not the admin token (`CF_API_TOKEN`).

### 3. Connect the repository

1. In the Cloudflare dashboard, open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) and select the Worker (`clck`).
2. Go to **Settings** > **Build**, and connect the Git repository. Select GitHub, and install the Cloudflare app on GitHub for your repository only, not for every repository.
3. Set these values (the names in the dashboard can be a little different):

| Setting | Value |
|---|---|
| Git repository | Your fork |
| Production branch | `main` |
| Builds for non-production branches (**Enable Preview builds**) | Off |
| Build command | Empty |
| Deploy command | `npm run deploy` |
| Root directory (path) | Empty |
| API token | The build token of step 2. If the list does not show it, keep the token that Cloudflare makes, and read its permissions in the form (see step 2). It must have **Account > D1 > Edit**. |
| Build watch paths | Include: only `shared/version.ts`. Remove the default `*`: it matches every file, so every push would build. Exclude: empty. |

Cloudflare installs the packages of `package-lock.json` before the deploy command.

### 4. Add the build variables

Add the build variables in the form where you connect the repository (**Variable name**, **Variable value**, and **+ Add variable**), or later in **Settings** > **Build**. They are not the **Variables and Secrets** of the Worker. Do not select **Encrypt**: the values are not secret, and Cloudflare does not show an encrypted value again.

| Build variable | Needed | Value |
|---|---|---|
| `CLCK_D1_DATABASE_ID` | Yes | The `database_id` of your D1 database. The `wrangler.jsonc` of your install has it, and `npx wrangler d1 list` shows it. |
| `CLCK_ROUTES` | Yes | Every domain of CLCK, separated by commas, the primary domain first, for example `links.example.org,go.example.org`. Lowercase, with no `https://`. Add a domain here before you add it to the Worker. |
| `CLCK_PLAN` | Yes | `free` or `paid`. It sets the three daily limits (see [Plan limits](#plan-limits)). |
| `CLCK_ACCOUNT_ID` | No | Your account ID (32 characters). It sets `account_id` and `CF_ACCOUNT_ID`. |
| `CLCK_WORKER_NAME` | No | The name of the Worker, when it is not `clck`. |
| `CLCK_GITHUB_REPO` | No | Your repository as `owner/name`, for example `my-name/clck`. The admin then shows **Update on GitHub**. |
| `CLCK_PRODUCTION_BRANCH` | No | The production branch, when it is not `main`. |
| `CLCK_<NAME>` | No | Your own value of `UNIQUE_VISITORS`, `LINK_HEALTH`, `RAW_CLICK_RETENTION_DAYS`, `D1_WRITE_BUDGET`, `MAX_CLICKS_PER_DAY`, or `STORAGE_GUARD_MB`, after the plan values. For example `CLCK_LINK_HEALTH` with the value `off`. |

Every other name that starts with `CLCK_` stops the build, so a typo never falls back to the example values. The lines of the build variables in the log name your domains and the plan, never an ID. Later in the log, Wrangler lists the vars of the Worker with their values, also `CF_ACCOUNT_ID`.

Cloudflare gives the build its API token as `CLOUDFLARE_API_TOKEN`, and the custom domain check of the deploy uses it. If a build stops with "CLOUDFLARE_API_TOKEN is not set in this build", add the build token of step 2 as the build secret `CLOUDFLARE_API_TOKEN` (select **Encrypt**), and retry the build.

### 5. Test the build

A connect does not start a build. In **Deployments** of the Worker, start a build of `main` (or retry the last one). A good build log has the lines `Settings from the build variables (CLCK_):` and `Daily limits:`, then the migrations, then the deploy. Open the admin: the sidebar shows the version.

### Settings, rollback, and order

- **Change a setting in the build variables.** Each deploy writes the vars of `wrangler.jsonc`, so a var that you change in the dashboard or with `npm run cf -- vars set` goes back to the build variable at the next build. Secrets do not change: a build never sets a secret.
- **Roll back with `npm run cf -- rollback`** on a computer (see [Roll back](#roll-back)). Do not use the rollback of the dashboard: it does not read the version mark.
- **Merge one release at a time.** On the Workers Paid plan, builds can run at the same time, and the one that ends last deploys. Wait for a build to end before you merge the next release.
- **A failed build changes nothing that runs.** When the migrations stop, the Worker that runs stays. Fix the cause, then retry the build in **Deployments**.

## Run it on your computer

Use this to try the app or to work on the code. Nothing is sent to Cloudflare.

1. Make a file named `.dev.vars` in the repository. Git ignores it. Put these lines in it, with your own random values:

   ```sh
   PRIMARY_DOMAIN=localhost
   SETUP_TOKEN=<a random string>
   SESSION_SECRET=<a random string>
   ENCRYPTION_KEY=<a random string>
   ```

   Do not add `PRIMARY_DOMAIN` to `.dev.vars.example`. The Deploy button reads that file as the list of secrets.

2. Make the local database and the admin interface:

   ```sh
   npm run db:migrate:local
   npm run build
   ```

3. Start the app:

   ```sh
   npm run dev
   ```

4. Open `http://localhost:8787/admin/setup` and make the owner account.

To run the daily job by hand while `npm run dev` runs:

```sh
curl "http://localhost:8787/__scheduled?cron=17+6+*+*+*"
```

To run the checks run by hand. With `LINK_HEALTH` on, it sends real requests to the destinations of your local links:

```sh
curl "http://localhost:8787/__scheduled?cron=47+6+*+*+*"
```

To test a second domain, add `two.localhost` in **Domains and API**. Then open `http://two.localhost:8787/`. Browsers send `*.localhost` names to your computer.

Use Chrome for passkeys on `http://localhost`.

## Back up

```sh
npx wrangler d1 export clck --remote --output backup.sql
```

D1 also has Time Travel. It can restore the database to an earlier point in time. The period is shorter on the Free plan. See the [D1 Time Travel documentation](https://developers.cloudflare.com/d1/reference/time-travel/).

Do not commit backup files. They contain your link data.

## Privacy

- The app never stores or logs IP addresses.
- Country comes from Cloudflare's request data. The app does not read the IP address to get it.
- For unique-visitor counts, the app makes a hash of the IP address, user agent, link, and a random salt, with a key from `ENCRYPTION_KEY`. It does this in memory. It stores only the first 8 bytes of the hash. The salt changes each day and the old salt is deleted. The daily job deletes the hashes of a day when it adds the day to the daily totals. To turn this off, set `vars.UNIQUE_VISITORS` to `off`. Then the app does not read the IP address at all.
- For a link with an A/B split, with `UNIQUE_VISITORS` on, the app picks the variant of a visitor with a hash of the IP address, user agent, link, UTC day, and the salt of the day, with a key from `ENCRYPTION_KEY`. It does this in memory, and only when the split decides. It stores only the ID of the variant in the click, never the hash or the address. Because the day and its salt are in the hash, and the salt is deleted after its day, the variants of two days cannot connect the clicks of one visitor, and a stored variant cannot be tested against an address later. With `UNIQUE_VISITORS` off, for bots, and for a request without an address, each request gets a random variant, and the app does not read the IP address. No cookie is set (see [Targeting and A/B tests](#targeting-and-ab-tests)).
- With a [Safe Browsing](#safe-browsing) key, the app sends Google the first 4 bytes of the SHA-256 hashes of the host and path expressions of link destinations, never a URL, an IP address, or a value of a visitor. Google can infer the host of most destinations from these prefixes.
- The app keeps the referrer for reports, up to 1,024 characters, in the raw clicks. The daily totals keep the referrer host only: the 20 hosts with the most clicks for each link and day, and `(other)` for the rest. A YOURLS import keeps the referrer host only.
- The app does not count your own clicks while you are signed in to the admin. This works on the primary domain only. The sign-in cookie belongs to the primary domain, so the browser does not send it to your other domains. Your clicks on short links of other domains are counted.
- A webhook body has link data and numbers only. It never has an IP address, a user agent, a referrer, a country, or the private note of a link (see [Webhooks](#webhooks)).
- A webhook request names the address of Cloudflare's Workers as its client, in `X-Real-IP`. This fixed value is the only IP address that the app sends anywhere. The app never reads an address to set it, and it never forwards a header of the request that started the send. Whether a receiver gets no other address is not checked on a deploy yet. Check it on your install with the [check after a deploy](#check-after-a-deploy), part B.
- [Apps (OAuth)](#apps-oauth) and the AI tools endpoint store no IP address. An approval stores the user, the app, the domain, the scopes, and SHA-256 hashes of its code and tokens, never a token itself. The call limits belong to a user and a domain. CLCK reads the client document of an app only when the owner asks for it, through the one sender of outside requests, and keeps only its name and redirect addresses. No request of an app or an AI tool makes CLCK send a request to another host, and a link that an app made is not health-checked until a person saves it.
- With [read replicas](#read-replicas-optional) on, D1 keeps a copy of the whole database, with your links, clicks, and accounts, in every replica region of Cloudflare (ENAM, WNAM, WEUR, EEUR, APAC, and OC). Read replicas are off until you turn them on.
- The [update check](#versions-and-the-update-check) sends one request a day to GitHub, with nothing of your install in it, and stores only the version number that GitHub names. The owner can turn it off.
- The [installed app](#install-the-admin-as-an-app) keeps only the files of the admin in the browser, never links, clicks, or an answer of the API. Its update check sends no data. Its service worker works only in `/admin/` of the primary domain, so it never sees a visitor of a short link.
- Keep `observability.enabled` set to `false`.

## Read replicas (optional)

D1 can keep read-only copies of your database in other regions of Cloudflare: ENAM, WNAM, WEUR, EEUR, APAC, and OC. With read replicas on, a redirect reads the copy near the visitor, so redirects are faster for visitors far from the database. Cloudflare does not bill extra for read replicas: their reads count as reads, as before. They are off until you turn them on.

Only the public reads use a copy: the redirect of a link, the 404 page, and the root of a domain. The admin, the APIs, sign-in, the password form of a link, the daily jobs, and every write use the primary database, as before. With read replicas off, the primary answers every read.

### Turn them on

Run this in the folder of your install, with the setup token in `CLOUDFLARE_API_TOKEN` (it needs Account > D1 > Edit):

```sh
npm run cf -- replicas on
```

It says what changes and asks first. No deploy is needed. In the Cloudflare dashboard, the same switch is in **D1** > your database (`clck`) > **Settings** > **Enable Read Replication**.

### Check them

```sh
npm run cf -- replicas status
```

It prints `on (mode auto)` or `off (mode disabled)`.

### Turn them off

```sh
npm run cf -- replicas off
```

Or turn it off in the same place in the dashboard. It takes up to 24 hours until no copy answers anymore.

### What can be a moment old

A copy can be a moment behind the primary database. Cloudflare documents no upper limit for this delay. Until the copy near a visitor catches up:

- A link that you changed can still redirect to its old destination.
- A link that you deleted can still redirect.
- A first rule on a link that had none (a password, an expiry, a click limit, targeting, or a Safe Browsing flag) is not applied yet.
- The root of a domain can follow its old setting, and the 404 page can suggest a slug that changed.

This is the same kind of window as the 90 seconds that a browser keeps a 301 or 308 redirect, but it applies to every status code. A link with a rule, a link that is not found, and a domain that is not known are always read again from the primary database. So a new link and a new domain work at once, and a change of a password, a click limit, an expiry, targeting, or a Safe Browsing result applies at once on a link that already had a rule.

## Plan limits

These are the Workers Free plan limits that apply to this app:

| Limit | Free plan | Effect |
|---|---|---|
| Worker requests | 100,000 each day | Each redirect, API call, and admin call is one request. |
| CPU time | 10 ms for each request and each run of the daily job | Enough for a redirect. A password sign-in can take more, because the password hash is slow on purpose (about 6.4 ms on a laptop). Cloudflare allows this when it is rare. The password form of a link has the same check: we recommend the Workers Paid plan for links with a password (see [Link rules](#link-rules)). Passkey sign-in is fast. The daily job sends SQL to D1 and does little work itself, except for webhook sends: each send decrypts the URL and the secret of its webhook, builds the body, and signs it. Measured on a laptop, the job's own code took 0.4 ms for 60 domains without sends, 1.7 ms with 4 sends of the largest bodies (about 64 KB), and 9.9 ms with 40. The delete of 500 [app approvals](#apps-oauth) that ended adds about 0.1 ms, and up to about 1 ms when the run is the first work of a new process. An app call runs the same code as the REST request or the tool: measured in the same way, a page of 50 links on the AI tools endpoint took about 0.9 ms (0.4 ms on the REST API), and a token exchange 0.3 to 0.6 ms. Cloudflare's servers can be 2 to 3 times slower. So with the Free plan values, the job sends at most 4 events in a run (see [Retries and order](#retries-and-order)). The first attempt of an event uses the CPU time of the request that made the change. Measured in the same way, with the largest bodies and each send to another webhook, a round of sends took 0.5 ms with 1 send, 1.2 ms with 4, and 4.4 ms with 20 (warm), and 2.2 ms, 3.5 ms, and 9.0 ms when it was the first work of a new process. So with the Free plan values, a request sends at most 4 events, and the rest waits for the next change or for the daily job. The [checks run](#the-checks-run) has its own 10 ms. A run once a day usually starts in a new copy of the Worker, so most of its CPU time is the first run of its own code, not the work. Measured in the same way (Node.js, 5,200 links, 10 domains with a Fathom site and an event, a stand-in for the requests), as the first work of a new process, the whole run took about 4.3 ms on a normal day, and about 5.6 ms when every Fathom answer was as long as the run reads. Warm, it took about 1 ms. With the earlier, larger shares (20 Fathom calls, 384 KB of answers, 150 hashes) it took 6.0 ms and 8.4 ms in a new process, too close to the limit on a slower server. So with the Free plan values a run sends at most 20 health requests, computes at most 40 [Safe Browsing](#safe-browsing) hashes, and makes at most 6 [Fathom](#fathom) calls that read at most 96 KB of answers and one answer more. It halves the health and Safe Browsing shares after a run that Cloudflare ended. A Safe Browsing check before a save computes at most 30 hashes for each destination of the link. |
| Requests to other hosts | 50 for each request or job run | A webhook send is one. A request sends at most 4 (20 with `D1_WRITE_BUDGET=0`), and a run of the daily job at most 4 (200 with `D1_WRITE_BUDGET=0`). The [checks run](#the-checks-run) has its own 50: it makes at most 6 [Fathom](#fathom) calls (200 with `D1_WRITE_BUDGET=0`), sends at most 20 [health](#link-health) requests (a destination and each redirect count as one each), and one [Safe Browsing](#safe-browsing) request. A save of a link with a Safe Browsing key sends one request. |
| D1 queries | 50 for each request or job run | The daily job makes at most 40. The checks run makes at most 40 too: its start, one for each domain with a Fathom site, one for each group of 10 health results, one for each Safe Browsing request, the delete of old Fathom numbers, and its end. |
| D1 rows read | 5 million each day | A redirect and its click read about 3 rows. The lookup of a redirect reads 2 rows, 3 for a link with a click limit (it also reads the usage row of the day) or with targeting (the salt of the day for the A/B bucket, with `UNIQUE_VISITORS` on), and 4 for a link with both. With [read replicas](#read-replicas-optional) on, a link with a rule and a slug that is not a link read the lookup a second time, on the primary. A page of the links list with its click numbers reads a few hundred rows, also when it is sorted by clicks. A search in the admin reads every link of the domain. The daily job reads about 20 rows for each click of the days that it rolls up. The checks run reads every link of the install to pick the links for its health checks, and again for its Safe Browsing checks (there is no index for either order): about 2 rows for each link for each list, so about 4 rows for each link each day with both on: 21,000 rows at 5,200 links and 400,000 at 100,000 links (8% of the daily reads). With the Paid plan values, each further 1,000 links that a run checks read every link again. The filters **Broken destinations** and **Flagged** and their counts read only those links. A view of a [link-in-bio page](#link-in-bio-page) reads about one row for each link on the page, and two for a short link: 31 rows for a page with 20 links, of which 10 are short links, and at most 101 rows. It writes nothing. The [Fathom](#fathom) step reads every link of a domain about four times for each domain that it stores (to keep only the campaigns and sources of links, and to count the rows before the write): about 23,000 rows for a domain with 5,000 links. An [app](#apps-oauth) call reads about 20 rows for its checks (about 30 on the AI tools endpoint), and then the rows of its route or tool, as the same request with an API token. An app call that a limit refuses reads about 12 rows (about 19 on the AI tools endpoint), and then the Worker remembers the refusal until the limit ends: the next calls with the same token read 1 row (5 on the AI tools endpoint). An AI tools request that is not counted (anything but a tool call) reads about 15 rows. An approval reads about 45 rows (the approval screen and **Approve**), a code exchange 15, a refresh 17, and a revoke by the app 16. All app calls of the install together read at most about 1.1 million rows a day with the Free plan values (see below). To find the app approvals that ended, the daily job reads about 7 rows for each domain and 1 for each approval of the 50 domains of its turn. |
| D1 rows written | 100,000 each day | A click writes 1 row. The daily job then writes up to 8 rows for it in the daily totals and the index of the sort by clicks (fewer when clicks go to the same links), 1 when it clears the unique-visitor hash, and 1 when it deletes the raw click after `RAW_CLICK_RETENTION_DAYS`. So a click can cost up to 11 rows. That is why `MAX_CLICKS_PER_DAY` is 7,500. A click on a link with a click limit writes 1 more row, its count, and a click on a link with targeting that a rule or an A/B variant sent writes 1 more row in the daily totals, so each of them counts as two clicks toward `MAX_CLICKS_PER_DAY`. A password check of a link writes 2 or 3 rows and counts 3 (see below), also on a link of a group. A new link writes 5 or 6 rows, and 3 more for each tag. In a group, a link writes 1 more row, and a channel link 2 more. A changed link and a sign-in write a few rows. The checks run writes 1 row for each health result and each Safe Browsing result, and 2 when a link is or becomes `broken` or enters or leaves `flagged`, plus a few rows for its status: about 30 to 120 rows on a normal day with the Free plan values. Its Fathom step writes one row for each campaign, source, and day that it stores, and 2 for the state of each domain: at most (campaigns of the domain's links) times (their sources plus 2) rows for a day, whatever visitors send. **Check on the next run** writes 1 row. An [app](#apps-oauth) approval writes 8 to 10 rows, a code exchange 4, a refresh 2, and a revoke 4, each with the row of its count. An app that refreshes its token every hour writes about 48 rows a day. An app call writes 2 rows for its count, 3 more for the first call of an hour, and 2 more when it wrote rows, cost more than 1 unit, or was a heavy call. A call that is refused writes none. The daily job plans 8 rows for each app approval that it deletes. |
| D1 storage | 500 MB for one database (5 GB for the account) | A raw click uses about 130 bytes, and up to 1.2 KB with a long referrer. At 7,500 clicks each day, 90 days of raw clicks use about 90 MB. Daily totals are kept permanently: 20 to 230 bytes for each click. The storage guard (`STORAGE_GUARD_MB`) acts at 400 MB. |

The D1 limits are for the whole Cloudflare account, not for one database. When the account reaches a limit, no D1 query runs until 00:00 UTC, also no read. Then every redirect fails. So the app keeps its own budget, `D1_WRITE_BUDGET` (90,000 rows each day, 10,000 under the limit). Clicks, the password form of links, the daily job, imports, and every write of the APIs check it. 5,000 rows of it are kept for the admin and the APIs: clicks, the daily job, and imports stop 5,000 rows before the budget, and a write of an API stops at the budget itself.

- A request that makes a link with channel links (`POST /links` with `channels`, or **Add channel** in the admin) counts its rows before it writes. A post with four channels and 2 tags on each link counts about 67 rows. With 10 channels and 20 tags, about 740. It may use the 5,000 rows of the reserve. When its rows would pass the full `D1_WRITE_BUDGET`, it gets `429` and writes nothing. These rows count as used rows, so on a day with many such requests clicks stop earlier.
- Every other write of the REST API (`POST /links` without channels, `PATCH`, and `DELETE`), `shorturl` of the YOURLS-compatible API, and every write tool of the AI tools endpoint is counted too, with an API token and with an app. Before the write, the request keeps room for the largest write of one request in the budget: 206 rows (a change that moves the destination of a group of 21 links and replaces 20 tags, on a domain with 5 webhooks), and a few rows for its own count. After the write, it puts the rows that D1 really wrote in place of that room. When the room does not fit in the full `D1_WRITE_BUDGET`, the request gets `429` (`budget_reached`) with `Retry-After` at 00:00 UTC and writes nothing. It may use the 5,000 rows of the reserve. So a script or an app in a loop stops at the budget, and never pushes the account to the D1 limit, where every redirect fails. A change in the admin (one link, a setting, a sign-in) is not counted and is never refused.
- A bulk request (`POST /links/bulk`) counts its rows before it writes: up to 7 rows for each link, 3 for each tag of each link, and 1 for each group. 100 links with 2 tags each count about 1,300 rows. It has the budget of an import: it must leave the 5,000 rows of the reserve, the rows of the clicks and of the link password checks that can still come today, and the rows of the daily job when the job has not run today. When its rows do not fit, it gets `429` and writes nothing. These rows count as used rows too.
- Webhooks count their rows too. Each event writes 3 rows for each webhook that gets it, in the batch of the change. These rows count with the request when the request is counted (channel links, bulk create). Each send counts 5 rows. When the sends would pass the full `D1_WRITE_BUDGET`, they wait for the daily job of the next day. "Send test event" counts 8 rows, and gets `429` when they do not fit. Turning a webhook off or on writes a few rows, whatever the number of its events. Deleting a webhook counts 3 rows for each of its events, deletes at most 2,000 events in one request and only as many as fit, and gets `429` when none fits.
- The checks run counts its rows with the rows of the daily job (`cron_rows`), within the same budget: it keeps the rows that today's clicks can still need, checks the budget before each Safe Browsing request and each group of 10 health results (2 rows for each link), and stops with the code `budget` when they do not fit. Each Fathom write counts its real rows in the same transaction, and writes nothing when they do not fit. The rest waits for the next day.
- The daily job counts its webhook rows with its own rows, and within its own budget: 5 rows for each send, up to 300 rows for the click-threshold events of each domain and day, and 2 rows for each event that ends (expired, or of a webhook that is off: at most 1,000 of each in a run) or is deleted.
- A password check of a link counts 3 rows (the check, its usage row, and the result) before the check, in `api_rows` and in `attempt_rows`. Visitors start these writes, so they have their own share of each day: 1/40 of `D1_WRITE_BUDGET` after the reserve, 2,125 rows with the default. The click limit of a day, the daily job, imports, and bulk create leave this share free, so password checks never take the rows of clicks or of the daily job. When the checks of the day reach the share, or the used rows reach `D1_WRITE_BUDGET` minus the 5,000 rows of the reserve, the form answers `429` until 00:00 UTC and checks nothing. A check that is refused (the form is locked, 5 checks of the link started in the last minute, or 100 checks of the link today did not end with the right password) writes nothing. With `D1_WRITE_BUDGET=0` there is no share.
- When `MAX_CLICKS_PER_DAY` or the budget is reached, redirects go on, but clicks are not recorded until 00:00 UTC. Links with a click limit stop until then: they cannot count (see [Link rules](#link-rules)).
- The daily job stops where the budget ends and goes on the next day. It keeps the rows that the clicks and the link password checks of the rest of the day can still need, so the job never takes the place of a click. A domain with a day that does not fit waits, and the other domains go on.
- [App](#apps-oauth) calls (OAuth tokens on the REST API, and tool calls of the AI tools endpoint) have limits that the server holds, for each user on each domain and for the whole install. They are constants in the code, set by the plan values:

  | Limit | Free plan values | Paid plan values (`D1_WRITE_BUDGET=0`) |
  |---|---|---|
  | One user on one domain, AI tools endpoint: tool calls in a minute | 10 | 10 |
  | One user on one domain, AI tools endpoint: units in a UTC day | 200 | 200 |
  | One user on one domain, REST API: requests in a minute | 30 | 60 |
  | One user on one domain, REST API: units in a UTC day | 300 | 2,000 |
  | The whole install, all users and apps, both resources: units in a UTC day | 1,000 | 100,000 |

  A call costs 1 unit when it starts. After the call, the app counts the rows that the call's own statements read and wrote (as D1 counts them): 1 unit for each 1,000 rows read and 1 unit for each 25 rows written, each rounded up. It adds the units after the first one. A search on a domain with 5,000 links costs 5 or 6 units, and one on a domain with 200 links costs 1. A change that writes about 100 rows costs 5. A call that would start at or over a limit is refused and writes nothing, so a call can pass a limit only by its own rows. All the apps of a user share the limits of that user on the domain.

  A list with a search or a filter, and every stats call, is a heavy call. One user on one domain has one open heavy call at a time, and with the Free plan values the install has at most 4. A second one is refused with `Retry-After: 5`. So a burst of calls that start together cannot all pass a limit: at most 4 calls of the install can pass it, each by its own rows. A heavy call that never ended counts as closed after 60 seconds.

  With the Free plan values, all app calls of the install read at most about 1,000 units of 1,000 rows, and about 20 rows of checks for each call: about 1.1 million rows a day (a fifth of the 5 million), whatever the number of users, apps, and domains. They write at most about 1,000 units of 25 rows, and up to 7 rows for the count of each call: at most about 32,000 rows a day, every one counted in the write budget. A call that can write starts only while the budget has room for the largest write (212 rows with its count), so app calls never pass the budget, also when many start together. When the day's budget is used up, no app call runs (`budget_reached`), so apps never take the last rows of the day from redirects. The approval of an app, a code exchange, and a refresh count their rows in the same budget. At the budget, the approval gets `429` (`budget_reached`), and the token endpoint answers `503` with `temporarily_unavailable` and `Retry-After` at 00:00 UTC, and writes nothing: the app keeps its refresh token and tries again the next day. A revoke is never refused: taking access away always works, and its rows are counted.

  A call that a limit refused reads about 12 rows (about 19 on the AI tools endpoint) and writes none. The Worker then remembers the refusal for that token until the limit ends, in its own memory, by the hash of the token: the next calls read 1 row (5 on the AI tools endpoint). It remembers at most 1,000 refusals, and never an address of the caller. A request that is not counted (the tool list, `initialize`, `ping`) reads about 15 rows and writes none. Only the holder of a valid token can make such requests.

  These units count the rows of the request itself. The first attempt of a [webhook](#webhooks) event runs after the response, and has its own counts and limits: at most 4 sends for a request with the Free plan values, 5 rows counted for each send, and no send when the write budget has no room (see above).
- The daily job deletes app approvals one day after they ended: after their 90 days, after 30 days without a refresh, or after a code that the app never exchanged expired. It deletes at most 100 on one domain and 500 in a run, oldest first, and plans 8 rows for each within its budget. It looks at 50 domains in a run; an install with more domains takes them in turns over the days. The rest waits for the next run. An approval that ended works for nothing before it is deleted. In the same step, the job clears the stored hash of a code that an app exchanged more than a day ago, on approvals that go on (2 rows planned for each, with the same limits).
- If other D1 databases in the same account write rows, lower `D1_WRITE_BUDGET` by the rows that they write each day.
- The budget also limits the clicks of a day, so that the daily job can always roll up one day of clicks inside one day's budget. The app records at most (`D1_WRITE_BUDGET` minus 5,000, minus the share of password checks) divided by 11 clicks each day, also when `MAX_CLICKS_PER_DAY` is higher or `0`. With `50000`, that is 3,988 clicks. With the default `90000`, it is 7,534, so the default `MAX_CLICKS_PER_DAY` of 7,500 applies. `npm run deploy` and `npm run cf -- vars set` warn when the budget sets the limit.
- A `D1_WRITE_BUDGET` from `1` to `5010` leaves no room for a click. The app then records no click. Redirects still work, except for links with a click limit. With a budget up to `5119`, the share of password checks has no room for one check (3 rows), so the password form of a link checks no password either.
- 7,500 clicks each day fit in every case. When most clicks go to a few links, the daily job writes fewer rows, and about 18,000 clicks each day fit. If you raise `MAX_CLICKS_PER_DAY`, check the daily job (see [Troubleshooting](#the-daily-job)). A domain that falls behind more each day needs a lower limit.

### Workers Paid plan

For a domain with real traffic, we recommend the Workers Paid plan. On the Free plan, the app records about 7,500 clicks each day, a large import takes several days, and every D1 database in the account shares the daily limits. The Paid plan has no daily D1 limits. It includes 25 billion rows read and 50 million rows written each month, and bills more use. A database can have 10 GB. See [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/).

On the Paid plan, turn off the daily limits of the app: set `D1_WRITE_BUDGET` and `MAX_CLICKS_PER_DAY` to `0` (no limit) and `STORAGE_GUARD_MB` to `8000`. Run these commands in the folder of your install. `npm run deploy` needs the setup token in your shell (see [Run setup](#run-setup)) or `npx wrangler login`:

```sh
npm run cf -- vars set D1_WRITE_BUDGET 0 --no-deploy
npm run cf -- vars set MAX_CLICKS_PER_DAY 0 --no-deploy
npm run cf -- vars set STORAGE_GUARD_MB 8000 --no-deploy
npm run deploy
```

`npm run setup -- --plan paid` does the same, and runs the other setup steps again (each step skips what is done). Commit `wrangler.jsonc` to keep the change.

With these values:

- Every click is recorded.
- The daily job has no write budget. It still makes at most 40 D1 calls in a run, so one run rolls up at most 140 domain-days. A longer backlog takes more runs. It sends up to 200 webhook events in a run, not 4. A request sends up to 20 events right after its change, not 4.
- An import has no daily limit. **Rows to write each day** in the admin, or `--max-rows` on the command line, still sets one.
- No write of the APIs is refused by the budget: a request that makes channel links, a bulk request, and every other write with an API token or an app.
- The storage guard acts at 8,000 MB, under the 10 GB of a database.
- The app still counts its rows in the database, so a change back to the Free plan sees the rows of the day.
- A click can cost up to 11 rows written (see the table above). 50 million rows each month are about 150,000 clicks each day in the worst case, and more when clicks go to a few links.
- [App](#apps-oauth) calls have the larger limits of the Paid plan values (see the table above): 60 REST API requests a minute and 2,000 units a day for a user on a domain, and 100,000 units a day for the install. The limits of the AI tools endpoint stay the same. One user on one domain still has one open heavy call at a time, and the install has no limit of open heavy calls. The token endpoint is never refused for the budget.

Before the account moves back to the Free plan, set the Free plan values first:

```sh
npm run cf -- vars set D1_WRITE_BUDGET 90000 --no-deploy
npm run cf -- vars set MAX_CLICKS_PER_DAY 7500 --no-deploy
npm run cf -- vars set STORAGE_GUARD_MB 400 --no-deploy
npm run deploy
```

The Free plan allows 500 MB for a database. If the database is larger, lower `RAW_CLICK_RETENTION_DAYS` first, and wait until the daily job has deleted enough raw clicks.

## Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| `wrangler deploy` says that the hostname has a CNAME record | A DNS record exists for the domain | Delete the CNAME record. Deploy again. |
| The domain shows a certificate error | The certificate is not issued yet | Wait 5 minutes. |
| Passkey sign-in fails | You opened the sign-in page on a different domain | Use `https://<primary-domain>/login`. |
| The root of a domain redirects to an old URL | The browser keeps 301 redirects in its cache | Change the root redirect to 302. Clear the browser cache. |
| A link that I just changed or deleted still redirects the old way for a moment | The browser keeps a 301 or 308 redirect for 90 seconds. Or [read replicas](#read-replicas-optional) are on, and the copy near you is a moment behind. | Wait a moment and try again. A link that you change often can use 302. To read every redirect from the primary database again, run `npm run cf -- replicas off` (it takes up to 24 hours). |
| An imported YOURLS slug is `admin`, `login`, or `api` | These are reserved paths | In the dry run, choose **Rename with a -1 suffix**, or **Skip these**. |
| The import says "Today's limit is reached" | The import reached the write budget of the day | After 00:00 UTC, choose the same file with the same settings and select **Resume the import**. On the command line, run the command that it printed. See [Import from YOURLS](#import-from-yourls). |
| The import asks to remove the clicks of an earlier import | The domain has the imported clicks of another file, or of other settings | Type the domain name. The old numbers are removed first, so no old number stays. |
| The import screen says "The file could not be read. Try again." | The part of the admin that reads the file did not load, for example in a tab that was open before an update | Choose the file again. If it then says "Reload the page", reload the page and choose the file again. |
| The import says "Another import of this domain is open" | An import of another file, or with other settings, is not finished | Finish it first: choose its file with the same settings and select **Resume the import**. Then start the new import. |
| Clicks of today are not counted after some time | The click limit (`MAX_CLICKS_PER_DAY`) or the write budget (`D1_WRITE_BUDGET`) was reached. Redirects still work, except for links with a click limit. | Wait until 00:00 UTC. If it happens often, see [Plan limits](#plan-limits). |
| A link with a click limit shows the 404 page, but it has not reached its limit | Clicks are stopped for today, so the link cannot count, or the request came from a bot or a link preview (see [Link rules](#link-rules)) | Wait until 00:00 UTC. To keep the link working on such days, remove its click limit. |
| Every redirect fails until 00:00 UTC | The account reached a D1 daily limit. The writes and reads of other D1 databases in the account count too. | Lower `D1_WRITE_BUDGET` by the rows that the other databases write each day. Or use the Workers Paid plan. |
| The admin says that the daily job is late, behind, or has a step that failed | The daily job stopped at a limit, D1 refused a query, or the job did not run | Read the result of the last run. See [The daily job](#the-daily-job). |
| The admin says that the checks run never ran, did not end, is late, or has a step that failed | The second Cron Trigger is missing, Cloudflare ended the run (CPU time), or a service or D1 refused a request | See [The checks run](#the-checks-run). |
| The admin says that webhook events still wait to be sent, or failed for good | The daily job had more events than it sends in one run, or a receiver failed 6 times or for more than 3 days | See `webhooks` in [The daily job](#the-daily-job), and [Retries and order](#retries-and-order). |
| The admin shows a storage warning | The database is larger than `STORAGE_GUARD_MB`. The daily job deletes the oldest raw clicks that are already in the daily totals, then the oldest breakdown rows. | Lower `RAW_CLICK_RETENTION_DAYS`, or use the Workers Paid plan. |
| The admin shows "The SETUP_TOKEN secret is too short" | `SETUP_TOKEN` has fewer than 16 characters | Set a longer token: `npx wrangler secret put SETUP_TOKEN`. |
| `npm run deploy` prints a WARNING about `PRIMARY_DOMAIN` | `vars.PRIMARY_DOMAIN` is still `links.example.com`, or it is not in `routes` | Set your own domain in `wrangler.jsonc`, in both places. |
| `/admin/setup` shows "Not available" | An owner account exists | Sign in at `/login`. |
| `npm run setup` says that Cloudflare does not accept the token | The token is wrong, expired, or for another account | Make a setup token with the [permissions](#the-setup-token-stays-on-your-computer). |
| `npm run setup` or `npm run cf` says that Cloudflare refused a step | The setup token is missing a permission | Add the permission from the [list](#the-setup-token-stays-on-your-computer). Run the command again. |
| `npm run deploy` stops: "The custom domain check failed" | The setup token cannot read the Worker's custom domains, or the account is not known | Fix the token, or set `account_id` in `wrangler.jsonc`. |
| A custom domain is gone after a deploy | `npx wrangler deploy` ran without the domain in `routes` | Run `npm run cf -- domains add <domain>`. Deploy with `npm run deploy`. |
| The Cloudflare screen shows "Changes from the admin are off" | `CF_API_TOKEN` has a permission that is not in the admin token table, it is not limited to your account and its zones, or the admin could not read the token's permissions | Make an [admin token](#the-admin-token-stored-in-the-worker-as-cf_api_token) with exactly the permissions in the table. Run `npm run cf -- secrets set CF_API_TOKEN`. |
| The Cloudflare screen says that the token cannot read a Worker | `vars.WORKER_NAME` is not the `name` in `wrangler.jsonc` | Run `npm run cf -- vars set WORKER_NAME <name>`. |
| The Cloudflare screen says "Missing" for a feature | The admin token does not have that permission | Add the permission that the screen names to the admin token. |
| A Cloudflare change says "sign in again" | Changes need a sign-in in the last 15 minutes | Sign out, sign in, and try again. |
| An app or an AI tool does not connect, or its approval fails | See the table of [When an app does not connect](#when-an-app-does-not-connect) | |

### The daily job

The daily job runs at 06:17 UTC. It rolls up the clicks of past days into daily totals and clears their unique-visitor hashes, and it makes the [click-threshold events](#events) of those days. It deletes raw clicks after `RAW_CLICK_RETENTION_DAYS`, deletes old salts, and runs the storage guard. It sends the [webhook events](#webhooks) that are due, and ends events whose first attempt is more than 3 days old. It deletes expired sign-in data, [app approvals](#apps-oauth) one day after they ended, and webhook events 7 days after they ended. It logs nothing. It stores the result of its last run in the database. The admin shows a warning on the links screen when the last good run is more than 36 hours ago, when a domain is more than one day behind, when a step did not end with `ok`, or when one of the three webhook numbers below is more than 0.

To read the result yourself:

```sh
npx wrangler d1 execute DB --remote --command "SELECT value FROM settings WHERE domain_id = 0 AND key = 'cron_status'"
```

The value has these fields. Times are milliseconds since 1970-01-01 UTC.

| Field | Meaning |
|---|---|
| `started_at` | The start of the last run. When it is later than `ended_at`, the last run did not end. |
| `ended_at` | The end of the last run. |
| `last_ok_at` | The end of the last run in which every step had the code `ok`. |
| `lag_days` | How many days the domain that is the most behind waits for its rollup. `0` means that every day before today is rolled up. |
| `steps` | One code for each step: `salts`, `rollup`, `prune`, `storage`, `webhooks`, `housekeeping`. |
| `webhooks_due` | Webhook events that were still due to be sent at the end of the run. |
| `webhooks_failed` | Webhook events that failed for good in the run: their first attempt was more than 3 days old, or their sixth attempt failed. |
| `thresholds_capped` | Days of a domain that reached the limit of 100 click-threshold events in the run. |

| Code | Meaning | Fix |
|---|---|---|
| `ok` | The step finished. | None. |
| `budget` | The step stopped at the write budget. The rest waits for the next day. In the rollup, a domain with a day that does not fit waits, and the other domains go on. In `webhooks`, each send counts 5 rows. | None, if `lag_days` goes down in the next days. If it grows, see [A day that does not fit in the budget](#a-day-that-does-not-fit-in-the-budget). |
| `calls` | The step stopped at the limit of 40 D1 calls for each run. The rest waits for the next day. | None. This happens after a long pause, or with many domains. |
| `late` | Only in `webhooks`: more events were due than the job sends in one run (4, or 200 with `D1_WRITE_BUDGET=0`). `webhooks_due` has the number that waits. Events of a domain are also sent after the next change on that domain. | None, if `webhooks_due` goes down in the next days. If it stays high on the Free plan, see [Workers Paid plan](#workers-paid-plan). |
| `d1_error` | D1 refused a query. The other steps still ran. Pruning and the storage guard never delete raw clicks that are not in the daily totals. | Wait for the next run. If the code stays for several days, check the [Cloudflare status page](https://www.cloudflarestatus.com/) and open an issue. |

#### A day that does not fit in the budget

The app records only as many clicks in a day as the budget pays for, so this does not happen with settings that stay the same. It can happen after you lower `D1_WRITE_BUDGET`: a day that was recorded with the higher budget can need more rows than the new budget allows. Then `rollup` has the code `budget` every day and `lag_days` grows for that domain. A lower `MAX_CLICKS_PER_DAY` does not help, because the day is already recorded.

Raise the budget for one run of the daily job. The day needs 5,000 rows plus 11 rows for each of its clicks (the job plans 10 rows for the rollup of a click, the most that a click with a [targeting variant](#targeting-and-ab-tests) can write, and keeps 1 for each click that can still come today). For a day with 7,500 clicks, that is `87500`:

```sh
npm run cf -- vars set D1_WRITE_BUDGET 87500 --deploy
```

Wait for the next run of the daily job (06:17 UTC), and check that `lag_days` went down. Then set your own value again with the same command. The D1 limit of 100,000 rows each day is for the whole account, so on that day the other D1 databases in the account must write less. Raw clicks of a day that is not rolled up are never deleted.

### The checks run

The checks run starts each day at 06:47 UTC, 30 minutes after the daily job, with the second Cron Trigger. It sends the requests that go to other hosts: the [Fathom](#fathom) calls, the [Safe Browsing](#safe-browsing) checks, and the [health checks](#link-health) of your link destinations. It runs apart from the daily job, with its own CPU time, its own requests to other hosts, and its own D1 calls, so a slow destination can never stop the daily totals. It logs nothing. It stores the result of its last run in the database, as the daily job does.

With the Free plan values (`D1_WRITE_BUDGET` is not `0`), a run makes at most 6 Fathom calls (yesterday first, then older days) and reads at most 96 KB of the answers for yesterday and one answer more, and at most 32 KB and one answer more for older days (never more than 192 KB in all), computes at most 40 Safe Browsing hashes and sends them in one request, sends at most 20 health requests (a destination and each redirect that it follows count as one each), makes at most 40 D1 calls, and writes its health results in groups of 10 links, each group before the next one starts, and the results of each Safe Browsing request before the next request. With the Paid plan values (`D1_WRITE_BUDGET=0`), a run starts no new Fathom call, no new Safe Browsing request, and no new group of health checks more than 10 minutes after its start, makes at most 200 Fathom calls, sends at most 5,000 health requests, and makes at most 900 D1 calls. Its rows count in the write budget, as the rows of the daily job do.

Cloudflare can end a run, for example at the CPU limit of the Free plan. Then the stored result has a start and no end. The next run then uses half of the health requests and half of the Safe Browsing hashes of that run (at least 4 requests and 30 hashes), and each run that ends raises them again by a quarter, up to the full numbers. The admin warns the owner on the links screen when the checks run never ran while a step is on (the second Cron Trigger may be missing from `wrangler.jsonc`), when the last run did not end, when the last run started more than 36 hours ago, when a step ended with `auth`, `error`, `d1_error`, `share`, or `too_large`, or when a Fathom step ended with `budget`, `calls`, `late`, `limit`, or `rate` (the Fathom numbers then fall behind).

To read the result yourself:

```sh
npx wrangler d1 execute DB --remote --command "SELECT value FROM settings WHERE domain_id = 0 AND key = 'checks_status'"
```

| Field | Meaning |
|---|---|
| `started_at`, `ended_at`, `last_ok_at` | As for the daily job. `last_ok_at` counts a run whose steps all ended with `ok` or `off`. |
| `health_share`, `safety_share` | The health requests and the Safe Browsing hashes of the last run. They are lower after a run that did not end. |
| `steps` | One code for each step: `fathom` (yesterday's Fathom numbers), `safety`, `health`, `fathom_old` (older Fathom days, and the delete of numbers older than 25 months). The code of a Fathom step is the most serious code of its domains: see [Fathom](#fathom) for the code of each domain. |
| `counts` | The numbers of the run: `requests` (requests that were sent to other hosts), `refused` (Safe Browsing requests that were not sent, because the key cannot go in a header: they are not in `requests`), `health_requests`, `links_checked`, `links_broken`, `safety_hashes`, `safety_checked` (links with a new Safe Browsing result), `links_flagged` (links that the run flagged), `flagged_total` (flagged links of the install after the run), `pending_old` (links that stay `pending` for more than 24 hours, so they show the "not checked yet" page; with `pending_old_more` set to 1 there can be more), `fathom_calls` (calls to the Fathom API), and `fathom_days` (days of a domain that were stored). |

| Code | Meaning | Fix |
|---|---|---|
| `ok` | The step did its share. | None. |
| `off` | The step is off: `LINK_HEALTH` is `off`, or the key or token of the step is not set. | None. |
| `budget` | The write budget had no room for its results. The rest waits for the next day. | None, if it is rare. See [Plan limits](#plan-limits). |
| `calls` | The run had no D1 call left for the step. | None. |
| `late` | Only with the Paid plan values: the 10 minutes of the run were up, and links were left. | None. The next run goes on. |
| `limit` | The run had no request to other hosts left. The links that were being checked keep their old result. | None, if it is rare. |
| `share` | Work waits, and the run had no room for it. For `safety`: a link needs more hashes than the run has, and the run has fewer hashes after a run that did not end, so the link waits (see [Safe Browsing](#safe-browsing)). For `fathom_old`: the answers for yesterday were as long as a run may read in all, so no older day was read. | None, if it is rare. If it stays for `safety`, a link has many targeting rules or variants: use fewer destinations in it, or the Paid plan values. If it stays for `fathom_old`, the domain has very many campaign and source texts: the Paid plan values read them. |
| `too_large` | Only for `safety`: a link has more Safe Browsing hashes than one link may have (450), so it is never checked. The other links were checked. The rules for destinations allow no such link. | Report it to the CLCK project. |
| `auth`, `rate`, `error` | A service refused the key, asked to slow down, or failed. | See the section of the service. For Fathom, the code of each domain says more (see [Fathom](#fathom)). For Safe Browsing, `auth` means that Google refused the key (`400`, `401`, or `403`): check that the key is right, that the Safe Browsing API is enabled for its project, and that the key's restrictions allow it. The app sends the key in the `X-Goog-Api-Key` header, which was not tested with a real key before this version: if a right key still gets `auth`, report it. |
| `d1_error` | D1 refused a query. | Wait for the next run. If the code stays for several days, check the [Cloudflare status page](https://www.cloudflarestatus.com/). |