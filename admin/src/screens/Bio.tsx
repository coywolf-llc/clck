import { useCallback, useEffect, useId, useRef, useState } from "preact/hooks";
import {
  BIO_INTRO_MAX,
  BIO_ITEMS_MAX,
  BIO_LABEL_MAX,
  BIO_TITLE_MAX,
  bioLinks,
  checkBioPage,
} from "../../../shared/bio";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { ConfirmDialog } from "../components/dialog";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../components/forms";
import { PageHeading } from "../components/page";
import { JUMP_DELAY_MS, type JumpLink, jumpPrefix, STATUS_DELAY_MS } from "../components/palette";
import { focusSoon } from "../focus";
import { shortBase } from "../links";
import { type DomainInfo, useApp } from "../state";

/**
 * The link-in-bio page of the active domain (docs/plan-phase-4.md, section 3, "Link-in-bio
 * page", Task 14, Q122, Q124, Q126). No mockup: cards in the style of Domains.dc.html.
 *
 * - Every member reads the page. Editors and the owner change it. The owner sets the root of
 *   the domain in "Domains and API".
 * - The title, the text, and up to 50 links: a short link of the domain (found by the start of
 *   its slug, as the command palette finds it) or a URL. "Move up", "Move down", and "Remove"
 *   keep the focus on the same item or the next one (WCAG 2.4.3), and say the change in the
 *   status region of the page.
 * - The checks of shared/bio.ts run before a save, the same as on the server, so the messages
 *   are the same.
 * - The preview takes its links from `bioLinks()` of shared/bio.ts, as the public page does,
 *   with the same elements, classes, and order. Preact escapes every value. Its heading is an
 *   `h3` here, under the card heading, where the public page has an `h1`.
 */

/** Why a short link is not on the public page (src/bio/service.ts). */
type BioItemReason = "missing" | "deleted" | "expired" | "limit_reached" | "flagged";

/** An item of `GET /domains/:id/bio`. */
interface BioItemView {
  label: string;
  link_id: number | null;
  url: string | null;
  link: { slug: string | null; short_url: string | null; reason: BioItemReason | null } | null;
}

interface BioView {
  title: string;
  intro: string | null;
  published: boolean;
  updated_at: string;
  items: BioItemView[];
}

interface BioAnswer {
  page: BioView | null;
  is_root: boolean;
}

/** An item as the editor holds it. `key` stays with the item when it moves. */
interface ItemDraft {
  key: string;
  label: string;
  /** A short link of the domain, or null for a URL item. */
  link: { id: number; slug: string | null; reason: BioItemReason | null } | null;
  /** The URL of a URL item, as typed. */
  url: string;
}

interface Draft {
  title: string;
  intro: string;
  published: boolean;
  items: ItemDraft[];
}

const REASON_TEXT: Record<BioItemReason, string> = {
  missing: "Not shown: this is not a link of this domain. Remove it.",
  deleted: "Not shown: the link is deleted.",
  expired: "Not shown: the link has expired.",
  limit_reached: "Not shown: the link reached its click limit.",
  flagged: "Not shown: Safe Browsing flagged the destination of the link.",
};

let keySeq = 0;
const newKey = () => `item-${++keySeq}`;

function draftOf(page: BioView | null): Draft {
  if (!page) return { title: "", intro: "", published: false, items: [] };
  return {
    title: page.title,
    intro: page.intro ?? "",
    published: page.published,
    items: page.items.map((i) => ({
      key: newKey(),
      label: i.label,
      link:
        i.link_id === null
          ? null
          : { id: i.link_id, slug: i.link?.slug ?? null, reason: i.link?.reason ?? null },
      url: i.url ?? "",
    })),
  };
}

/** The body of `PUT /domains/:id/bio` for a draft. */
export function bioInput(d: Draft): unknown {
  return {
    title: d.title,
    intro: d.intro.trim() === "" ? null : d.intro,
    published: d.published,
    items: d.items.map((i) =>
      i.link ? { label: i.label, link_id: i.link.id } : { label: i.label, url: i.url.trim() },
    ),
  };
}

/** The ID of the form field for a field of a check or of an API error (`items.3.url`). */
export function bioFieldId(field: string, items: number): string | null {
  if (field === "title") return "bio-title";
  if (field === "intro") return "bio-intro";
  if (field === "published") return "bio-published";
  if (field === "items") return "bio-add-link";
  const m = /^items\.(\d+)(?:\.([a-z_]+))?/.exec(field);
  if (m && Number(m[1]) < items) {
    const i = Number(m[1]);
    if (m[2] === "url") return `bio-item-${i}-url`;
    if (m[2] === "link_id") return `bio-item-${i}-link`;
    return `bio-item-${i}-label`;
  }
  return null;
}

/** The field of an API error that has none of its own. */
function errorField(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  if (err.field) return err.field;
  if (err.code === "bio_is_root") return "published";
  return null;
}

/** The links of the preview: the same as the public page, as absolute URLs of the domain. */
function previewLinks(d: Draft, base: string) {
  const links = bioLinks(
    d.items.map((i) => ({
      label: i.label.trim(),
      slug: i.link && i.link.reason === null ? i.link.slug : null,
      url: i.link ? null : i.url.trim(),
    })),
  );
  return links.flatMap((l) => {
    try {
      return [{ ...l, href: new URL(l.href, `${base}/`).href }];
    } catch {
      return [];
    }
  });
}

export function Bio() {
  const { domain, canEditLinks } = useApp();
  if (!domain) {
    return (
      <section class="stack" aria-labelledby="page-title">
        <PageHeading title="Link-in-bio page" />
        <p class="note">
          Choose a domain in the sidebar to see its link-in-bio page. "All domains" is read only.
        </p>
      </section>
    );
  }
  return <DomainBio key={domain.id} domain={domain} canEdit={canEditLinks} />;
}

function DomainBio(props: { domain: DomainInfo; canEdit: boolean }) {
  const { domain, canEdit } = props;
  const { me, isOwner, toast } = useApp();
  const base = shortBase(me, domain.hostname);
  const [answer, setAnswer] = useState<BioAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(() => draftOf(null));
  const [problems, setProblems] = useState<Problem[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [picking, setPicking] = useState(false);

  const show = useCallback((a: BioAnswer) => {
    setAnswer(a);
    setDraft(draftOf(a.page));
  }, []);

  useEffect(() => {
    apiFetch<BioAnswer>(`/domains/${domain.id}/bio`)
      .then((a) => {
        show(a);
        setFailed(null);
      })
      .catch((e) => setFailed(errorMessage(e)));
  }, [domain.id, show]);

  const full = draft.items.length >= BIO_ITEMS_MAX;
  const setItem = (i: number, patch: Partial<ItemDraft>) =>
    setDraft((d) => ({ ...d, items: d.items.map((x, k) => (k === i ? { ...x, ...patch } : x)) }));

  const name = (i: number, item: ItemDraft | undefined) =>
    item?.label.trim() ? `"${item.label.trim()}"` : `link ${i + 1}`;

  const move = (i: number, by: -1 | 1) => {
    const j = i + by;
    if (j < 0 || j >= draft.items.length) return;
    const items = [...draft.items];
    [items[i], items[j]] = [items[j] as ItemDraft, items[i] as ItemDraft];
    setDraft({ ...draft, items });
    // The places of the problems changed: they show again at the next save.
    setErrors({});
    setProblems([]);
    // The button of the same name, in the new place of the item.
    focusSoon(`bio-item-${j}-${by < 0 ? "up" : "down"}`);
    toast(`Moved ${name(i, draft.items[i])} to position ${j + 1} of ${items.length}.`);
  };

  const remove = (i: number) => {
    const items = draft.items.filter((_, k) => k !== i);
    setDraft({ ...draft, items });
    setErrors({});
    setProblems([]);
    focusSoon(
      items.length === 0 ? "bio-add-link" : `bio-item-${Math.min(i, items.length - 1)}-remove`,
    );
    toast(
      `Removed ${name(i, draft.items[i])}. ${
        items.length === 0
          ? "No links left."
          : `${items.length} ${items.length === 1 ? "link" : "links"} left.`
      }`,
    );
  };

  const addUrl = () => {
    if (full) return;
    setDraft({
      ...draft,
      items: [...draft.items, { key: newKey(), label: "", link: null, url: "" }],
    });
    focusSoon(`bio-item-${draft.items.length}-label`);
  };

  const addLink = (link: JumpLink) => {
    if (full) return;
    setPicking(false);
    setDraft({
      ...draft,
      items: [
        ...draft.items,
        {
          key: newKey(),
          label: link.title ? link.title.slice(0, BIO_LABEL_MAX) : link.slug,
          link: { id: link.id, slug: link.slug, reason: null },
          url: "",
        },
      ],
    });
    focusSoon(`bio-item-${draft.items.length}-label`);
    toast(`Added /${link.slug} as link ${draft.items.length + 1}.`);
  };

  const fail = (list: { field: string | null; message: string }[]) => {
    const byId: Record<string, string> = {};
    const shown: Problem[] = [];
    for (const p of list) {
      const id = p.field === null ? null : bioFieldId(p.field, draft.items.length);
      if (id && !byId[id]) byId[id] = p.message;
      shown.push({ field: id, message: p.message });
    }
    setErrors(byId);
    setProblems(shown);
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (saving) return;
    setProblems([]);
    setErrors({});
    const input = bioInput(draft);
    const checked = checkBioPage(input);
    if (!checked.ok) {
      fail([{ field: checked.field, message: checked.message }]);
      return;
    }
    if (!draft.published && answer?.is_root) {
      fail([
        {
          field: "published",
          message:
            "This page is the root of the domain, so it stays published. The owner changes the root of the domain in Domains and API first.",
        },
      ]);
      return;
    }
    setSaving(true);
    try {
      const saved = await apiFetch<BioAnswer>(`/domains/${domain.id}/bio`, {
        method: "PUT",
        body: input,
      });
      show(saved);
      toast(`Saved the link-in-bio page of ${domain.hostname}.`);
    } catch (err) {
      fail([{ field: errorField(err), message: errorMessage(err) }]);
    } finally {
      setSaving(false);
    }
  };

  const deletePage = async () => {
    setConfirmDelete(false);
    try {
      await apiFetch(`/domains/${domain.id}/bio`, { method: "DELETE" });
      show({ page: null, is_root: answer?.is_root ?? false });
      toast(`Deleted the link-in-bio page of ${domain.hostname}.`);
      focusSoon("page-title");
    } catch (err) {
      fail([{ field: null, message: errorMessage(err) }]);
    }
  };

  const page = answer?.page ?? null;
  const isRoot = answer?.is_root === true;
  const preview = (
    <BioPreview title={draft.title} intro={draft.intro} links={previewLinks(draft, base)} />
  );

  return (
    <section class="stack" aria-labelledby="page-title">
      <div class="page-header">
        <div class="stack-sm">
          <PageHeading title="Link-in-bio page" />
          <span class="muted small">
            {domain.hostname}
            {canEdit ? "" : " · viewer, read only"}
          </span>
        </div>
        {page?.published && isRoot ? (
          <a class="button small" href={`${base}/`}>
            Open the page<span class="visually-hidden"> of {domain.hostname}</span>
          </a>
        ) : null}
      </div>
      <p>
        One public page for the root of {domain.hostname}: a title, a short text, and up to{" "}
        {BIO_ITEMS_MAX} links. A short link on the page counts its clicks like every click. Text
        only: no images and no HTML.
      </p>
      <RootNote isRoot={isRoot} published={page?.published === true} isOwner={isOwner} />
      {canEdit ? null : (
        <p class="note">
          Your role on {domain.hostname} is Viewer. You can see its link-in-bio page, but not change
          it.
        </p>
      )}
      {failed ? (
        <p class="error-text" role="alert">
          {failed}
        </p>
      ) : null}
      {answer === null ? (
        failed ? null : (
          <p class="muted">Loading…</p>
        )
      ) : (
        <div class="bio-layout">
          {canEdit ? (
            <form class="card stack" onSubmit={submit} noValidate aria-labelledby="bio-edit-title">
              <h2 id="bio-edit-title">{page ? "Page" : "New page"}</h2>
              <ErrorSummary problems={problems} />
              <Field
                id="bio-title"
                label="Title"
                hint={`Up to ${BIO_TITLE_MAX} characters. It is the heading of the page.`}
                error={errors["bio-title"]}
              >
                {(aria) => (
                  <input
                    {...aria}
                    class="input"
                    type="text"
                    dir="auto"
                    autocomplete="off"
                    value={draft.title}
                    onInput={(e) =>
                      setDraft({ ...draft, title: (e.currentTarget as HTMLInputElement).value })
                    }
                  />
                )}
              </Field>
              <Field
                id="bio-intro"
                label="Text (optional)"
                hint={`Up to ${BIO_INTRO_MAX} characters. Line breaks are kept.`}
                error={errors["bio-intro"]}
              >
                {(aria) => (
                  <textarea
                    {...aria}
                    class="textarea"
                    dir="auto"
                    rows={3}
                    value={draft.intro}
                    onInput={(e) =>
                      setDraft({ ...draft, intro: (e.currentTarget as HTMLTextAreaElement).value })
                    }
                  />
                )}
              </Field>
              <ItemsEditor
                draft={draft}
                errors={errors}
                full={full}
                picking={picking}
                setPicking={setPicking}
                domain={domain}
                setItem={setItem}
                move={move}
                remove={remove}
                addUrl={addUrl}
                addLink={addLink}
              />
              <PublishedField
                published={draft.published}
                isRoot={isRoot}
                error={errors["bio-published"]}
                onChange={(published) => setDraft({ ...draft, published })}
              />
              <div class="cluster">
                <button
                  type="submit"
                  class="button primary"
                  aria-disabled={saving ? "true" : undefined}
                >
                  {saving ? "Saving…" : "Save page"}
                </button>
                {page ? (
                  <button
                    type="button"
                    class="button danger"
                    aria-disabled={isRoot ? "true" : undefined}
                    aria-describedby={isRoot ? "bio-delete-hint" : undefined}
                    onClick={() => {
                      if (!isRoot) setConfirmDelete(true);
                    }}
                  >
                    Delete page
                  </button>
                ) : null}
              </div>
              {page && isRoot ? (
                <p id="bio-delete-hint" class="hint">
                  The page is the root of the domain, so it cannot be deleted. The owner changes the
                  root in Domains and API first.
                </p>
              ) : null}
            </form>
          ) : (
            <ReadOnlyPage page={page} />
          )}
          <section class="card stack" aria-labelledby="bio-preview-title">
            <h2 id="bio-preview-title">Preview</h2>
            <p class="hint">
              {canEdit
                ? "What a visitor sees, with the changes that are not saved yet. Links that do not redirect now are left out."
                : "What a visitor sees. Links that do not redirect now are left out."}
            </p>
            {preview}
          </section>
        </div>
      )}
      {canEdit ? (
        <ConfirmDialog
          open={confirmDelete}
          title="Delete the link-in-bio page?"
          confirmLabel="Delete page"
          danger
          onClose={() => setConfirmDelete(false)}
          onConfirm={() => void deletePage()}
        >
          <p>
            The page of {domain.hostname} and its {page?.items.length ?? 0}{" "}
            {page?.items.length === 1 ? "link" : "links"} are deleted. The short links themselves
            stay.
          </p>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

/** Whether the page is the root of the domain, and how to change it. */
function RootNote(props: { isRoot: boolean; published: boolean; isOwner: boolean }) {
  if (props.isRoot) {
    return (
      <p class="note">
        This page is the root of the domain. While it is, it stays published and cannot be deleted.
      </p>
    );
  }
  const where = props.isOwner ? (
    <>
      the owner sets the root of the domain to "Link-in-bio page" in{" "}
      <a href="/admin/domains">Domains and API</a>
    </>
  ) : (
    <>the owner sets the root of the domain to "Link-in-bio page" in Domains and API</>
  );
  return (
    <p class="note">
      This page is not the root of the domain yet. Visitors see it after it is published and {where}
      .
    </p>
  );
}

function PublishedField(props: {
  published: boolean;
  isRoot: boolean;
  error: string | undefined;
  onChange: (published: boolean) => void;
}) {
  const described = ["bio-published-hint", props.error ? "bio-published-error" : null]
    .filter(Boolean)
    .join(" ");
  // `switch`: a switch in Safari, a checkbox in other browsers. Preact sets the property
  // where the browser knows it, and the attribute elsewhere.
  const asSwitch = { switch: true } as object;
  return (
    <div class="field">
      <label class="choice">
        <input
          {...asSwitch}
          id="bio-published"
          type="checkbox"
          checked={props.published}
          aria-describedby={described}
          aria-invalid={props.error ? "true" : "false"}
          onChange={(e) => props.onChange((e.currentTarget as HTMLInputElement).checked)}
        />
        Published
      </label>
      <p id="bio-published-hint" class="hint">
        {props.isRoot
          ? "The page is the root of the domain, so it stays published."
          : "A page that is not published is never shown, also when it is the root."}
      </p>
      {props.error ? (
        <p id="bio-published-error" class="error-text">
          <span class="visually-hidden">Error: </span>
          {props.error}
        </p>
      ) : null}
    </div>
  );
}

function ItemsEditor(props: {
  draft: Draft;
  errors: Record<string, string>;
  full: boolean;
  picking: boolean;
  setPicking: (open: boolean) => void;
  domain: DomainInfo;
  setItem: (i: number, patch: Partial<ItemDraft>) => void;
  move: (i: number, by: -1 | 1) => void;
  remove: (i: number) => void;
  addUrl: () => void;
  addLink: (link: JumpLink) => void;
}) {
  const { draft, errors, full } = props;
  const count = draft.items.length;
  const addError = errors["bio-add-link"];
  return (
    <section class="stack-sm" aria-labelledby="bio-items-title">
      <h3 id="bio-items-title">Links</h3>
      <p class="hint">
        {count} of {BIO_ITEMS_MAX}. A short link goes to its slug on {props.domain.hostname}. A URL
        goes straight to its site.
      </p>
      {count > 0 ? (
        <ol class="rule-list">
          {draft.items.map((item, i) => (
            <li key={item.key} class="rule-item">
              <ItemFields
                index={i}
                count={count}
                item={item}
                errors={errors}
                onChange={(patch) => props.setItem(i, patch)}
                onMove={(by) => props.move(i, by)}
                onRemove={() => props.remove(i)}
              />
            </li>
          ))}
        </ol>
      ) : (
        <p class="muted small">No links yet.</p>
      )}
      <div class="cluster-sm">
        <button
          type="button"
          id="bio-add-link"
          class="button small"
          aria-expanded={props.picking ? "true" : "false"}
          aria-controls="bio-picker"
          aria-disabled={full ? "true" : undefined}
          aria-describedby={addError ? "bio-add-link-error" : full ? "bio-full" : undefined}
          onClick={() => {
            if (full) return;
            props.setPicking(!props.picking);
            if (!props.picking) focusSoon("bio-picker-search");
          }}
        >
          Add a short link
        </button>
        <button
          type="button"
          id="bio-add-url"
          class="button small"
          aria-disabled={full ? "true" : undefined}
          aria-describedby={full ? "bio-full" : undefined}
          onClick={props.addUrl}
        >
          Add a URL
        </button>
      </div>
      {full ? (
        <p id="bio-full" class="hint">
          A page can have at most {BIO_ITEMS_MAX} links.
        </p>
      ) : null}
      {addError ? (
        <p id="bio-add-link-error" class="error-text">
          <span class="visually-hidden">Error: </span>
          {addError}
        </p>
      ) : null}
      <div id="bio-picker" hidden={!props.picking || full}>
        {props.picking && !full ? (
          <LinkPicker
            domain={props.domain}
            taken={draft.items.flatMap((i) => (i.link ? [i.link.id] : []))}
            onPick={props.addLink}
            onClose={() => {
              props.setPicking(false);
              focusSoon("bio-add-link");
            }}
          />
        ) : null}
      </div>
    </section>
  );
}

/** The fields and buttons of one item. */
function ItemFields(props: {
  index: number;
  count: number;
  item: ItemDraft;
  errors: Record<string, string>;
  onChange: (patch: Partial<ItemDraft>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const { index: i, item, errors } = props;
  const n = i + 1;
  const first = i === 0;
  const last = i === props.count - 1;
  const linkId = `bio-item-${i}-link`;
  const linkError = errors[linkId];
  return (
    <fieldset class="stack-sm">
      <legend>
        Link {n} <span class="muted small">· {item.link ? "short link" : "URL"}</span>
      </legend>
      <Field
        id={`bio-item-${i}-label`}
        label="Label"
        hint={`The text of the link, up to ${BIO_LABEL_MAX} characters.`}
        error={errors[`bio-item-${i}-label`]}
      >
        {(aria) => (
          <input
            {...aria}
            class="input"
            type="text"
            dir="auto"
            autocomplete="off"
            value={item.label}
            onInput={(e) => props.onChange({ label: (e.currentTarget as HTMLInputElement).value })}
          />
        )}
      </Field>
      {item.link ? (
        <div class="stack-sm">
          <p
            id={linkId}
            class="small"
            tabIndex={-1}
            aria-describedby={linkError ? `${linkId}-error` : undefined}
          >
            Short link: <code class="slug">/{item.link.slug ?? item.link.id}</code>
          </p>
          {item.link.reason ? (
            <p class="hint">
              <strong>Warning: </strong>
              {REASON_TEXT[item.link.reason]}
            </p>
          ) : null}
          {linkError ? (
            <p id={`${linkId}-error`} class="error-text">
              <span class="visually-hidden">Error: </span>
              {linkError}
            </p>
          ) : null}
        </div>
      ) : (
        <Field
          id={`bio-item-${i}-url`}
          label="URL"
          hint="Starts with https:// or http://."
          error={errors[`bio-item-${i}-url`]}
        >
          {(aria) => (
            <input
              {...aria}
              {...codeInputProps}
              class="input"
              type="url"
              inputmode="url"
              autocomplete="off"
              value={item.url}
              onInput={(e) => props.onChange({ url: (e.currentTarget as HTMLInputElement).value })}
            />
          )}
        </Field>
      )}
      <div class="cluster-sm">
        <button
          type="button"
          id={`bio-item-${i}-up`}
          class="button small"
          aria-disabled={first ? "true" : undefined}
          onClick={() => {
            if (!first) props.onMove(-1);
          }}
        >
          Move up<span class="visually-hidden"> link {n}</span>
        </button>
        <button
          type="button"
          id={`bio-item-${i}-down`}
          class="button small"
          aria-disabled={last ? "true" : undefined}
          onClick={() => {
            if (!last) props.onMove(1);
          }}
        >
          Move down<span class="visually-hidden"> link {n}</span>
        </button>
        <button
          type="button"
          id={`bio-item-${i}-remove`}
          class="button small danger"
          onClick={props.onRemove}
        >
          Remove<span class="visually-hidden"> link {n}</span>
        </button>
      </div>
    </fieldset>
  );
}

/**
 * Finds a short link of the domain by the start of its slug, with the read of the command
 * palette (`GET /domains/:id/links/jump`, Q89): from 2 characters, 200 ms after the last key,
 * with the request before it stopped. `Escape` closes it. Enter in the field does not send
 * the form.
 */
function LinkPicker(props: {
  domain: DomainInfo;
  taken: number[];
  onPick: (link: JumpLink) => void;
  onClose: () => void;
}) {
  const statusId = useId();
  const [text, setText] = useState("");
  const [found, setFound] = useState<JumpLink[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState("");
  const prefix = jumpPrefix(text.trim(), props.domain);
  const statusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (prefix === null) {
      setFound([]);
      setLoading(false);
      setFailed(false);
      return;
    }
    setLoading(true);
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await apiFetch<{ links: JumpLink[] }>(
          `/domains/${props.domain.id}/links/jump?q=${encodeURIComponent(prefix)}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setFound(res.links);
        setFailed(false);
      } catch {
        if (controller.signal.aborted) return;
        setFound([]);
        setFailed(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, JUMP_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [prefix, props.domain.id]);

  // The count of results in the status region, after a pause, so typing is not read out.
  const statusText =
    prefix === null
      ? ""
      : loading
        ? ""
        : failed
          ? "The links could not be read. Try again."
          : found.length === 0
            ? "No link starts with this text."
            : `${found.length} ${found.length === 1 ? "link" : "links"} found.`;
  useEffect(() => {
    clearTimeout(statusTimer.current);
    statusTimer.current = setTimeout(() => setStatus(statusText), STATUS_DELAY_MS);
    return () => clearTimeout(statusTimer.current);
  }, [statusText]);

  return (
    <fieldset
      class="bio-picker stack-sm"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.isComposing) return;
        e.preventDefault();
        props.onClose();
      }}
    >
      <legend class="visually-hidden">Add a short link</legend>
      <div class="field">
        <label for="bio-picker-search">Find a short link</label>
        <span id="bio-picker-hint" class="hint">
          Type the start of its slug, at least 2 characters.
        </span>
        <input
          id="bio-picker-search"
          {...codeInputProps}
          class="input"
          type="text"
          autocomplete="off"
          aria-describedby={`bio-picker-hint ${statusId}`}
          value={text}
          onInput={(e) => setText((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={(e) => {
            // Enter in this field must not send the page form (IME-safe).
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") e.preventDefault();
          }}
        />
      </div>
      <p id={statusId} class="hint" role="status">
        {status}
      </p>
      {found.length > 0 ? (
        <ul class="plain-list bio-picker-list">
          {found.map((l) => {
            const added = props.taken.includes(l.id);
            return (
              <li key={l.id}>
                <button
                  type="button"
                  class="button small bio-pick"
                  aria-disabled={added ? "true" : undefined}
                  onClick={() => {
                    if (!added) props.onPick(l);
                  }}
                >
                  <span class="slug">/{l.slug}</span>
                  {l.title ? <span class="muted"> {l.title}</span> : null}
                  {added ? <span class="muted"> (on the page)</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div>
        <button type="button" class="link-button" onClick={props.onClose}>
          Close the search
        </button>
      </div>
    </fieldset>
  );
}

/** The page of a viewer: what is saved, without controls. */
function ReadOnlyPage(props: { page: BioView | null }) {
  const { page } = props;
  if (!page) {
    return (
      <section class="card stack" aria-labelledby="bio-edit-title">
        <h2 id="bio-edit-title">Page</h2>
        <p class="muted">This domain has no link-in-bio page yet.</p>
      </section>
    );
  }
  return (
    <section class="card stack" aria-labelledby="bio-edit-title">
      <h2 id="bio-edit-title">Page</h2>
      <p>
        <strong>{page.published ? "Published" : "Not published"}</strong>
      </p>
      <ol class="plain-list stack-sm">
        {page.items.map((item, i) => (
          <li key={`${i}-${item.label}`}>
            <span dir="auto">{item.label}</span>{" "}
            <span class="muted small">
              {item.link ? `/${item.link.slug ?? ""}` : item.url}
              {item.link?.reason ? ` · ${REASON_TEXT[item.link.reason]}` : ""}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * The preview: the elements and classes of the public page (src/bio/page.ts), from the same
 * `bioLinks()`. Links are absolute URLs of the domain, so they open the same place from the
 * admin.
 */
export function BioPreview(props: {
  title: string;
  intro: string;
  links: { label: string; href: string; external: boolean }[];
}) {
  const title = props.title.trim();
  const intro = props.intro.replace(/\r\n?/g, "\n").trim();
  return (
    <div class="bio-preview" data-testid="bio-preview">
      <div class="bio-preview-page">
        <h3 dir="auto">{title === "" ? "(No title yet)" : title}</h3>
        {intro ? (
          <p class="intro" dir="auto">
            {intro}
          </p>
        ) : null}
        {props.links.length > 0 ? (
          // biome-ignore lint/a11y/noRedundantRoles: Safari drops the list semantics of a list with list-style none; the public page has the same role.
          <ul class="links" role="list">
            {props.links.map((l, i) => (
              <li key={`${i}-${l.href}`}>
                <a href={l.href} rel={l.external ? "noopener" : undefined} dir="auto">
                  {l.label}
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted small">No links to show.</p>
        )}
      </div>
    </div>
  );
}
