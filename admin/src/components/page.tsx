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
 * The CLCK wordmark, as on the project's site (drawn by tools/brand/make.mjs in
 * coywolf-llc/clck-site). It is drawn in `currentColor`, so it takes the text color of the
 * page, also in forced colors. The K is drawn with plain shapes and no clip path: an `id` in
 * an inline SVG is global to the page.
 */
export function Brand() {
  return (
    <div class="brand">
      <svg
        class="brand-logo"
        viewBox="0 0 166.29 48"
        width="83"
        height="24"
        role="img"
        aria-label="CLCK"
        fill="currentColor"
      >
        <path
          d="M36.17 10.69A18.1 18.5 0 1 0 36.17 37.31"
          fill="none"
          stroke="currentColor"
          stroke-width="11"
        />
        <path d="M47.29 0H58.29V37H75.69V48H47.29Z" />
        <path
          d="M118.37 10.69A18.1 18.5 0 1 0 118.37 37.31"
          fill="none"
          stroke="currentColor"
          stroke-width="11"
        />
        <path d="M129.49 0L140.49 0L140.49 48L129.49 48Z" />
        <path d="M139.2 37.13L166.29 4.77L166.29 0L155.93 0L130.77 30.07Z" />
        <path d="M141.47 25.69L156.93 48L166.29 48L166.29 42.18L150.51 19.43Z" />
      </svg>
    </div>
  );
}
