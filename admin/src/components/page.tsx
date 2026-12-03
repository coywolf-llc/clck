import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";

let firstRoute = true;

/**
 * The page heading. On a route change (not the first page load), focus moves to the
 * heading and the document title changes, so screen-reader users hear the new page.
 *
 * `fullTitle` (a report view): the whole document title, which browsers use as the title and
 * the file name of a PDF. It can change without moving the focus again, and the title of the
 * page before comes back when the heading goes away.
 */
export function PageHeading(props: {
  title: string;
  docTitle?: string;
  fullTitle?: string;
  children?: ComponentChildren;
}) {
  const ref = useRef<HTMLHeadingElement>(null);
  const docTitle = props.docTitle ?? props.title;
  const full = props.fullTitle;
  const hasFull = full !== undefined;
  // Before the effects below change the title: keep the old one, and put it back at the end.
  useEffect(() => {
    if (!hasFull) return;
    const before = document.title;
    return () => {
      document.title = before;
    };
  }, [hasFull]);
  useEffect(() => {
    if (full !== undefined) document.title = full;
  }, [full]);
  useEffect(() => {
    if (!hasFull) document.title = `${docTitle} – CLCK`;
    if (firstRoute) {
      firstRoute = false;
      return;
    }
    ref.current?.focus({ preventScroll: false });
  }, [docTitle, hasFull]);
  return (
    <h1 id="page-title" ref={ref} tabIndex={-1}>
      {props.children ?? props.title}
    </h1>
  );
}

/** True until the first PageHeading of the page load is on the page. */
export function isFirstRoute(): boolean {
  return firstRoute;
}

/**
 * Makes the next PageHeading behave like the first one of a page load (it keeps the focus
 * where it is), or with `false` like a route change. For a screen that shows a heading while
 * its code loads (lazy.tsx), and for tests.
 */
export function resetFirstRoute(value = true): void {
  firstRoute = value;
}

/**
 * The CLCK wordmark, as on the project's site. It is drawn in `currentColor`, so it takes the
 * text color of the page, also in forced colors. The K is drawn with plain shapes and no
 * clip path: an `id` in an inline SVG is global to the page.
 */
export function Brand() {
  return (
    <div class="brand">
      <svg
        class="brand-logo"
        viewBox="0 0 155.68 48"
        width="78"
        height="24"
        role="img"
        aria-label="CLCK"
        fill="currentColor"
      >
        <path
          d="M33.31 9.97A17 19.5 0 1 0 33.31 38.03"
          fill="none"
          stroke="currentColor"
          stroke-width="9"
        />
        <path d="M43.59 0H52.59V39H70.59V48H43.59Z" />
        <path
          d="M110.4 9.97A17 19.5 0 1 0 110.4 38.03"
          fill="none"
          stroke="currentColor"
          stroke-width="9"
        />
        <path d="M120.68 0h9v48h-9Z" />
        <path d="M128.67 36.45 155.68 3.35V0h-8.89L121.69 30.75Z" />
        <path d="M138.87 19.98 155.68 44V48h-8.19L131.49 25.14Z" />
      </svg>
    </div>
  );
}
