import { type ComponentChildren, type ComponentType, h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Brand, isFirstRoute, PageHeading, resetFirstRoute } from "./components/page";

/**
 * A screen whose code is loaded the first time it opens (docs/plan-phase-5.md, Task 12). Vite
 * puts it in its own chunk of /admin/assets/, from the same origin as the page, so the admin
 * CSP (`script-src 'self'`) allows it, and the first screen of the admin loads less code.
 * The chunk is loaded one time. After a failed load, opening the screen again tries again.
 *
 * While the code loads, and when it cannot be loaded, the screen has a page heading of its
 * own. So a route change to it sets the document title and moves the focus to the heading, as
 * for every screen: the link that was clicked is gone from the page. The loaded screen then
 * shows its own heading, which takes the focus and sets the title.
 *
 * `card`: a page outside the sidebar frame (setup, an invite, the approval of an app). Its
 * "Loading…" and its error are then one card in the middle of the page, as the page itself.
 */
export function lazyScreen<P extends object>(
  load: () => Promise<ComponentType<P>>,
  options: { card?: boolean } = {},
): ComponentType<P> {
  const frame = (children: ComponentChildren) =>
    options.card ? (
      <div class="center-page">
        <Brand />
        <section class="card card-lg stack" aria-labelledby="page-title">
          {children}
        </section>
      </div>
    ) : (
      <div class="stack">{children}</div>
    );
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  const get = () => {
    pending ??= load().then(
      (component) => {
        loaded = component;
        return component;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      },
    );
    return pending;
  };
  return function LazyScreen(props: P) {
    const [component, setComponent] = useState<ComponentType<P> | null>(() => loaded);
    const [failed, setFailed] = useState(false);
    // The page was opened on this screen: its heading must not take the focus, also not the
    // heading of the loaded screen that replaces the "Loading…" heading.
    const pageLoad = useRef(isFirstRoute());
    // The title of the page before. The loaded screen gets it back before its own heading
    // comes, so a screen that puts the old title back at its end (a report view) has it.
    const titleBefore = useRef(document.title);
    useEffect(() => {
      if (loaded) return;
      let live = true;
      get().then(
        (c) => {
          if (!live) return;
          if (pageLoad.current) resetFirstRoute(true);
          document.title = titleBefore.current;
          setComponent(() => c);
        },
        () => {
          if (live) setFailed(true);
        },
      );
      return () => {
        live = false;
      };
    }, []);
    if (component) return h(component, props);
    if (failed) {
      return frame(
        <>
          <PageHeading title="This screen could not be loaded" />
          <p class="error-text" role="alert">
            This screen could not be loaded. Check the connection, then reload the page.
          </p>
          <p>
            <button type="button" class="button" onClick={() => window.location.reload()}>
              Reload the page
            </button>
          </p>
        </>,
      );
    }
    return frame(
      <>
        <PageHeading title="Loading…" />
        <p class="muted" role="status">
          The screen is loading.
        </p>
      </>,
    );
  };
}
