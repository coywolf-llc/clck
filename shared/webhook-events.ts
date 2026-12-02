/**
 * Webhook events and their limits (docs/plan-phase-3.md, section 3, "Webhooks", Q81). The
 * Worker and the admin form use this one file. No runtime APIs, so Node.js loads it too.
 */

/** The events that a webhook can subscribe to, in the order of the admin form. */
export const WEBHOOK_EVENTS = [
  "links.created",
  "links.updated",
  "links.deleted",
  "link.click_threshold",
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/**
 * Every event type of a delivery: the events above, and `webhook.test`, which only "Send
 * test event" makes, for one webhook. A webhook does not subscribe to it.
 */
export type DeliveryEvent = WebhookEvent | "webhook.test";

export const WEBHOOK_EVENT_TEXT: Record<WebhookEvent, string> = {
  "links.created": "Links made (admin, API, bulk, YOURLS API). Not an import.",
  "links.updated": "A link changed. A group's new destination is one event.",
  "links.deleted": "Links deleted. A main link and its channel links are one event.",
  "link.click_threshold":
    "A link passed 100, 1,000, 10,000, 100,000, or 1,000,000 clicks (daily job).",
};

/** All-time clicks at which `link.click_threshold` is sent (without bots). */
export const CLICK_THRESHOLDS = [100, 1_000, 10_000, 100_000, 1_000_000] as const;

/** The most webhooks of one domain. */
export const WEBHOOKS_MAX = 5;

/** The longest webhook name. */
export const WEBHOOK_NAME_MAX = 80;

/** The most links in one `links.created` event. A larger request makes more events. */
export const EVENT_LINKS_MAX = 25;

/**
 * The most link text in one `links.created` event, counted when the event is made. A larger
 * request makes more events. It keeps a normal body far under `WEBHOOK_BODY_MAX`.
 */
export const EVENT_TEXT_MAX = 64 * 1024;

/** The largest body that is sent. A larger one ends the delivery with `too_large`. */
export const WEBHOOK_BODY_MAX = 256 * 1024;

/**
 * The event names of a request: each one time, in the order of `WEBHOOK_EVENTS`. Null when
 * the list is empty, not a list, or names an unknown event.
 */
export function parseWebhookEvents(input: unknown): WebhookEvent[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const known = WEBHOOK_EVENTS as readonly string[];
  if (!input.every((e) => typeof e === "string" && known.includes(e))) return null;
  return WEBHOOK_EVENTS.filter((e) => input.includes(e));
}
