// A local backup of DNS records before the tools delete them, and the restore.
//
// A custom domain cannot be attached while a CNAME, A, or AAAA record is on the hostname.
// The tools delete such records only after a yes. Before the delete, the full records go
// to `.clck-dns-backup-<host>-<timestamp>.json` in the repository root (the file is in
// .gitignore). If the attach fails after the delete, the records are made again.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDnsRecord, deleteDnsRecord, dnsRecordForBackup } from "./cf-api.mjs";

/** Writes the backup file and returns its path. Only the owner can read the file. */
export function writeDnsBackup({ dir, hostname, zone, records, now = new Date() }) {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `.clck-dns-backup-${hostname}-${stamp}.json`);
  const backup = {
    hostname,
    zone: { id: zone.id, name: zone.name },
    saved_at: now.toISOString(),
    records: records.map(dnsRecordForBackup),
  };
  writeFileSync(path, `${JSON.stringify(backup, null, 2)}\n`, { mode: 0o600 });
  return path;
}

/**
 * Saves the records, then deletes them. If a delete fails, the records that are gone are
 * made again and the error is thrown. Returns the backup: the path and what was deleted.
 */
export async function backupAndDeleteRecords({ cf, zone, hostname, records, dir, io, now }) {
  const path = writeDnsBackup({ dir, hostname, zone, records, now });
  io.print(`Saved a backup of ${records.length} DNS record(s): ${path}`);
  const backup = { path, zoneId: zone.id, hostname, deleted: [] };
  try {
    for (const record of records) {
      await deleteDnsRecord(cf, zone.id, record.id);
      backup.deleted.push(dnsRecordForBackup(record));
    }
  } catch (error) {
    await restoreDnsRecords({ cf, backup, io });
    throw error;
  }
  io.print(`Deleted ${records.length} DNS record(s).`);
  return backup;
}

/**
 * Makes the deleted records again from the backup. It never throws: it says what it
 * restored, and what it could not restore, with the path of the backup file.
 */
export async function restoreDnsRecords({ cf, backup, io }) {
  if (!backup || backup.deleted.length === 0) return { restored: 0, failed: 0 };
  let restored = 0;
  let failed = 0;
  for (const record of backup.deleted) {
    try {
      await createDnsRecord(cf, backup.zoneId, record);
      restored++;
    } catch {
      failed++;
    }
  }
  backup.deleted = [];
  if (restored > 0) {
    io.print(
      `Restored ${restored} DNS record(s) on ${backup.hostname} from the backup, because the domain was not attached.`,
    );
  }
  if (failed > 0) {
    io.warn(
      `WARNING: ${failed} DNS record(s) on ${backup.hostname} could not be restored. Make them again in the Cloudflare dashboard from the backup file: ${backup.path}`,
    );
  }
  return { restored, failed };
}
