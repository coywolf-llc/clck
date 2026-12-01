import { CopyButton, downloadText } from "./copy";

/** New recovery codes, shown one time, with copy and download. */
export function RecoveryCodesView(props: { codes: string[]; host: string }) {
  const text = `CLCK recovery codes for ${props.host}\nEach code works one time.\n\n${props.codes.join("\n")}\n`;
  return (
    <div class="stack">
      <p class="note warn">
        Save these codes in a safe place, for example a password manager. Each code works one time.
        You cannot see them again.
      </p>
      <ul class="code-list" aria-label="Recovery codes">
        {props.codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div class="cluster">
        <CopyButton text={props.codes.join("\n")} label="Copy codes" />
        <button
          type="button"
          class="button"
          onClick={() => downloadText(`clck-recovery-codes-${props.host}.txt`, text)}
        >
          Download codes
        </button>
      </div>
    </div>
  );
}
