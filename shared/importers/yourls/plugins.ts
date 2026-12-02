import { unserializeStrings } from "../php-serialize.ts";

/**
 * The active YOURLS plugins (`active_plugins` in `yourls_options`, PHP serialized), and
 * what CLCK does instead. CLCK has no plugin system: features are built in. A plugin that
 * is not in the list below is "not mapped", and the dry run lists it, so the owner can
 * check what it did.
 *
 * Plugins are matched on their folder name, without case, without a `yourls-` prefix, and
 * without characters other than letters and digits.
 */

export type PluginStatus = "built_in" | "later" | "setting" | "not_needed" | "not_mapped";

export interface PluginMapping {
  /** The plugin as YOURLS stores it, for example `random-shorturls/plugin.php`. */
  plugin: string;
  status: PluginStatus;
  /** What CLCK does instead. Empty when the plugin is not mapped. */
  feature: string;
}

const KNOWN: { names: string[]; status: PluginStatus; feature: string }[] = [
  {
    names: ["randomshorturls", "randomkeywords"],
    status: "built_in",
    feature: "Random slugs: a new link without a slug gets a random one.",
  },
  {
    names: ["hyphensinurls", "allowhyphens", "allowhyphensinshorturls", "hyphens"],
    status: "built_in",
    feature: "Slugs can have hyphens, underscores, and dots.",
  },
  {
    names: ["302instead", "redirect302"],
    status: "built_in",
    feature: "Each link has its own status code (301 or 302), and each domain a default.",
  },
  {
    names: ["dontlogbots", "dontlogcrawlers", "botfilter"],
    status: "built_in",
    feature: "Bot clicks are stored and left out of the reports by default.",
  },
  {
    names: ["forwardquerystring", "forwardquerystrings", "passquerystring", "querystring"],
    status: "built_in",
    feature: "Query mode: a link passes the query string of the visitor on.",
  },
  {
    names: ["caseinsensitive", "caseinsensitiveurls", "forcelowercase"],
    status: "built_in",
    feature: "Each domain is case-sensitive or not.",
  },
  {
    names: ["timezones", "timezone", "yourlstimezone"],
    status: "setting",
    feature:
      "This plugin changes the PHP time zone of YOURLS. Set the PHP time zone of the import to the zone of the plugin.",
  },
  {
    names: ["qrcode", "qrcodes", "qrcodeshorturls", "qrcodeplugin", "qr"],
    status: "later",
    feature: "QR codes are part of a later phase.",
  },
  {
    names: ["googlesafebrowsing", "safebrowsing"],
    status: "built_in",
    feature:
      "Set SAFE_BROWSING_API_KEY: new links are checked before they are saved, and imported links are checked by the daily checks run. For non-commercial installs only (docs/setup.md).",
  },
  {
    names: ["expiry", "expirylinks", "linkexpiry"],
    status: "later",
    feature: "Expiry dates and click limits are part of a later phase. They are not imported.",
  },
  {
    names: ["passwordprotection", "linkpassword", "passwordprotect"],
    status: "later",
    feature: "Passwords for links are part of a later phase. They are not imported.",
  },
  {
    names: ["previewurl", "preview", "previewurlwithqrcode"],
    status: "later",
    feature: "The preview page is part of a later phase.",
  },
  {
    names: ["sleeky", "sleekybackend", "sleekyfrontend", "theme"],
    status: "not_needed",
    feature: "A theme. CLCK has its own admin.",
  },
  {
    names: ["sampleplugin", "samplepage", "sampletoolbar"],
    status: "not_needed",
    feature: "A sample plugin of YOURLS. It does nothing.",
  },
];

/** The folder of a plugin, as a key: lowercase letters and digits only. */
function pluginKey(plugin: string): string {
  const folder = plugin.split("/")[0] ?? plugin;
  return folder
    .toLowerCase()
    .replace(/^yourls[-_]?/, "")
    .replace(/[^a-z0-9]/g, "");
}

export function mapPlugin(plugin: string): PluginMapping {
  const key = pluginKey(plugin);
  const known = KNOWN.find((k) => k.names.includes(key));
  return known
    ? { plugin, status: known.status, feature: known.feature }
    : { plugin, status: "not_mapped", feature: "" };
}

/** The plugins of an `active_plugins` value, mapped. Null when the value cannot be read. */
export function mapActivePlugins(value: string | null): PluginMapping[] | null {
  if (value === null || value.trim() === "") return [];
  const plugins = unserializeStrings(value);
  if (!plugins) return null;
  // At most 200 plugins, each name at most 200 characters.
  return plugins.slice(0, 200).map((p) => mapPlugin(p.slice(0, 200)));
}
