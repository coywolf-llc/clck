/** OpenAPI 3.1 description of the Phase 1 REST API (spec section 11). */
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
      schemas: { Link: link, LinkInput: linkInput, Error: error },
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
