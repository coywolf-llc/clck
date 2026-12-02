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
      source: { enum: ["admin", "api", "emdash", "yourls-import", "csv-import"] },
      external_key: { type: ["string", "null"] },
      created_at: { type: "string", format: "date-time" },
      updated_at: { type: "string", format: "date-time" },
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
          "Makes the call idempotent. The same key returns the existing link with 200. The key of a deleted link returns 409.",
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
        properties: { code: { type: "string" }, message: { type: "string" } },
      },
    },
  };
  const errors = {
    "400": { description: "Not valid", content: { "application/json": { schema: error } } },
    "401": { description: "No valid token", content: { "application/json": { schema: error } } },
    "403": {
      description: "The token belongs to another domain, or has no such scope",
      content: { "application/json": { schema: error } },
    },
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
  const linkReport = {
    allOf: [{ $ref: "#/components/schemas/Report" }],
    type: "object",
    properties: {
      link_id: { type: "integer" },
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
        Error: error,
        Totals: totals,
        Report: report,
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
          parameters: ["q", "tag", "source", "campaign", "cursor"]
            .map((name) => ({ name, in: "query", schema: { type: "string" } }))
            .concat([{ name: "limit", in: "query", schema: { type: "integer" } } as never]),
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
          summary: "Make a link",
          description: "Scope: links:write",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/LinkInput" } } },
          },
          responses: {
            "201": { description: "Made" },
            "200": { description: "The link with this external_key exists" },
            "409": {
              description: "The slug is taken, or the external_key belongs to a deleted link",
            },
            ...errors,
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
            'Scope: links:write. Only the fields in the request change. A destination change is kept in the history. In `utm`, only the fields that you send change: a field set to null or "" is removed, the other fields keep their values, and `extra`, when you send it, replaces all custom parameters. `utm: null` removes all UTM values. The slug and the external key cannot change: a request with `slug` or `external_key` gets 400.',
          parameters: [id],
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/LinkInput" } } },
          },
          responses: {
            "200": { description: "The changed link" },
            "404": { description: "Not found" },
            ...errors,
          },
        },
        delete: {
          summary: "Delete a link (soft delete). Its slug stays taken.",
          description: "Scope: links:write",
          parameters: [id],
          responses: {
            "204": { description: "Deleted" },
            "404": { description: "Not found" },
            ...errors,
          },
        },
      },
      "/links/{id}/stats": {
        get: {
          summary: "Clicks of one link: totals, daily series, previous period, breakdowns",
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
          summary: "Clicks of the domain: totals, daily series, previous period",
          description: statsNote,
          parameters: rangeParams,
          responses: {
            "200": {
              description: "The report",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Report" } },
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
