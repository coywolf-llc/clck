import {
  CHANNELS_MAX,
  type ChannelFields,
  checkChannel,
  SUGGESTED_CHANNELS,
} from "../../shared/channels";
import {
  ChannelCreateSchema,
  ChannelPatchSchema,
  TemplateCreateSchema,
  TemplatePatchSchema,
} from "../../shared/schemas";
import { checkTemplate, TEMPLATES_MAX } from "../../shared/templates";
import { UTM_FIELDS, type Utm, type UtmInput } from "../../shared/utm";
import {
  type ChannelChanges,
  channelsWithKeyOrSuffix,
  deleteChannel,
  findChannel,
  insertChannel,
  insertMissingChannelStatements,
  listChannels,
  updateChannel,
} from "../db/channels";
import { isUniqueViolation } from "../db/query";
import {
  deleteTemplate,
  findTemplate,
  insertTemplate,
  listTemplates,
  type TemplateChanges,
  templateUtmColumns,
  updateTemplate,
} from "../db/templates";
import type { ChannelRow, UtmTemplateRow } from "../db/types";
import { parseInput, ServiceError } from "./service";

/**
 * UTM templates and channels of a domain (docs/plan-phase-3.md, Task 2). The admin API and
 * the REST API use this one service. Editors of a domain change them, and every member reads
 * them (Q88): the routes check the role. A change never changes a link that exists (Q75).
 */

export interface ChannelView {
  key: string;
  name: string;
  source: string;
  medium: string | null;
  suffix: string;
  position: number;
  created_at: string;
}

export interface TemplateView {
  id: number;
  name: string;
  /** Lowercase. A value can hold `{slug}`, the slug of the main link. */
  utm: Utm;
  /** Keys of channels that exist, in the stored order. */
  channels: string[];
  created_at: string;
  updated_at: string;
}

export function channelView(row: ChannelRow): ChannelView {
  return {
    key: row.key,
    name: row.name,
    source: row.source,
    medium: row.medium,
    suffix: row.suffix,
    position: row.position,
    created_at: new Date(row.created_at).toISOString(),
  };
}

/** The UTM values of a template row. */
export function templateUtm(row: UtmTemplateRow): Utm {
  let extra: Record<string, string> = {};
  if (row.extra) {
    try {
      extra = JSON.parse(row.extra) as Record<string, string>;
    } catch {
      extra = {};
    }
  }
  return {
    source: row.source,
    medium: row.medium,
    campaign: row.campaign,
    term: row.term,
    content: row.content,
    extra,
  };
}

/** The channel keys of a template row as they are stored. */
function storedChannels(row: UtmTemplateRow): string[] {
  try {
    const list = JSON.parse(row.channels) as unknown;
    return Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

/** A template as the APIs show it. A key whose channel is gone is dropped. */
export function templateView(row: UtmTemplateRow, channelKeys: ReadonlySet<string>): TemplateView {
  return {
    id: row.id,
    name: row.name,
    utm: templateUtm(row),
    channels: storedChannels(row).filter((k) => channelKeys.has(k)),
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/** The templates and the channels of a domain. */
export async function templatesAndChannels(
  db: D1Database,
  domainId: number,
): Promise<{ templates: TemplateView[]; channels: ChannelView[] }> {
  const [channels, templates] = await Promise.all([
    listChannels(db, domainId),
    listTemplates(db, domainId),
  ]);
  const keys = new Set(channels.map((c) => c.key));
  return {
    templates: templates.map((t) => templateView(t, keys)),
    channels: channels.map(channelView),
  };
}

export async function channelViews(db: D1Database, domainId: number): Promise<ChannelView[]> {
  return (await listChannels(db, domainId)).map(channelView);
}

function ruleError(result: { code: string; field: string; message: string }): ServiceError {
  return new ServiceError(400, result.code, result.message, result.field);
}

/**
 * The 409 answer for a key or a slug ending that the domain has. The rows are read again
 * after the UNIQUE error, so the answer is never guessed from the error text. `self` is
 * the channel that a change is for.
 */
async function takenChannel(
  db: D1Database,
  domainId: number,
  key: string | null,
  suffix: string,
  self: string | null,
): Promise<ServiceError> {
  const rows = await channelsWithKeyOrSuffix(db, domainId, key ?? "", suffix);
  if (key !== null && rows.some((r) => r.key === key)) {
    return new ServiceError(
      409,
      "channel_key_taken",
      "This domain has a channel with this key.",
      "key",
    );
  }
  if (rows.some((r) => r.suffix === suffix && r.key !== self)) {
    return new ServiceError(
      409,
      "channel_suffix_taken",
      "Another channel of this domain has this slug ending.",
      "suffix",
    );
  }
  return new ServiceError(409, "conflict", "The channel changed at the same time. Try again.");
}

function tooManyChannels(): ServiceError {
  return new ServiceError(
    409,
    "too_many_channels",
    `A domain can have at most ${CHANNELS_MAX} channels. Delete a channel first.`,
  );
}

/** Makes a channel. 409 when the key or the slug ending is taken, or at the limit. */
export async function createChannel(
  db: D1Database,
  domainId: number,
  rawInput: unknown,
): Promise<ChannelView> {
  const input = parseInput(ChannelCreateSchema, rawInput);
  const check = checkChannel(input);
  if (!check.ok) throw ruleError(check);
  const c = check.channel;
  let row: ChannelRow | null;
  try {
    row = await insertChannel(db, domainId, c, input.position ?? null, CHANNELS_MAX, Date.now());
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    throw await takenChannel(db, domainId, c.key, c.suffix, null);
  }
  if (!row) throw tooManyChannels();
  return channelView(row);
}

/**
 * Changes the name, the source, the medium, the slug ending, or the position of a channel.
 * The key never changes. Links that exist do not change.
 */
export async function changeChannel(
  db: D1Database,
  domainId: number,
  key: string,
  rawPatch: unknown,
): Promise<ChannelView> {
  if (
    typeof rawPatch === "object" &&
    rawPatch !== null &&
    "key" in rawPatch &&
    (rawPatch as { key: unknown }).key !== key
  ) {
    throw new ServiceError(
      400,
      "field_not_changeable",
      "The key of a channel cannot change. It is part of the external keys of channel links.",
      "key",
    );
  }
  const patch = parseInput(ChannelPatchSchema, rawPatch);
  const before = await findChannel(db, domainId, key);
  if (!before) throw new ServiceError(404, "not_found", "There is no such channel on this domain.");
  const merged: ChannelFields = {
    key: before.key,
    name: patch.name ?? before.name,
    source: patch.source ?? before.source,
    medium: patch.medium !== undefined ? patch.medium : before.medium,
    suffix: patch.suffix ?? before.suffix,
    position: patch.position ?? before.position,
  };
  const check = checkChannel(merged);
  if (!check.ok) throw ruleError(check);
  const c = check.channel;
  const changes: ChannelChanges = {};
  if (patch.name !== undefined) changes.name = c.name;
  if (patch.source !== undefined) changes.source = c.source;
  if (patch.medium !== undefined) changes.medium = c.medium;
  if (patch.suffix !== undefined) changes.suffix = c.suffix;
  if (patch.position !== undefined && patch.position !== null) changes.position = c.position;
  let row: ChannelRow | null;
  try {
    row = await updateChannel(db, domainId, key, changes);
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    throw await takenChannel(db, domainId, null, c.suffix, key);
  }
  if (!row) throw new ServiceError(404, "not_found", "There is no such channel on this domain.");
  return channelView(row);
}

export async function removeChannel(db: D1Database, domainId: number, key: string): Promise<void> {
  if (!(await deleteChannel(db, domainId, key))) {
    throw new ServiceError(404, "not_found", "There is no such channel on this domain.");
  }
}

/**
 * Adds the suggested channels (Q71) whose key and slug ending the domain does not have,
 * until the domain has 20 channels. Returns the keys that were added and every channel.
 * 409 when channels are missing and none fits.
 */
export async function addSuggestedChannels(
  db: D1Database,
  domainId: number,
): Promise<{ added: string[]; channels: ChannelView[] }> {
  const results = await db.batch<{ key: string }>(
    insertMissingChannelStatements(db, domainId, SUGGESTED_CHANNELS, CHANNELS_MAX, Date.now()),
  );
  const added = results.flatMap((r) => r.results.map((row) => row.key));
  const channels = await listChannels(db, domainId);
  if (added.length === 0) {
    const missing = SUGGESTED_CHANNELS.some(
      (s) => !channels.some((c) => c.key === s.key || c.suffix === s.suffix),
    );
    if (missing) throw tooManyChannels();
  }
  return { added, channels: channels.map(channelView) };
}

/** The UTM values after a change: only the fields in `patch` change (as for a link). */
function mergeUtm(before: Utm, patch: UtmInput | null): UtmInput {
  if (patch === null) return {};
  const merged: UtmInput = { ...before };
  for (const f of UTM_FIELDS) {
    if (patch[f] !== undefined) merged[f] = patch[f];
  }
  if (patch.extra !== undefined) merged.extra = patch.extra;
  return merged;
}

function templateNameTaken(): ServiceError {
  return new ServiceError(
    409,
    "template_name_taken",
    "This domain has a template with this name.",
    "name",
  );
}

/** Keeps only the keys of channels that exist on the domain, in the given order. */
async function existingKeys(db: D1Database, domainId: number, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const have = new Set((await listChannels(db, domainId)).map((c) => c.key));
  return keys.filter((k) => have.has(k));
}

async function viewOf(db: D1Database, domainId: number, row: UtmTemplateRow) {
  const keys = new Set((await listChannels(db, domainId)).map((c) => c.key));
  return templateView(row, keys);
}

/**
 * Makes a template. The channel list keeps only keys of channels that exist. 409 when the
 * name is taken (without case) or at the limit of 50.
 */
export async function createTemplate(
  db: D1Database,
  domainId: number,
  rawInput: unknown,
  userId: number | null,
): Promise<TemplateView> {
  const input = parseInput(TemplateCreateSchema, rawInput);
  const check = checkTemplate({ name: input.name, utm: input.utm, channels: input.channels });
  if (!check.ok) throw ruleError(check);
  const t = check.template;
  let row: UtmTemplateRow | null;
  try {
    row = await insertTemplate(
      db,
      domainId,
      {
        name: t.name,
        utm: t.utm,
        channels: await existingKeys(db, domainId, t.channels),
        createdBy: userId,
      },
      TEMPLATES_MAX,
      Date.now(),
    );
  } catch (e) {
    if (isUniqueViolation(e)) throw templateNameTaken();
    throw e;
  }
  if (!row) {
    throw new ServiceError(
      409,
      "too_many_templates",
      `A domain can have at most ${TEMPLATES_MAX} templates. Delete a template first.`,
    );
  }
  return viewOf(db, domainId, row);
}

/**
 * Changes a template. Only the fields in the request change. In `utm`, only the fields that
 * are sent change, `extra` replaces all custom parameters, and `utm: null` removes every
 * value. `channels` replaces the list. Links that exist do not change.
 */
export async function changeTemplate(
  db: D1Database,
  domainId: number,
  id: number,
  rawPatch: unknown,
): Promise<TemplateView> {
  const patch = parseInput(TemplatePatchSchema, rawPatch);
  const before = Number.isSafeInteger(id) && id > 0 ? await findTemplate(db, domainId, id) : null;
  if (!before)
    throw new ServiceError(404, "not_found", "There is no such template on this domain.");
  const check = checkTemplate({
    name: patch.name ?? before.name,
    utm: patch.utm === undefined ? templateUtm(before) : mergeUtm(templateUtm(before), patch.utm),
    channels: patch.channels === undefined ? storedChannels(before) : (patch.channels ?? []),
  });
  if (!check.ok) throw ruleError(check);
  const t = check.template;
  const changes: TemplateChanges = {};
  if (patch.name !== undefined) changes.name = t.name;
  if (patch.utm !== undefined) {
    const columns = templateUtmColumns(t.utm);
    for (const f of UTM_FIELDS) {
      if (patch.utm === null || patch.utm[f] !== undefined) changes[f] = columns[f];
    }
    if (patch.utm === null || patch.utm.extra !== undefined) changes.extra = columns.extra;
  }
  if (patch.channels !== undefined) {
    changes.channels = JSON.stringify(await existingKeys(db, domainId, t.channels));
  }
  let row: UtmTemplateRow | null;
  try {
    row = await updateTemplate(db, domainId, before.id, changes, Date.now());
  } catch (e) {
    if (isUniqueViolation(e)) throw templateNameTaken();
    throw e;
  }
  if (!row) throw new ServiceError(404, "not_found", "There is no such template on this domain.");
  return viewOf(db, domainId, row);
}

export async function removeTemplate(db: D1Database, domainId: number, id: number): Promise<void> {
  const done = Number.isSafeInteger(id) && id > 0 && (await deleteTemplate(db, domainId, id));
  if (!done) throw new ServiceError(404, "not_found", "There is no such template on this domain.");
}
