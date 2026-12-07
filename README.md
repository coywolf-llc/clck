<p align="center">
  <a href="https://get.clck.io/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/clck-logo-white.svg">
      <img src="docs/images/clck-logo.svg" alt="CLCK" width="250">
    </picture>
  </a>
</p>

<h1 align="center">Short links on your own domain, hosted and served on Cloudflare</h1>

<p align="center">
  CLCK is an open-source, privacy-first, full-featured URL shortener you install on Cloudflare Workers. It's easy to install, supports the Workers Free plan, and is the perfect replacement for Bitly.
</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/coywolf-llc/clck"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a>
</p>

<p align="center">
  <a href="https://get.clck.io/">get.clck.io</a> · <a href="#four-ways-to-install">Read the install steps</a>
</p>

![The CLCK links list: short links with their tags, rules, and a 14-day click sparkline for each](docs/images/links-list.webp)

- One Worker and one D1 database
- Runs on the Workers Free plan
- Passkey sign-in
- No IP addresses stored
- MIT license and no telemetry

## Everything a short link needs

Make links fast, see what every click did, and keep the data in your own account.

### Shorten, tag, and find any link fast

Paste a URL into **Quick shorten**, and the short link is made and copied. Tags, filters, and **Jump to** keep a long list easy to work with, and bulk select handles many links at once.

![Quick shorten on the CLCK links list, filled in: the long URL www.example.com/best-books-of-2026, the slug books on go.example.com, and the Seasonal campaign UTM template, above the domain's clicks, unique visitors and bot clicks for 30 days](docs/images/quick-shorten.webp)

- Several domains, each with its own root, not-found page, and API
- Filters for tags, link states, and broken destinations
- Bulk select: copy, export a CSV file, edit tags, or delete
- **Jump to** (⌘K or Ctrl+K) finds a link by its slug, shortens a pasted URL, and switches domains

### See what every click did

Each link shows its all-time clicks and a 14-day sparkline. Link analytics adds clicks for each day or hour against the previous period, and where the clicks came from.

![CLCK link analytics: clicks for each day compared with the previous period, with referrers and countries](docs/images/link-analytics.webp)

- Referrers, countries, devices, browsers, and operating systems
- A bot filter and estimated unique visitors
- Totals for each domain, and a CSV file for each report
- PDF reports, made by your browser's **Save as PDF**

### UTM parameters without the spreadsheet

Save UTM templates for each domain and pick one when you make a link, or type the parameters yourself. Choose channels, and CLCK makes one more link for each, so a newsletter and a podcast get their own clicks.

![The new link form in CLCK with a UTM template and four channels, and the list of links it will make](docs/images/campaigns.webp)

- Three UTM modes: none, a template, or manual
- Every link it will make, listed before you save
- Channel links fold under their main link in the list
- The clicks of each channel side by side

### Send each click where it should go

Give a link an expiry, a click limit, or a password, show a preview page first, or pass the rest of the path through. Targeting sends visitors to different destinations by country and device, and an A/B split divides clicks between 2 to 4 destinations by weight.

![A CLCK link with targeting rules by country and device and an A/B split, with the clicks of each](docs/images/targeting.webp)

- 301, 302, 307, or 308 redirects
- Up to 10 targeting rules for each link
- A preview page for any link: add `~` after the slug
- The clicks of each rule and variant, with a CSV file

### A link-in-bio page and QR codes, built in

Make the root of a domain a link-in-bio page: a title, a short text, and up to 50 links in the order you set. The Worker builds the page with no script, no cookie, and no view counter.

![The CLCK link-in-bio editor with its list of links and a preview of the page](docs/images/link-in-bio.webp)

- Short links on the page count their clicks like any other
- A preview while you edit
- A QR code for every link, made in your browser
- SVG or PNG, with a choice of error correction, size, and quiet zone

### Connect your tools

Each domain has its own REST API and tokens, and a YOURLS-compatible API keeps old scripts working. Signed webhooks report new, changed, and deleted links.

![The API tokens of a CLCK domain, with the base URLs of its REST API and its YOURLS-compatible API](docs/images/api-tokens.webp)

- An MCP server for AI tools on your computer, read-only by default
- An AI tools endpoint and apps for hosted AI tools, approved on CLCK's own screen and off until you turn them on
- Optional Fathom Analytics visits and conversions next to your clicks
- Short links for EmDash posts through [Coywolf Pack](https://coywolf.com/apps/coywolf-pack-for-emdash/)

### Bring your links from YOURLS or Bitly

Import a YOURLS database dump, Bitly's **Export all links** file, or any CSV file with a slug and a destination. The file is read on your computer, and a dry run shows what will change before anything is written.

![The dry-run report of a Bitly export in CLCK: the links it will add before anything is written](docs/images/bitly-import.webp)

- YOURLS links come with their daily click totals
- IP addresses in a YOURLS dump never leave your computer
- An import can be paused, resumed, and run again, and its imported click numbers can be removed
- A YOURLS-compatible API at `/yourls-api.php`

## Private by design

CLCK runs in your Cloudflare account and sends nothing to the project. Here's everything a click keeps.

### What a click stores

- The link and the time
- The referrer
- The country, from Cloudflare
- The device type, browser, and operating system, by name only
- Whether it looks like a bot
- The targeting rule or A/B variant that sent it, by its ID
- For unique visitors, a short hash that's cleared when the day's totals are made

### What it never stores

- The IP address, in the database or the logs
- A tracking cookie. The only visitor cookie remembers a correct link password for 24 hours.
- Browser or system versions

Raw clicks are deleted after 90 days by default, and the daily totals stay. Safe Browsing checks send 4-byte hash prefixes, never a URL.

## And there's more

The details that make it work for a real domain.

- **Invites and roles.** Invite people by link, and give each one a viewer or editor role on each domain.
- **An app on your devices.** Install the admin as an app on your phone, tablet, or computer. It opens in its own window and updates when you choose.
- **Share to CLCK.** On Android, share a link from any app to the installed app. CLCK removes the tracking parameters, makes a short link, and copies it. A link of one of your own sites can get that site's UTM template.
- **Passkeys first.** Sign in with a passkey. Authenticator-app codes, recovery codes, and a password are the fallbacks.
- **Link health.** A daily check visits a few destinations and marks a link broken after two failed checks in a row.
- **Safe Browsing.** Optional Google Safe Browsing checks before a save and over time, for non-commercial installs. Only 4-byte hash prefixes are sent.
- **Cloudflare in the admin.** Domain checks, edge security, WAF and cache rules, the sign-in rate limit, cache purge, and the Worker's status.
- **Setup in one command.** `npm run setup` checks the domain, makes the database, sets the secrets, and deploys.
- **Versions and rollback.** `npm run cf` changes secrets, variables, and custom domains, and rolls back to an earlier version.
- **Made for the Free plan.** CLCK stops recording clicks before your account reaches its daily D1 limit, so redirects keep working.
- **Bulk create.** Make up to 100 links in one API request, all or nothing.
- **Your domain's root.** Each domain's root can redirect to a URL, show its link-in-bio page, or show the 404 page.
- **Destination history.** Every change of a link's destination is kept, newest first, in its analytics. An editor can restore an older destination.
- **Click milestones.** Webhooks tell your tools when a link passes 100, 1,000, or more clicks.

## Free software on Cloudflare's plans

CLCK doesn't charge anything. It runs on either Workers plan in your own account.

### Workers Free

For trying CLCK and for light traffic.

- Records about 7,500 clicks a day
- Redirects keep working after that, and recording starts again at 00:00 UTC
- Uses 2 of the 5 Cron Triggers a Free account has
- The daily D1 limits are shared by every database in the account

### Workers Paid

Recommended for a domain with real traffic.

- No daily click limit of its own
- [Four commands](docs/setup.md#workers-paid-plan) turn off CLCK's Free plan limits
- `npm run setup` asks for your plan and sets them for you

Cloudflare bills you for its plans. See the [plan limits](docs/setup.md#plan-limits) in the setup guide.

## Four ways to install

All four give the same result. You need a Cloudflare account and a domain that uses Cloudflare DNS.

1. **Deploy button.** Click **Deploy to Cloudflare**, then do the few steps in [After the deploy](docs/setup.md#after-the-deploy).
2. **One command.** Make a setup token, then run `npm run setup`. It checks the domain, makes the database, sets the secrets, and deploys. See [Set up with a Cloudflare API token](docs/setup.md#set-up-with-a-cloudflare-api-token).
3. **Step by step.** Follow the [setup guide](docs/setup.md) on the command line, one step at a time.
4. **AI coding tool.** Open the repository in a tool that reads skills or `AGENTS.md`, such as Claude Code, and ask it to set CLCK up on your Cloudflare account. It follows the [deploy skill](.claude/skills/deploy-to-cloudflare/SKILL.md).

## Questions

Short answers here. The [setup guide](docs/setup.md) has the details, and [GitHub Issues](https://github.com/coywolf-llc/clck/issues) is the place to ask.

<details>
<summary><strong>Is CLCK really free?</strong></summary>

Yes. CLCK is open source under the MIT license, and it doesn't charge money. It runs in your own Cloudflare account, on the Workers Free plan or the Workers Paid plan, and Cloudflare bills you for what that plan costs.

</details>

<details>
<summary><strong>Is there a hosted version?</strong></summary>

No. CLCK doesn't host links for other people. You install your own copy in your own Cloudflare account, and you own it.

</details>

<details>
<summary><strong>Where are my links and clicks stored?</strong></summary>

In a D1 database in your Cloudflare account. CLCK collects no telemetry, and nothing is sent to the project. One time a day, your Worker asks GitHub for the number of the latest CLCK release, so the admin can tell you about an update. That request has nothing of your install in it, and you can turn it off on the Account screen. Optional services, such as Fathom Analytics and Google Safe Browsing, are used only when you connect them.

</details>

<details>
<summary><strong>Does it track visitors?</strong></summary>

It counts clicks. A click stores the link, the time, the referrer, the country, and the device, browser, and operating system. It never stores the IP address.

Estimated unique visitors come from a short hash made with a key that changes every day, and the hash is cleared when the day's totals are made. You can turn unique visitors off.

</details>

<details>
<summary><strong>Do I need the Workers Paid plan?</strong></summary>

No. On the Workers Free plan, CLCK records about 7,500 clicks a day, and redirects keep working after that. The Free plan's D1 limits are shared by every database in your account, so for a domain with real traffic, the Workers Paid plan is recommended. Four commands then turn off CLCK's own daily limits.

</details>

<details>
<summary><strong>How do I update CLCK?</strong></summary>

On a computer, `git pull` and `npm run deploy`. Or let Cloudflare do it: connect your fork on GitHub to the Worker one time, and each new release deploys when you select **Sync fork** on GitHub. Your settings stay in Cloudflare, not in the fork. See [Deploy from GitHub](docs/setup.md#deploy-from-github).

</details>

<details>
<summary><strong>Can I bring my links from YOURLS or Bitly?</strong></summary>

Yes. Import a YOURLS database dump with its daily click totals, Bitly's **Export all links** file, or any CSV file with a slug and a destination. A dry run shows what will change first, and the file is read on your computer.

</details>

## Your links, your domain, your account

Install CLCK in your Cloudflare account. It's free and open source.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/coywolf-llc/clck)

## License

MIT. See [LICENSE](LICENSE).

This project reads the YOURLS database and API formats for compatibility. YOURLS is also MIT-licensed.

<p align="center">A <a href="https://coywolf.com/">Coywolf</a> Adaptation</p>
