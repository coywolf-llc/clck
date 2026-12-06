import { useState } from "preact/hooks";
import type { RegisterSWOptions } from "vite-plugin-pwa/types";

/**
 * A stand-in for `virtual:pwa-register/preact` (vite-plugin-pwa) in the admin tests, which
 * have no service worker. `pwaStub` lets a test play the service worker: it keeps the options
 * of the last `useRegisterSW()`, sets `needRefresh`, and counts `updateServiceWorker()` calls.
 */
export const pwaStub = {
  options: null as RegisterSWOptions | null,
  setNeedRefresh: null as ((value: boolean) => void) | null,
  updates: [] as (boolean | undefined)[],
  reset() {
    this.options = null;
    this.setNeedRefresh = null;
    this.updates = [];
  },
};

export function useRegisterSW(options: RegisterSWOptions = {}) {
  const needRefresh = useState(false);
  const offlineReady = useState(false);
  pwaStub.options = options;
  pwaStub.setNeedRefresh = needRefresh[1];
  return {
    needRefresh,
    offlineReady,
    updateServiceWorker: async (reloadPage?: boolean) => {
      pwaStub.updates.push(reloadPage);
    },
  };
}
