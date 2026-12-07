import { useEffect, useState } from "preact/hooks";

/**
 * The offer of a new build, shared by the "Update" bar (admin/src/pwa/UpdatePrompt.tsx) and the
 * version line of the sidebar (admin/src/components/sidebar.tsx). The bar finds the new build
 * and sets the offer. The sidebar only reads it: there is one check and one compare.
 */
export interface UpdateOffer {
  /** The version of the deployed build (`<meta name="clck-version">` of its shell), or null. */
  version: string | null;
  /** Does what the bar's "Update" does. */
  apply: () => void;
}

let current: UpdateOffer | null = null;
const listeners = new Set<(offer: UpdateOffer | null) => void>();

export function setUpdateOffer(next: UpdateOffer | null): void {
  current = next;
  for (const listener of listeners) listener(next);
}

export function useUpdateOffer(): UpdateOffer | null {
  const [offer, setOffer] = useState<UpdateOffer | null>(current);
  useEffect(() => {
    listeners.add(setOffer);
    setOffer(current);
    return () => {
      listeners.delete(setOffer);
    };
  }, []);
  return offer;
}
