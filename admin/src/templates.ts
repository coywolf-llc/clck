import { UTM_FIELDS, type Utm } from "../../shared/utm";
import { apiFetch } from "./api/client";

/**
 * UTM templates and channels of a domain as the admin API returns them
 * (src/links/templates.ts). Every member of a domain reads them. Editors and the owner
 * change them (Q88).
 */

export interface ChannelItem {
  key: string;
  name: string;
  source: string;
  medium: string | null;
  suffix: string;
  position: number;
  created_at: string;
}

export interface TemplateItem {
  id: number;
  name: string;
  /** Lowercase. A value can hold `{slug}`, the slug of the main link. */
  utm: Utm;
  /** Keys of channels that exist, in the stored order. */
  channels: string[];
  created_at: string;
  updated_at: string;
}

export interface TemplatesAndChannels {
  templates: TemplateItem[];
  channels: ChannelItem[];
}

export function loadTemplates(domainId: number): Promise<TemplatesAndChannels> {
  return apiFetch<TemplatesAndChannels>(`/domains/${domainId}/utm-templates`);
}

/** "bluesky / social", or "print" for a channel without a medium. */
export function channelUtmText(c: Pick<ChannelItem, "source" | "medium">): string {
  return c.medium ? `${c.source} / ${c.medium}` : c.source;
}

/** The values of a template or a link as `name=value` lines, in the order of the URL. */
export function utmLines(utm: Utm): string[] {
  const lines: string[] = [];
  for (const f of UTM_FIELDS) {
    const v = utm[f];
    if (v) lines.push(`utm_${f}=${v}`);
  }
  for (const [k, v] of Object.entries(utm.extra)) lines.push(`${k}=${v}`);
  return lines;
}
