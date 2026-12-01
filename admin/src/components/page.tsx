import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";

let firstRoute = true;

/**
 * The page heading. On a route change (not the first page load), focus moves to the
 * heading and the document title changes, so screen-reader users hear the new page.
 */
export function PageHeading(props: {
  title: string;
  docTitle?: string;
  children?: ComponentChildren;
}) {
  const ref = useRef<HTMLHeadingElement>(null);
  const docTitle = props.docTitle ?? props.title;
  useEffect(() => {
    document.title = `${docTitle} – CLCK`;
    if (firstRoute) {
      firstRoute = false;
      return;
    }
    ref.current?.focus({ preventScroll: false });
  }, [docTitle]);
  return (
    <h1 id="page-title" ref={ref} tabIndex={-1}>
      {props.children ?? props.title}
    </h1>
  );
}

/** Test helper: makes the next PageHeading behave like a route change. */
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
