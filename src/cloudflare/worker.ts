import { REQUIRED_SECRETS } from "../../shared/cloudflare";
import { type CfClient, CfError } from "./client";

/**
 * Read-only facts about the CLCK Worker. The admin never writes the Worker's secrets,
 * variables, code, or versions. It shows the command that does it on the owner's computer.
 * Needs Account > Workers Scripts > Read.
 */

export interface WorkerVersion {
  id: string;
  number: number | null;
  createdOn: string | null;
  source: string | null;
  message: string | null;
}

export interface WorkerStatus {
  secrets: string[] | null;
  missingSecrets: string[];
  setupTokenPresent: boolean;
  vars: { name: string; value: string }[] | null;
  deployment: { createdOn: string | null; versions: { id: string; percentage: number }[] } | null;
  versions: WorkerVersion[] | null;
  errors: { part: string; message: string }[];
}

interface Binding {
  name: string;
  type: string;
  text?: string;
  json?: unknown;
}

interface Deployment {
  created_on?: string;
  versions?: { version_id: string; percentage: number }[];
}

interface VersionItem {
  id: string;
  number?: number;
  metadata?: { created_on?: string; source?: string };
  annotations?: { "workers/message"?: string };
}

async function part<T>(
  errors: WorkerStatus["errors"],
  name: string,
  run: () => Promise<T>,
): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof CfError)) throw error;
    errors.push({ part: name, message: error.message });
    return null;
  }
}

export async function workerStatus(
  client: CfClient,
  accountId: string,
  worker: string,
): Promise<WorkerStatus> {
  const base = `/accounts/${accountId}/workers/scripts/${encodeURIComponent(worker)}`;
  const errors: WorkerStatus["errors"] = [];
  const opts = { permission: "workers_read" as const };
  const [secrets, settings, deployments, versions] = await Promise.all([
    part(errors, "secrets", async () => {
      const { result } = await client.get<{ name: string; type: string }[]>(
        `${base}/secrets`,
        opts,
      );
      // Names only. The API never returns secret values, and the admin never asks.
      return (result ?? []).map((s) => s.name).sort();
    }),
    part(errors, "variables", async () => {
      const { result } = await client.get<{ bindings?: Binding[] }>(`${base}/settings`, opts);
      return (result?.bindings ?? [])
        .filter((b) => b.type === "plain_text" || b.type === "json")
        .map((b) => ({
          name: b.name,
          value: b.type === "plain_text" ? (b.text ?? "") : JSON.stringify(b.json ?? null),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }),
    part(errors, "deployment", async () => {
      const { result } = await client.get<{ deployments?: Deployment[] }>(
        `${base}/deployments`,
        opts,
      );
      const d = result?.deployments?.[0];
      if (!d) return null;
      return {
        createdOn: d.created_on ?? null,
        versions: (d.versions ?? []).map((v) => ({ id: v.version_id, percentage: v.percentage })),
      };
    }),
    part(errors, "versions", async () => {
      const { result } = await client.get<{ items?: VersionItem[] }>(`${base}/versions`, {
        ...opts,
        query: { per_page: 10 },
      });
      return (result?.items ?? []).slice(0, 10).map((v) => ({
        id: v.id,
        number: v.number ?? null,
        createdOn: v.metadata?.created_on ?? null,
        source: v.metadata?.source ?? null,
        message: v.annotations?.["workers/message"] ?? null,
      }));
    }),
  ]);
  return {
    secrets,
    missingSecrets: secrets ? REQUIRED_SECRETS.filter((s) => !secrets.includes(s)) : [],
    setupTokenPresent: secrets?.includes("SETUP_TOKEN") ?? false,
    vars: settings,
    deployment: deployments,
    versions,
    errors,
  };
}
