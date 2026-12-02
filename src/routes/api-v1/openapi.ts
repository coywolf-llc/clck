/** OpenAPI 3.1 description of the REST API (spec section 11). */
export function openApiDocument(baseUrl: string): Record<string, unknown> {
  const utm = {
    type: "object",
    properties: {
      source: { type: ["string", "null"] },
      medium: { type: ["string", "null"] },
      campaign: { type: ["string", "null"] },
      term: { type: ["string", "null"] },
      content: { type: ["string", "null"] },
      extra: {
        type: ["object", "null"],
        additionalProperties: { type: "string" },
        description: "Custom query parameters. Names and values are made lowercase.",
      },
    },
  };
  const targeting = {
    type: ["object", "null"],
    description:
      "Targeting rules and an A/B split. The first rule whose countries and devices both match gives the destination. When no rule matches, the split picks a variant by its weight: with UNIQUE_VISITORS on, a visitor keeps one variant for a UTC day; else each request is random. Else the link's own destination. Path passthrough, the query mode, and the UTM values apply to every destination. Each click stores the rule (r:<id>) or variant (s:<id>) that it got. At most 16 KB of JSON. null removes it.",
    properties: {
      rules: {
        type: "array",
        maxItems: 10,
        items: {
          type: "object",
          required: ["id", "destination"],
          properties: {
            id: {
              type: "string",
              pattern: "^[a-z0-9]{1,8}$",
              description: "Used one time in the link (rules and variants). Clicks store it.",
            },
            countries: {
              type: "array",
              maxItems: 50,
              items: { type: "string", pattern: "^[A-Z0-9]{2}$" },
              description: "Two-letter codes as Cloudflare sends them, for example DE.",
            },
            devices: { type: "array", items: { enum: ["desktop", "mobile", "tablet"] } },
            destination: { type: "string", format: "uri" },
          },
          description: "A rule needs at least one country or one device.",
        },
      },
      split: {
        type: "array",
        description: "2 to 4 variants, or none.",
        maxItems: 4,
        items: {
          type: "object",
          required: ["id", "weight"],
          properties: {
            id: { type: "string", pattern: "^[a-z0-9]{1,8}$" },
            weight: {
              type: "integer",
              minimum: 1,
              maximum: 100,
              description: "The weights are shares of their sum.",
            },
            destination: {
              type: ["string", "null"],
              format: "uri",
              description: "null: the link's own destination.",
            },
          },
        },
      },
    },
  };
  const link = {
    type: "object",
    required: ["id", "slug", "short_url", "destination"],
    properties: {
      id: { type: "integer" },
      slug: { type: "string" },
      short_url: { type: "string", format: "uri" },
      destination: { type: "string", format: "uri" },
      title: { type: ["string", "null"] },
      status_code: { enum: [301, 302, 307, 308] },
      query_mode: { enum: ["pass", "drop"] },
      utm,
      tags: { type: "array", items: { type: "string" } },
      note: { type: ["string", "null"] },
      source: {
        enum: ["admin", "api", "emdash", "yourls-import", "csv-import"],
        description: "csv-import: a link of a CSV or a Bitly import (import_kind says which).",
      },
      import_kind: {
        enum: ["csv", "bitly", null],
        description:
          "Read-only. The import that made the link: csv (a CSV file) or bitly (a Bitly export). Null for every other link.",
      },
      external_key: { type: ["string", "null"] },
      group_id: {
        type: ["integer", "null"],
        description:
          "The group of a main link and its channel links. Every link of a group has the destination of the group.",
      },
      channel: {
        type: ["string", "null"],
        description: "The channel key of a channel link. Null for a main link and any other link.",
      },
      created_at: { type: "string", format: "date-time" },
      updated_at: { type: "string", format: "date-time" },
      expires_at: {
        type: ["string", "null"],
        format: "date-time",
        description: "After this time the link no longer redirects.",
      },
      max_clicks: {
        type: ["integer", "null"],
        description: "The link no longer redirects after this many counted clicks.",
      },
      counted_clicks: {
        type: "integer",
        description:
          "The clicks that count toward max_clicks: since the limit was set, without bots.",
      },
      has_password: {
        type: "boolean",
        description: "The link asks for a password. The password is never returned.",
      },
      preview: { type: "boolean", description: "The link shows a preview page first." },
      path_passthrough: {
        type: "boolean",
        description: "The rest of the request path is added to the destination's path.",
      },
      targeting: { $ref: "#/components/schemas/Targeting" },
      active: { type: "boolean", description: "False when the link no longer redirects." },
      inactive_reason: { enum: ["expired", "limit_reached", null] },
      health: {
        type: "object",
        description:
          "The last health check of the destination, from the daily checks run (06:47 UTC). Two failed checks in a row make a link broken. 401, 403, 429, and other unclear answers are unknown. All null before the first check and after a change of the destination.",
        properties: {
          status: { enum: ["ok", "failing", "broken", "unknown", null] },
          code: { type: ["integer", "null"], description: "The HTTP status of the last answer." },
          hops: {
            type: ["integer", "null"],
            description: "The redirects that the check followed.",
          },
          reason: {
            enum: [
              "network",
              "timeout",
              "redirects",
              "invalid",
              "scheme",
              "user_info",
              "port",
              "too_long",
              "not_public",
              "own_host",
              null,
            ],
            description: "Why the check has no HTTP status, or why the URL was not requested.",
          },
          checked_at: { type: ["string", "null"], format: "date-time" },
        },
      },
      safety: {
        type: "object",
        description:
          "The Google Safe Browsing result of every destination of the link (its own and those of its targeting rules and A/B variants), only when the install has a Safe Browsing key. ok: no match at checked_at (never a promise that a page is safe). flagged: a match, with the threat type; a visitor gets a warning page while Google's answer is valid (until valid_until), and a neutral page that says the link was not checked recently after it, until the next check. pending: made or changed while a key was set, not checked yet (checked_at is the time it got this status); after 24 hours a visitor gets a page before the destination. null: never checked (made without a key, or imported).",
        properties: {
          status: { enum: ["ok", "pending", "flagged", null] },
          threat: {
            enum: [
              "MALWARE",
              "SOCIAL_ENGINEERING",
              "UNWANTED_SOFTWARE",
              "POTENTIALLY_HARMFUL_APPLICATION",
              null,
            ],
          },
          checked_at: { type: ["string", "null"], format: "date-time" },
          valid_until: {
            type: ["string", "null"],
            format: "date-time",
            description:
              "For flagged: until when Google's answer is valid (Google's cache duration after the check, at most a day). Null otherwise.",
          },
        },
      },
    },
  };
  const linkInput = {
    type: "object",
    required: ["destination"],
    properties: {
      destination: { type: "string", format: "uri", maxLength: 2048 },
      slug: {
        type: "string",
        description: "Letters, digits, -, _, and . (1 to 100). Made when not given.",
      },
      title: { type: "string", maxLength: 200 },
      tags: { type: "array", items: { type: "string", maxLength: 40 }, maxItems: 20 },
      utm,
      status_code: { enum: [301, 302, 307, 308] },
      query_mode: { enum: ["pass", "drop"] },
      note: { type: "string", maxLength: 1000 },
      external_key: {
        type: "string",
        maxLength: 200,
        description:
          'Makes the call idempotent. The same key returns the existing link with 200. The key of a deleted link returns 409. With channels, the channel link of channel c gets the key <external_key>:<c>, so the key, ":", and each channel key fit in 200 characters.',
      },
      hold: {
        const: true,
        description:
          'When a link is made only. true holds the new links from the link health check: CLCK sends no request to their destination until a person saves the link in the admin, or clicks "Check on the next run" there. Send it when a program that reads text from other people (an AI tool) chose the destination. Only true is taken, a change of a link refuses the field, and no API request ends a hold. A link that an app makes with OAuth is always held.',
      },
      template: {
        type: "integer",
        description:
          "A UTM template of the domain (GET /utm-templates). Its values are copied into the new links. {slug} becomes the slug of the main link. Values in utm win, field by field. Checked only when a link must be made.",
      },
      channels: {
        type: "array",
        items: { type: "string" },
        maxItems: 10,
        description:
          "Channel keys (GET /utm-templates). One more link for each channel, in one group with the main link. Its slug is <main slug>-<channel suffix>. The channel sets utm_source and utm_medium. Its other values are those of the main link. A key given two times counts one time. At most 10 channels.",
      },
      expires_at: {
        type: ["string", "null"],
        format: "date-time",
        description:
          "An ISO time with a time zone, at least 1 minute ahead. After it the link no longer redirects. null: never.",
      },
      max_clicks: {
        type: ["integer", "null"],
        minimum: 1,
        maximum: 1_000_000_000,
        description:
          "The link no longer redirects after this many clicks, counted from when the limit is set. Bots do not count. Small limits are approximate: requests at the same moment can pass the limit. null: no limit.",
      },
      password: {
        type: ["string", "null"],
        writeOnly: true,
        minLength: 12,
        maxLength: 256,
        description:
          "Visitors type it before the redirect. Stored as a hash, never returned. null removes it. Not taken by POST /links/bulk. Channel links get the same password.",
      },
      preview: { type: "boolean", description: "Show a page with the destination first." },
      path_passthrough: {
        type: "boolean",
        description:
          "Add the rest of the request path to the destination's path: /gh/clck/issues with the destination https://github.com/coywolf goes to https://github.com/coywolf/clck/issues.",
      },
      targeting: { $ref: "#/components/schemas/Targeting" },
    },
  };
  const madeLink = {
    allOf: [{ $ref: "#/components/schemas/Link" }],
    type: "object",
    properties: {
      created: {
        type: "boolean",
        description: "True when this request made the link. False when it existed.",
      },
    },
  };
  const made = {
    type: "object",
    properties: {
      links: {
        type: "array",
        description: "Every link that the request names, the main link first.",
        items: madeLink,
      },
      skipped: {
        type: "array",
        description:
          "Channels whose channel link was deleted. A deleted channel link is not made again.",
        items: {
          type: "object",
          properties: {
            channel: { type: "string" },
            id: { type: "integer" },
            slug: { type: "string" },
            reason: { enum: ["deleted"] },
          },
        },
      },
    },
  };
  const bulkInput = {
    type: "object",
    required: ["links"],
    properties: {
      links: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: { $ref: "#/components/schemas/LinkInput" },
        description:
          "Each item as for POST /links. At most 100 links in all, channel links counted. Every slug and every external key of the request, channel slugs and derived keys included, must be there one time.",
      },
    },
  };
  const bulkMade = {
    type: "object",
    properties: {
      items: {
        type: "array",
        description: "One answer for each item, in the order of the request.",
        items: { $ref: "#/components/schemas/MadeLinks" },
      },
    },
  };
  const itemsError = {
    type: "object",
    properties: {
      error: {
        type: "object",
        properties: {
          code: {
            type: "string",
            description:
              "The code of the items when they all have the same one, else items_failed.",
          },
          message: { type: "string" },
          items: {
            type: "array",
            description: "Each item that cannot be made. Nothing of the request was made.",
            items: {
              type: "object",
              properties: {
                index: { type: "integer", description: "The place of the item in links, from 0" },
                status: { type: "integer", description: "400, 409, or 422" },
                field: { type: ["string", "null"] },
                code: { type: "string" },
                message: { type: "string" },
                threat: {
                  type: "string",
                  description: "unsafe_destination only: the threat type of Google Safe Browsing.",
                },
              },
            },
          },
        },
      },
    },
  };
  const channel = {
    type: "object",
    description:
      "A channel of the domain, for example Bluesky. A channel link gets its utm_source and utm_medium, and the slug <main slug>-<suffix>.",
    properties: {
      key: {
        type: "string",
        description:
          "a-z, 0-9, and -. It never changes. A channel link's external_key ends in :<key>.",
      },
      name: { type: "string" },
      source: { type: "string", description: "utm_source, lowercase" },
      medium: { type: ["string", "null"], description: "utm_medium, lowercase" },
      suffix: { type: "string", description: "The slug ending of a channel link" },
      position: { type: "integer", description: "The order in lists" },
      created_at: { type: "string", format: "date-time" },
    },
  };
  const template = {
    type: "object",
    description:
      "A UTM template of the domain. Its values are copied into a link when the link is made. A later change of the template changes no link.",
    properties: {
      id: { type: "integer" },
      name: { type: "string" },
      utm: {
        ...utm,
        description:
          "Lowercase values. {slug} in a value becomes the slug of the main link. Values in the utm of a request win over the template, field by field.",
      },
      channels: {
        type: "array",
        items: { type: "string" },
        description:
          "Keys of channels that the admin form selects for this template. A request makes channel links only for the channels that it names.",
      },
      created_at: { type: "string", format: "date-time" },
      updated_at: { type: "string", format: "date-time" },
    },
  };
  const error = {
    type: "object",
    properties: {
      error: {
        type: "object",
        properties: {
          code: { type: "string" },
          message: { type: "string" },
          field: {
            type: "string",
            description:
              "The field of the problem, when there is one, for example slug or targeting.rules.2.countries.",
          },
          threat: {
            type: "string",
            description:
              "unsafe_destination only: the threat type that Google Safe Browsing lists for the destination of `field`.",
          },
        },
      },
    },
  };
  /** The answer of a write that Safe Browsing refused (Q115). */
  const unsafe = {
    description:
      "unsafe_destination: with a Safe Browsing key, a destination of the link (field: destination, targeting.rules.N.destination, or targeting.split.N.destination) may be unsafe by Google Safe Browsing (threat). Nothing was written. No role can override it. Advisory provided by Google.",
    content: { "application/json": { schema: error } },
  };
  const errors = {
    "400": { description: "Not valid", content: { "application/json": { schema: error } } },
    "401": { description: "No valid token", content: { "application/json": { schema: error } } },
    "403": {
      description: "The token belongs to another domain, or has no such scope",
      content: { "application/json": { schema: error } },
    },
  };
  /**
   * The answer of a write when today's write budget has no room for it (Phase 6 review, C2):
   * every write keeps the room of the largest write of one request before it writes.
   */
  const noRoom = {
    description:
      "budget_reached: today's write budget has no room for a write. Every POST, PATCH, and DELETE keeps room for the largest write of one request before it writes, and then counts the rows that it wrote. Nothing was written. Retry-After gives the seconds to 00:00 UTC. With an OAuth access token also call_limit or install_limit: the calls of this minute, the units of this day, or an open search or report of this user (Retry-After gives the seconds to wait).",
    content: { "application/json": { schema: error } },
  };
  const id = { name: "id", in: "path", required: true, schema: { type: "integer" } };
  const count = { type: "integer", minimum: 0 };
  const totals = {
    type: "object",
    properties: {
      clicks: {
        ...count,
        description: "Clicks without bot clicks. With bots=1, the bot clicks are included.",
      },
      estimated_uniques: {
        ...count,
        description:
          "The sum of the unique visitors of each link and day. A visitor on two links or two days counts more than once.",
      },
      bots: { ...count, description: "Bot clicks." },
      imported: {
        ...count,
        description:
          "Clicks from an import (YOURLS). With bots=1, imported bot clicks are included.",
      },
      imported_bots: { ...count, description: "Imported bot clicks." },
    },
  };
  const day = {
    allOf: [{ $ref: "#/components/schemas/Totals" }],
    type: "object",
    properties: { date: { type: "string", format: "date" } },
  };
  const series = {
    type: "array",
    description: "One item for each day of the range, also for days with no clicks.",
    items: day,
  };
  const breakdown = {
    type: "array",
    description: "Most clicks first. Bot clicks are never counted here.",
    items: {
      type: "object",
      properties: {
        value: {
          type: "string",
          description:
            "An empty string when the click had no value (for example no referrer). For referrer hosts, (other) holds the hosts after the 20 with the most clicks of each day.",
        },
        clicks: count,
        imported: count,
      },
    },
  };
  const report = {
    type: "object",
    properties: {
      from: { type: "string", format: "date" },
      to: { type: "string", format: "date" },
      days: { type: "integer" },
      bots_included: { type: "boolean" },
      totals: { $ref: "#/components/schemas/Totals" },
      series,
      previous: {
        type: "object",
        description: "The period of the same length before the range.",
        properties: {
          from: { type: "string", format: "date" },
          to: { type: "string", format: "date" },
          days: { type: "integer" },
          totals: { $ref: "#/components/schemas/Totals" },
          series,
        },
      },
    },
  };
  const group = {
    type: ["object", "null"],
    description:
      "For a link in a group: every link of the group that is not deleted, the main link first, each with its own clicks in the range, and the total of the group. The report of a main link does not add the clicks of its channel links. Null for a link without a group.",
    properties: {
      id: { type: "integer", description: "The group ID" },
      links: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "integer" },
            slug: { type: "string" },
            short_url: { type: "string", format: "uri" },
            channel: { type: ["string", "null"], description: "Null for the main link" },
            channel_name: {
              type: ["string", "null"],
              description: "Null for the main link and for a channel that was deleted",
            },
            utm_source: { type: ["string", "null"] },
            utm_medium: { type: ["string", "null"] },
            clicks: {
              ...count,
              description:
                "The clicks of this link in the range, as totals.clicks of its own report: without bot clicks (with them for bots=1), and without imported clicks.",
            },
          },
        },
      },
      total_clicks: { ...count, description: "The sum of clicks of the links" },
      deleted_channels: {
        type: "array",
        items: { type: "string" },
        description:
          "The keys of the channels whose link in this group is deleted. A deleted channel link is not made again.",
      },
    },
  };
  const variants = {
    type: "array",
    description:
      "The clicks of each targeting rule and A/B variant of the link in the range, without bot clicks: every rule and variant that the link has now, in order (also with 0 clicks), then each one that clicks name and the link no longer has, most clicks first. Empty for a link that never had targeting.",
    items: {
      type: "object",
      properties: {
        variant: {
          type: "string",
          description: "As the clicks store it: r:<id> for a rule, s:<id> for a variant",
        },
        kind: { enum: ["rule", "split"] },
        id: { type: "string" },
        name: {
          type: ["string", "null"],
          description:
            "For example 'Rule de: DE, AT; mobile' or 'Variant b: 50%' (its share of the weights). Null for a rule or variant that the link no longer has.",
        },
        destination: {
          type: ["string", "null"],
          description:
            "The destination now. Null for the link's own destination and for a removed rule or variant.",
        },
        removed: { type: "boolean" },
        clicks: count,
      },
    },
  };
  const fathomBase = {
    event: {
      type: ["string", "null"],
      description: "The Fathom event that counts as a conversion on this domain, or null.",
    },
    through: {
      type: ["string", "null"],
      format: "date",
      description: "The newest day that Fathom was read for (UTC), or null before the first read.",
    },
    code: {
      type: ["string", "null"],
      description:
        "The code of the last Fathom call for the domain: ok, capped, event_error, auth, site, rate, large, budget, or error.",
    },
    from: {
      type: ["string", "null"],
      format: "date",
      description:
        "The first day of the numbers: the days of the range that Fathom numbers are stored for. Null when none is.",
    },
    to: { type: ["string", "null"], format: "date" },
    days: { type: "integer" },
    clicks: {
      ...count,
      description:
        "Live clicks without bots on the same days (without imported clicks, also with bots=1).",
    },
    visits: { ...count, description: "Fathom visits on the same days" },
    conversions: { ...count, description: "Fathom conversions of the event on the same days" },
  };
  const fathomNote =
    "Fathom numbers, estimated, read from Fathom each day at 06:47 UTC. Null when the domain has no Fathom site. Only campaigns that links of the domain use are stored, and for each campaign only the sources that links use with it; every other source is (other).";
  const fathomDomain = {
    type: ["object", "null"],
    description: fathomNote,
    properties: fathomBase,
  };
  const fathomLink = {
    type: ["object", "null"],
    description: `${fathomNote} A link matches the rows of its utm_campaign, and of its utm_source when it has one. A link without utm_campaign has no numbers. The main link of a group uses the clicks of the whole group and every source of the campaign.`,
    properties: {
      ...fathomBase,
      campaign: { type: ["string", "null"], description: "The campaign that is matched" },
      source: {
        type: ["string", "null"],
        description: "The source that is matched, or null for every source",
      },
      group: { type: "boolean", description: "True for the main link of a group" },
      by_source: {
        type: "array",
        description:
          "For a link in a group: the visits and conversions of each source of the campaign on the same days. Empty otherwise.",
        items: {
          type: "object",
          properties: { source: { type: "string" }, visits: count, conversions: count },
        },
      },
    },
  };
  const linkReport = {
    allOf: [{ $ref: "#/components/schemas/Report" }],
    type: "object",
    properties: {
      link_id: { type: "integer" },
      group,
      variants,
      fathom: fathomLink,
      breakdowns: {
        type: "object",
        properties: {
          referrer_host: breakdown,
          country: breakdown,
          device: breakdown,
          browser: breakdown,
          os: breakdown,
        },
      },
    },
  };
  const rangeParams = [
    {
      name: "from",
      in: "query",
      schema: { type: "string", format: "date" },
      description: "First day, YYYY-MM-DD (UTC). Default: 29 days before to.",
    },
    {
      name: "to",
      in: "query",
      schema: { type: "string", format: "date" },
      description:
        "Last day, YYYY-MM-DD (UTC), included. Default: today. A range has at most 366 days.",
    },
    {
      name: "bots",
      in: "query",
      schema: { enum: ["0", "1"] },
      description: "1 adds bot clicks to clicks and imported.",
    },
  ];
  const statsNote =
    "Scope: stats:read. Days are UTC days. Totals of past days update each day at 06:17 UTC, when the daily job rolls them up. The numbers of a day are the same before and after that.";
  return {
    openapi: "3.1.0",
    info: {
      title: "CLCK API",
      version: "1",
      description: "Links of one domain. A token works on its own domain only.",
    },
    servers: [{ url: `${baseUrl}/api/v1` }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      schemas: {
        Link: link,
        LinkInput: linkInput,
        MadeLinks: made,
        BulkInput: bulkInput,
        BulkMade: bulkMade,
        ItemsError: itemsError,
        Error: error,
        Targeting: targeting,
        Totals: totals,
        Report: report,
        DomainReport: {
          allOf: [{ $ref: "#/components/schemas/Report" }],
          type: "object",
          properties: { fathom: fathomDomain },
        },
        LinkReport: linkReport,
        Channel: channel,
        Template: template,
      },
    },
    security: [{ bearer: [] }],
    paths: {
      "/links": {
        get: {
          summary: "List and search links",
          description: "Scope: links:read",
          parameters: ["q", "tag", "source", "campaign", "channel", "cursor"]
            .map((name) => ({ name, in: "query", schema: { type: "string" } }))
            .concat([
              {
                name: "state",
                in: "query",
                schema: { enum: ["active", "expired", "limit_reached"] },
                description:
                  "active: links that redirect. expired: links after their expiry. limit_reached: links that used their click limit.",
              } as never,
              {
                name: "health",
                in: "query",
                schema: { enum: ["ok", "failing", "broken", "unknown", "unchecked"] },
                description:
                  "Links by the last health check of their destination. broken: two failed checks in a row. unchecked: never checked.",
              } as never,
              {
                name: "safety",
                in: "query",
                schema: { enum: ["flagged", "pending"] },
                description:
                  "Links by their Safe Browsing result. flagged: Google Safe Browsing lists a destination. pending: not checked yet.",
              } as never,
              {
                name: "group",
                in: "query",
                schema: { type: "integer" },
                description: "The links of one group",
              } as never,
              { name: "limit", in: "query", schema: { type: "integer" } } as never,
            ]),
          responses: {
            "200": {
              description: "A page of links",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      links: { type: "array", items: { $ref: "#/components/schemas/Link" } },
                      next_cursor: { type: ["string", "null"] },
                    },
                  },
                },
              },
            },
            ...errors,
          },
        },
        post: {
          summary: "Make a link, and a channel link for each channel",
          description:
            "Scope: links:write. Get or create for each key: a link whose key exists is returned as it is, and only the missing links are made. A new channel link of a main link that exists joins its group and takes the group's destination. A request with channels counts its rows in the daily write budget of the install and gets 429 when they do not fit. A taken, reserved, or invalid slug of any link fails the whole request: nothing is made. With a Safe Browsing key, the destinations of a new link are checked first (only 4-byte hash prefixes are sent to Google): a match is 422, and a check that fails makes the link pending.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/LinkInput" } } },
          },
          responses: {
            "201": {
              description: "At least one link was made",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/MadeLinks" } },
              },
            },
            "200": {
              description: "Every link exists. Nothing was written.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/MadeLinks" } },
              },
            },
            "400": {
              description:
                "Not valid: invalid_request, invalid_destination, invalid_utm, invalid_tag, slug_invalid, slug_reserved, unknown_template, unknown_channel, external_key_too_long, external_key_reserved (an app with OAuth sent a key that starts with emdash:), invalid_expiry, invalid_max_clicks, invalid_password, invalid_targeting (field names the place of the problem), final_url_too_long (the address that the link sends, with its UTM values, would have more than 8,192 characters)",
              content: { "application/json": { schema: error } },
            },
            "409": {
              description:
                "slug_taken, slug_taken_deleted, slug_taken_yourls (a slug of the request, or the slug of a channel link made from it), external_key_deleted (the main key belongs to a deleted link), external_key_is_channel_link (the main key belongs to a channel link), external_key_taken (another link holds the key of a channel link)",
              content: { "application/json": { schema: error } },
            },
            "422": unsafe,
            "429": {
              description:
                "budget_reached: today's write budget has no room for the write. Every write keeps room for the largest write of one request before it writes, and a request with channels counts its own rows, which must fit too. Nothing was written. Retry-After gives the seconds to 00:00 UTC. With an OAuth access token also call_limit or install_limit (Retry-After gives the seconds to wait).",
              content: { "application/json": { schema: error } },
            },
            "503": {
              description: "try_again or no_free_slug: send the same request again",
              content: { "application/json": { schema: error } },
            },
            "401": errors["401"],
            "403": errors["403"],
          },
        },
      },
      "/links/bulk": {
        post: {
          summary: "Make up to 100 links in one request",
          description:
            "Scope: links:write. All or nothing: when an item cannot be made, nothing is made, and the error lists each failed item. An item whose external key exists returns its links, as POST /links does, so a request can be sent again after a failure. The body can have at most 512 KB. The rows count in the daily write budget of the install, with the budget of an import: they must leave room for the clicks that can still come today and for the daily job.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/BulkInput" } } },
          },
          responses: {
            "201": {
              description: "At least one link was made",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/BulkMade" } },
              },
            },
            "200": {
              description: "Every link exists. Nothing was written.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/BulkMade" } },
              },
            },
            "400": {
              description:
                "too_many_links (more than 100 links, channel links counted), invalid_request, or failed items (the codes of POST /links, duplicate_in_request for a slug or a key that is two times in the request, and password_in_bulk for an item with a password). At least one failed item is a 400.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/ItemsError" } },
              },
            },
            "409": {
              description: "Every failed item is a 409 of POST /links, for example slug_taken.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/ItemsError" } },
              },
            },
            "413": {
              description: "too_large: the body has more than 512 KB",
              content: { "application/json": { schema: error } },
            },
            "422": {
              description:
                "unsafe_destination: with a Safe Browsing key and D1_WRITE_BUDGET=0 (the Workers Paid plan values), the destinations are checked in the request, and an item whose destination Google Safe Browsing lists fails the whole request (each such item is listed, with its threat). With a write budget (the Free plan values), the links are made as pending and the daily checks run checks them.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/ItemsError" } },
              },
            },
            "429": {
              description:
                "budget_reached: the rows do not fit in today's write budget. Retry-After gives the seconds to 00:00 UTC.",
              content: { "application/json": { schema: error } },
            },
            "503": {
              description: "try_again or no_free_slug: send the same request again",
              content: { "application/json": { schema: error } },
            },
            "401": errors["401"],
            "403": errors["403"],
          },
        },
      },
      "/links/{id}": {
        get: {
          summary: "One link",
          description: "Scope: links:read",
          parameters: [id],
          responses: {
            "200": { description: "The link" },
            "404": { description: "Not found" },
            ...errors,
          },
        },
        patch: {
          summary: "Change a link",
          description:
            'Scope: links:write. Only the fields in the request change. A destination change is kept in the history. A destination change of a link in a group changes every link of the group and the group, with one history row for each link: the links of a group always have one destination. In `utm`, only the fields that you send change: a field set to null or "" is removed, the other fields keep their values, and `extra`, when you send it, replaces all custom parameters. `utm: null` removes all UTM values. `null` removes an expiry, a click limit, a password, or the targeting. A click limit on a link that had none counts from 0; a new limit on a link with a limit keeps the count. A new password also ends the lock of the password form. The slug and the external key cannot change, and a template, channels, and `hold` are used only when a link is made: a request with `slug`, `external_key`, `template`, `channels`, or `hold` gets 400.',
          parameters: [id],
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/LinkInput" } } },
          },
          responses: {
            "200": { description: "The changed link" },
            "404": { description: "Not found" },
            "422": unsafe,
            "429": noRoom,
            ...errors,
            "503": {
              description:
                "safety_unavailable: the Safe Browsing check of a new destination or targeting failed, and the link (or a link of its group) is flagged, so nothing was changed. Retry-After gives the seconds to wait.",
              content: { "application/json": { schema: error } },
            },
          },
        },
        delete: {
          summary: "Delete a link (soft delete). Its slug stays taken.",
          description:
            "Scope: links:write. Deleting a main link also deletes its channel links. Deleting a channel link deletes only that link. The slugs and the external keys of deleted links cannot be used again.",
          parameters: [id],
          responses: {
            "204": { description: "Deleted" },
            "404": { description: "Not found" },
            "429": noRoom,
            ...errors,
          },
        },
      },
      "/links/{id}/stats": {
        get: {
          summary:
            "Clicks of one link: totals, daily series, previous period, breakdowns, variants, Fathom numbers",
          description: statsNote,
          parameters: [id, ...rangeParams],
          responses: {
            "200": {
              description: "The report",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/LinkReport" } },
              },
            },
            "404": { description: "Not found" },
            ...errors,
          },
        },
      },
      "/stats": {
        get: {
          summary: "Clicks of the domain: totals, daily series, previous period, Fathom numbers",
          description: statsNote,
          parameters: rangeParams,
          responses: {
            "200": {
              description: "The report",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/DomainReport" } },
              },
            },
            ...errors,
          },
        },
      },
      "/utm-templates": {
        get: {
          summary: "The UTM templates and the channels of the domain",
          description: "Scope: links:read",
          responses: {
            "200": {
              description: "Every template and every channel",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      templates: {
                        type: "array",
                        items: { $ref: "#/components/schemas/Template" },
                      },
                      channels: { type: "array", items: { $ref: "#/components/schemas/Channel" } },
                    },
                  },
                },
              },
            },
            ...errors,
          },
        },
      },
      "/openapi.json": {
        get: {
          summary: "This document",
          security: [],
          responses: { "200": { description: "OpenAPI 3.1" } },
        },
      },
    },
  };
}
