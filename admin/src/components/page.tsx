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

export function Brand() {
  return (
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">
        /
      </span>
      <span>CLCK</span>
    </div>
  );
}
