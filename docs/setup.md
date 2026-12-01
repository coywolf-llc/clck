# Set up CLCK on Cloudflare

This guide installs the app in your own Cloudflare account from the command line.

If you used the Deploy button, go to [After the deploy](#after-the-deploy).

## What you need

- A Cloudflare account.
- A domain that uses Cloudflare DNS, in the same account. This is your **primary domain**. You sign in to the admin on this domain.
- Node.js 22.12 or later. Node.js 26 is recommended.
- Git.

The primary domain can be a root domain (`example.com`) or a subdomain (`links.example.com`). The hostname must not have a CNAME record. Delete the record first if one exists.

> **Important:** Passkeys are bound to the primary domain. If you change the primary domain later, each user must add a new passkey.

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
| `FATHOM_API_TOKEN` | No | A Fathom API token with read access. It enables the Fathom funnel reports. |
| `SAFE_BROWSING_API_KEY` | No | A Google Safe Browsing API key. It checks destinations when you make a link. |
| `CF_DOMAINS_API_TOKEN` | No | A Cloudflare API token. It lets you add domains from the admin. See [Add more domains](#add-more-domains). |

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

1. Checks `wrangler.jsonc`. It stops with a message if `database_id` is still the placeholder.
2. Builds the admin interface.
3. Applies the database migrations to the remote D1 database.
4. Deploys the Worker.
5. Attaches the primary domain to the Worker. Cloudflare issues the TLS certificate automatically.

The certificate can take a few minutes.

## After the deploy

If you used the Deploy button, do these steps first:

1. In the Cloudflare dashboard, go to **Workers & Pages** and open the Worker.
2. Go to **Settings** > **Variables and Secrets**. Make sure that `SETUP_TOKEN`, `SESSION_SECRET`, and `ENCRYPTION_KEY` have values.
3. Go to **Settings** > **Variables and Secrets**. Set `PRIMARY_DOMAIN` to your primary domain.
4. Go to **Settings** > **Domains & Routes**. Add your primary domain as a **Custom domain**.
5. In the cloned repository, set the same domain in `wrangler.jsonc` (`vars.PRIMARY_DOMAIN` and `routes`). If you do not, the next build deletes the values.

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

The rule matches `POST` requests to `/admin/api/auth/*` and `/admin/api/setup/*` only. These are the calls that check a passkey, a password, a code, a recovery code, or the setup token. The `/login` page itself only loads the sign-in screen. Cloudflare counts the requests. The app still stores no IP address.

## 8. Remove the setup token

```sh
npx wrangler secret delete SETUP_TOKEN
```

## 9. Test

1. Sign in at `https://<primary-domain>/login`.
2. In **Links**, select **New link**. Type a destination and select **Create link**.
3. Open the short link in a private browser window. Make sure that it redirects.

## 10. Set the root of each domain

The root is the domain without a path, for example `https://example.com/`. Each domain has its own root setting.

1. In the admin, go to **Domains and API**.
2. Select **Settings** for the domain.
3. In **Root of the domain**, select one option:

| Option | Result |
|---|---|
| Redirect to a URL | Sends visitors to the URL that you type. You select 301 (permanent) or 302 (temporary). |
| Not found (404) | Shows the 404 page. This is the default. |

4. Select **Save settings**.

A link-in-bio page for the root arrives in a later version.

Example: redirect `clck.io` to `https://get.clck.io/` and `coywolf.io` to `https://coywolf.com/`.

Use 302 until you are sure about the target. Browsers keep 301 redirects in their cache.

## Reserved paths

These paths are used by the app on every domain. You cannot use them as slugs.

| Path | Use |
|---|---|
| `/` | The root setting of the domain |
| `/login` | Sign-in page. It redirects to `/admin` after sign-in. |
| `/admin` and `/admin/*` | Admin interface, including its files in `/admin/assets/*` |
| `/api/*` | API for the domain |
| `/yourls-api.php` | YOURLS-compatible API |
| `/_health` | Health check. It returns `200`. |
| `/robots.txt` | Tells search engines not to crawl `/admin`, `/login`, `/api`, and `/yourls-api.php` |
| `/favicon.ico` | Returns `404` |

The admin and the sign-in page work only on the primary domain. On other domains, `/login` and `/admin` redirect to the same path on the primary domain.

Reserved paths are not case-sensitive. `/Admin` is also reserved. A request for `/Admin` redirects to `/admin`.

## Add more domains

Each domain must use Cloudflare DNS in the same account.

**Method A: in `wrangler.jsonc`**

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

**Method B: from the admin**

This method arrives in a later version. Until then, use method A.

1. Make a Cloudflare API token that can edit Workers custom domains for your account and zones.
2. Set it as the `CF_DOMAINS_API_TOKEN` secret.
3. In the admin, go to **Domains and API** > **Add domain**.

With method B, also add the route to `wrangler.jsonc`. If you do not, the next deploy can remove the domain.

Each domain has its own API at `https://<domain>/api/v1`. A token works on one domain only. You make tokens in **Domains and API** > **Settings** for the domain > **API tokens**.

## Connect EmDash (Coywolf Pack)

1. In the admin, go to **Domains and API** and select **Settings** for the domain.
2. In **API tokens**, type a name, select the scopes `links:write` and `stats:read`, and select **Create token**. Copy the token. You cannot see it again.
3. In EmDash, open the Coywolf Pack settings.
4. Set the API base URL to `https://<domain>/api/v1`.
5. Paste the token.
6. Add the domain as an allowed network host for the plugin.

## Use the YOURLS-compatible API

Tools that work with the YOURLS API can use `https://<domain>/yourls-api.php`. Make an API token for the domain in **Domains and API**. Send it as the `signature` parameter.

| Action | Token scope | Result |
|---|---|---|
| `shorturl` | `links:write` | Makes a short link. Parameters: `url`, optional `keyword` and `title`. A `url` without a scheme gets `http://`, as in YOURLS. |
| `expand` | `links:read` | Returns the destination of a short link. Parameter: `shorturl` (the slug or the full short URL). |

Formats: `format=xml` (the default), `format=json`, and `format=simple`.

The token is checked before the action, as in YOURLS. A request without a valid token gets `403`, also when the action is unknown.

Differences from YOURLS:

- Only the plain `signature` is accepted. The time-limited form (`timestamp` with an MD5 signature) and user name and password are not.
- Responses have no `ip` key. The app does not store IP addresses.
- When no `title` is given, the title stays empty. The app does not fetch the destination page.
- `format=jsonp` is not supported.
- A `POST` body can have at most 16 KB. A larger body gets `413`.
- The other actions (`url-stats`, `stats`, `db-stats`) arrive with click reports.

## Import from YOURLS

> This section describes Phase 2. The import screen in the admin and the import script (`npm run import:yourls`) arrive in Phase 2. They do not work yet.

For a small database, use **Import** in the admin. Upload a `mysqldump` file.

For a large database, use the command line:

```sh
npm run import:yourls -- --file yourls.sql --prefix yourls_ --timezone America/Chicago --dry-run
```

Read the dry-run report. Then run the command again without `--dry-run`.

IP address columns are not read.

## Update

```sh
git pull
npm install
npm run deploy
```

`npm run deploy` applies new migrations before it deploys.

If you used the Deploy button, your copy is a separate repository. Pull changes from this repository into your copy. Cloudflare then builds and deploys it automatically.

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
- (Phase 2, with click reports.) Country comes from Cloudflare's request data. The app does not read the IP address to get it.
- (Phase 2, with click reports.) For unique-visitor counts, the app makes a hash of the IP address, user agent, link, and a random salt. It does this in memory. It stores the hash only. The salt changes each day and the old salt is deleted. To turn this off, set `vars.UNIQUE_VISITORS` to `off`.
- (Phase 2, with click reports.) The app keeps the full referrer for reports.
- Keep `observability.enabled` set to `false`.

## Plan limits

These are the Workers Free plan limits that apply to this app:

| Limit | Free plan | Effect |
|---|---|---|
| Worker requests | 100,000 each day | Each redirect, API call, and admin call is one request. |
| CPU time | 10 ms for each request | Enough for a redirect. A password sign-in can take more, because the password hash is slow on purpose. Cloudflare allows this when it is rare. Passkey sign-in is fast. |
| D1 rows read | 5 million each day | A redirect reads 1 or 2 rows. A search in the admin reads every link of the domain. |
| D1 rows written | 100,000 each day | Now: a new or changed link and a sign-in write a few rows. A redirect writes none. From Phase 2 (click recording): each click writes about 3 rows. That is about 30,000 clicks each day. |
| D1 storage | 500 MB for one database (5 GB for the account) | From Phase 2: raw clicks are kept for 90 days. Daily totals are kept permanently. |

For more traffic, use the Workers Paid plan. See [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/).

## Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| `wrangler deploy` says that the hostname has a CNAME record | A DNS record exists for the domain | Delete the CNAME record. Deploy again. |
| The domain shows a certificate error | The certificate is not issued yet | Wait 5 minutes. |
| Passkey sign-in fails | You opened the sign-in page on a different domain | Use `https://<primary-domain>/login`. |
| The root of a domain redirects to an old URL | The browser keeps 301 redirects in its cache | Change the root redirect to 302. Clear the browser cache. |
| (Phase 2) An imported YOURLS slug is `admin`, `login`, or `api` | These are reserved paths | Rename the slug in the import dry run. |
| (Phase 2) Clicks do not show | The daily D1 write limit was reached | Wait until 00:00 UTC, or use the Workers Paid plan. |
| The admin shows "The SETUP_TOKEN secret is too short" | `SETUP_TOKEN` has fewer than 16 characters | Set a longer token: `npx wrangler secret put SETUP_TOKEN`. |
| `npm run deploy` prints a WARNING about `PRIMARY_DOMAIN` | `vars.PRIMARY_DOMAIN` is still `links.example.com`, or it is not in `routes` | Set your own domain in `wrangler.jsonc`, in both places. |
| `/admin/setup` shows "Not available" | An owner account exists | Sign in at `/login`. |
