import { type ComponentType, h } from "preact";
import { useEffect, useState } from "preact/hooks";

/**
 * A screen whose code is loaded the first time it opens (docs/plan-phase-5.md, Task 12). Vite
 * puts it in its own chunk of /admin/assets/, from the same origin as the page, so the admin
 * CSP (`script-src 'self'`) allows it, and the first screen of the admin loads less code.
 * The chunk is loaded one time. After a failed load, opening the screen again tries again.
 */
export function lazyScreen<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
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
    useEffect(() => {
      if (loaded) return;
      let live = true;
      get().then(
        (c) => {
          if (live) setComponent(() => c);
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
      return (
        <p class="error-text" role="alert">
          This screen could not be loaded. Check the connection, then reload the page.
        </p>
      );
    }
    return <p class="muted">Loading…</p>;
  };
}
