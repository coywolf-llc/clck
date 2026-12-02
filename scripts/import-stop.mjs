// `npm run import:stop -- --domain <host> [--local]`: stops the open import of a domain, of any
// kind (docs/plan-phase-5.md, section 3, "The CLI", Task 7, Q131). It is the "Stop this import"
// of the admin for the command line.
//
// - It shows the open run, and you type the domain name. There is no --yes.
// - The `import_stopped` audit row is written first, then the status (stopRun() of
//   src/importers/write.ts, the same function as the admin route). A stopped run takes no
//   batch. Its links stay: the same file and settings again start a new run that matches them.
// - It refuses when no run of the domain is open, and writes nothing.
// - It writes with the D1 `query` API and the setup token in CLOUDFLARE_API_TOKEN (never stored,
//   printed, or put in an error), or with --local to the local database of `wrangler dev`.
//
// Node.js loads the TypeScript files of shared/ and src/ with type stripping (Q57):
// `npm run import:stop` runs `node --experimental-strip-types scripts/import-stop.mjs`.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openRunsStatement } from "../shared/importers/sql.ts";
import { stopRun } from "../src/importers/write.ts";
import { parseJsonc } from "./jsonc.mjs";
import {
  askDomainName,
  CLI_UA,
  checkDomain,
  errorExit,
  guardIo,
  isMain,
  n,
  openDatabase,
  parseFlags,
  prep,
  readDomain,
  runLine,
  Stop,
  UsageError,
} from "./lib/import-run.mjs";
import { createIo } from "./lib/io.mjs";

export const USAGE = `Usage: npm run import:stop -- --domain <host> [--run <id>] [--local]

Stops the open import of a domain (YOURLS, Bitly, or CSV), as "Stop this import" does in the
admin. Its links stay. To import the rest later, run the import again with the same file and
settings.

  --domain <host>           The CLCK domain of the import.
  --run <id>                The run to stop, when the domain has more than one open run.
  --local                   The local database of wrangler dev, for a test.

Set CLOUDFLARE_API_TOKEN to your setup token. The command asks you to type the domain name
before it changes anything. There is no --yes. See docs/setup.md, "Stop an import".`;

const NOTHING = "Nothing changed.";

/** The checked options. Throws UsageError. */
export function checkOptions(flags) {
  const host = checkDomain(flags.domain, flags.local, "the CLCK domain of the import");
  let run = null;
  if (flags.run !== undefined) {
    if (!/^\d{1,15}$/.test(flags.run) || Number(flags.run) < 1) {
      throw new UsageError("--run is the number of a run, as this command shows it.");
    }
    run = Number(flags.run);
  }
  return { host, run, local: Boolean(flags.local) };
}

/**
 * Stops the open run of a domain. Returns the exit code: 0 when it is stopped, 1 when nothing
 * changed.
 *
 * deps: { env, io, configPath, fetch?, now?, openLocal?, localPersistPath?, d1? }
 */
export async function runStop(argv, deps) {
  const token = (deps.env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const io = guardIo(deps.io, token);
  const now = deps.now ?? (() => Date.now());
  let session = null;
  try {
    const flags = parseFlags(argv, {
      values: new Set(["domain", "run"]),
      booleans: new Set(["local", "help"]),
    });
    if (flags.help) {
      io.print(USAGE);
      return 0;
    }
    const o = checkOptions(flags);
    if (!o.local && !token) {
      throw new Stop(
        "Set CLOUDFLARE_API_TOKEN to your setup token first. It stays in your shell; this command never stores it. See docs/setup.md.",
      );
    }
    const config = parseJsonc(readFileSync(deps.configPath, "utf8"));
    session = await openDatabase(o, { deps, config, token });
    const domain = await readDomain(session.db, o.host);

    // The open runs of the domain. A domain has one open run that writes (Q131); an older
    // install can have more.
    const runs = (await prep(session.db, openRunsStatement(domain.id)).all()).results;
    if (runs.length === 0) {
      throw new Stop(`No import of ${domain.hostname} is open. ${NOTHING}`);
    }
    let run;
    if (o.run !== null) {
      run = runs.find((r) => Number(r.id) === o.run);
      if (!run) {
        throw new Stop(
          `Run ${n(o.run)} is not an open import of ${domain.hostname}. The open ones: ${runs.map((r) => n(r.id)).join(", ")}. ${NOTHING}`,
        );
      }
    } else if (runs.length > 1) {
      io.print(`${domain.hostname} has more than one open import:`);
      for (const r of runs) io.print(`  - ${runLine(r)}`);
      throw new Stop(`Pass --run with the number of the run to stop. ${NOTHING}`);
    } else {
      run = runs[0];
    }

    io.print(`The open import of ${domain.hostname}, in ${session.label}:`);
    io.print(`  ${runLine(run)}`);
    io.print(
      "Stop it? It takes no more batches. Its links stay. To import the rest later, run the import again with the same file and settings.",
    );
    io.print("");
    await askDomainName(
      io,
      domain.hostname,
      "Nothing changes until you type the domain name. Press Ctrl+C to stop.",
      NOTHING,
    );

    // The audit row first, then the status (stopRun). It writes nothing when the run is not
    // open any more.
    const stopped = await stopRun(
      session.db,
      { domainId: domain.id, runId: Number(run.id), now: now() },
      { userId: null, ua: CLI_UA },
    );
    if (!stopped) {
      throw new Stop(`The import is not open any more: it ended in the meantime. ${NOTHING}`);
    }
    io.print("");
    io.print(`Stopped run ${n(run.id)} of ${domain.hostname}. Its links stay.`);
    return 0;
  } catch (error) {
    return errorExit(io, error, {
      script: "import:stop",
      stopText: (stop) => `The import could not be stopped (${stop.problem}). ${NOTHING}`,
    });
  } finally {
    await session?.close();
  }
}

if (isMain(import.meta.url)) {
  const io = createIo();
  const code = await runStop(process.argv.slice(2), {
    env: process.env,
    io,
    configPath: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
  });
  io.close();
  process.exit(code);
}
