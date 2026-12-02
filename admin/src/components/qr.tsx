import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import {
  canMakePng,
  QR_LEVELS,
  QR_PNG_TARGETS,
  QR_QUIET_ZONE_MAX,
  QR_QUIET_ZONE_MIN,
  type QrLevel,
  type QrMatrix,
  type QrPngTarget,
  qrFileName,
  qrMatrix,
  qrPath,
  qrPng,
  qrPngSide,
  qrScale,
  qrSide,
  qrSvg,
} from "../../../shared/qr";
import { shortText } from "../links";
import { downloadBlob } from "../qr-download";

const LEVEL_TEXT: Record<QrLevel, string> = {
  L: "Low (7%)",
  M: "Medium (15%)",
  Q: "Quartile (25%)",
  H: "High (30%)",
};

const BORDERS = Array.from(
  { length: QR_QUIET_ZONE_MAX - QR_QUIET_ZONE_MIN + 1 },
  (_, i) => QR_QUIET_ZONE_MIN + i,
);

const number = (n: number) => n.toLocaleString("en-US");

/** A code of a link: the short URL, with downloads and "Customize". */
export interface LinkQrProps {
  mode: "link";
  /** The short URL that the code holds: `https://<hostname>/<slug>`. */
  url: string;
  /** The slug of the link, for the file name. */
  slug: string;
  /**
   * False while the link is not saved (the new-link form): the code is a preview and the
   * downloads are off, so nobody prints a code for a link that does not exist (Q91).
   */
  saved: boolean;
  /** The size of the drawing on the screen, in CSS pixels. */
  size?: number;
}

/**
 * A code that only shows on the screen, for the authenticator app: no download, no
 * "Customize", no Blob, and a neutral label. The text (it holds the authenticator secret) is
 * never written into the page: only the drawing is.
 */
export interface DisplayQrProps {
  mode: "display";
  text: string;
  size?: number;
}

/**
 * The one way the admin draws a QR code (Q91). `mode` has no default, so each caller chooses
 * between a link code (downloads) and a display-only code (the TOTP setup).
 */
export function QrCode(props: LinkQrProps | DisplayQrProps) {
  return props.mode === "link" ? <LinkQr {...props} /> : <DisplayQr {...props} />;
}

/**
 * The code as inline SVG elements, made from the matrix (no innerHTML): a white square and one
 * black path, with the quiet zone. Dark on white in every theme, so it always scans. The name
 * is the `aria-label` only (no `<title>`), so a screen reader reads it one time.
 */
function QrDrawing(props: { matrix: QrMatrix; border: number; label: string; size: number }) {
  const side = qrSide(props.matrix, props.border);
  return (
    <svg
      class="qr-code"
      role="img"
      aria-label={props.label}
      width={props.size}
      height={props.size}
      viewBox={`0 0 ${side} ${side}`}
      shape-rendering="crispEdges"
    >
      <rect width={side} height={side} fill="#ffffff" />
      <path fill="#000000" d={qrPath(props.matrix, props.border)} />
    </svg>
  );
}

function DisplayQr(props: DisplayQrProps) {
  const matrix = useMemo(() => {
    try {
      return qrMatrix(props.text, "M");
    } catch {
      return null;
    }
  }, [props.text]);
  if (!matrix) {
    return <p class="error-text">The QR code cannot be shown. Type the setup key instead.</p>;
  }
  return (
    <QrDrawing
      matrix={matrix}
      border={QR_QUIET_ZONE_MIN}
      label="QR code for your authenticator app"
      size={props.size ?? 192}
    />
  );
}

function LinkQr(props: LinkQrProps) {
  const id = useId();
  const [level, setLevel] = useState<QrLevel>("M");
  const [target, setTarget] = useState<QrPngTarget>(1024);
  const [border, setBorder] = useState(QR_QUIET_ZONE_MIN);
  const [problem, setProblem] = useState<string | null>(null);
  const matrix = useMemo(() => {
    try {
      return qrMatrix(props.url, level);
    } catch {
      return null;
    }
  }, [props.url, level]);

  if (!matrix) {
    return <p class="error-text">This short link is too long for a QR code.</p>;
  }

  const label = `QR code for ${shortText(props.url)}`;
  const scale = qrScale(matrix.size, border, target);
  const side = qrPngSide(matrix, scale, border);
  const pngOk = canMakePng();
  const off = !props.saved;
  const hostname = new URL(props.url).hostname;
  const hintId = `${id}-hint`;
  const pngId = `${id}-png`;
  const pngNoteId = `${id}-png-note`;
  const described = (...ids: (string | false)[]) => ids.filter(Boolean).join(" ") || undefined;

  const downloadSvg = () => {
    if (off) return;
    setProblem(null);
    downloadBlob(
      new Blob([qrSvg(matrix, border)], { type: "image/svg+xml" }),
      qrFileName(hostname, props.slug, "svg"),
    );
  };
  const downloadPng = async () => {
    if (off || !pngOk) return;
    setProblem(null);
    try {
      const bytes = await qrPng(matrix, scale, border);
      downloadBlob(
        new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "image/png" }),
        qrFileName(hostname, props.slug, "png"),
      );
    } catch {
      setProblem("The PNG file could not be made. Download the SVG file instead.");
    }
  };

  return (
    <div class="qr">
      <QrDrawing matrix={matrix} border={border} label={label} size={props.size ?? 160} />
      <div class="qr-actions">
        {off ? (
          <p id={hintId} class="hint">
            Save the link to download its QR code.
          </p>
        ) : null}
        <button
          type="button"
          class="button small"
          aria-disabled={off ? "true" : undefined}
          aria-describedby={described(off && hintId)}
          onClick={downloadSvg}
        >
          Download SVG
        </button>
        <button
          type="button"
          class="button small"
          aria-disabled={off || !pngOk ? "true" : undefined}
          aria-describedby={described(off && hintId, pngId, !pngOk && pngNoteId)}
          onClick={() => void downloadPng()}
        >
          Download PNG
        </button>
        <span id={pngId} class="small muted">
          PNG, {number(side)} × {number(side)} pixels
        </span>
        {pngOk ? null : (
          <p id={pngNoteId} class="hint">
            This browser cannot make a PNG file. Download the SVG file, or update the browser.
          </p>
        )}
        {problem ? (
          <p class="error-text" role="alert">
            {problem}
          </p>
        ) : null}
      </div>
      <details class="qr-options">
        <summary>Customize</summary>
        <div class="stack">
          <fieldset aria-describedby={`${id}-level-hint`}>
            <legend>Error correction</legend>
            <p id={`${id}-level-hint`} class="hint">
              A higher level still scans when part of the code is covered or damaged. The code gets
              more modules.
            </p>
            <div class="choices">
              {QR_LEVELS.map((l) => (
                <label class="choice" key={l}>
                  <input
                    type="radio"
                    name={`${id}-level`}
                    checked={level === l}
                    onChange={() => setLevel(l)}
                  />
                  {LEVEL_TEXT[l]}
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset aria-describedby={`${id}-size-hint`}>
            <legend>PNG size</legend>
            <p id={`${id}-size-hint`} class="hint">
              Each module is a whole number of pixels, so the file can be a little smaller.
            </p>
            <div class="choices">
              {QR_PNG_TARGETS.map((t) => (
                <label class="choice" key={t}>
                  <input
                    type="radio"
                    name={`${id}-size`}
                    checked={target === t}
                    onChange={() => setTarget(t)}
                  />
                  {number(t)} px
                </label>
              ))}
            </div>
          </fieldset>
          <div class="field">
            <label for={`${id}-border`}>Quiet zone</label>
            <span id={`${id}-border-hint`} class="hint">
              The white margin around the code. Scanners need at least {QR_QUIET_ZONE_MIN} modules.
            </span>
            <select
              id={`${id}-border`}
              class="select"
              aria-describedby={`${id}-border-hint`}
              value={String(border)}
              onChange={(e) => setBorder(Number((e.currentTarget as HTMLSelectElement).value))}
            >
              {BORDERS.map((b) => (
                <option key={b} value={String(b)}>
                  {b} modules
                </option>
              ))}
            </select>
          </div>
        </div>
      </details>
    </div>
  );
}

/** The link that a QR dialog shows. */
export interface QrTarget {
  url: string;
  slug: string;
}

/**
 * "QR code" (LinkDetail.dc.html, Main.dc.html): a modal dialog with the code of a saved link
 * and its downloads. Esc and Close close it.
 */
export function QrDialog(props: { link: QrTarget | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const open = props.link !== null;
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    } else if (!open && d.open) {
      d.close();
    }
  }, [open]);
  return (
    <dialog
      ref={ref}
      class="qr-dialog"
      aria-labelledby={titleId}
      onClose={() => props.onClose()}
      onCancel={() => props.onClose()}
    >
      <div class="stack">
        <div class="stack-sm">
          <h2 id={titleId}>QR code</h2>
          {props.link ? <p class="slug">{shortText(props.link.url)}</p> : null}
        </div>
        {props.link ? (
          <QrCode
            key={props.link.url}
            mode="link"
            url={props.link.url}
            slug={props.link.slug}
            saved
            size={240}
          />
        ) : null}
        <div class="cluster">
          <button type="button" class="button" onClick={() => props.onClose()}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}
