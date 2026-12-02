/**
 * Moves focus after the next render to the first of `ids` that is in the page.
 *
 * After a delete, the row's Delete button is gone: the confirm dialog gives the focus back to
 * it, and the focus falls to the page, so the next Tab starts at the top (WCAG 2.4.3). A screen
 * calls this after the list is read again, with the table of the row first (a named scroll box
 * that takes focus) and the heading of its card (`tabIndex={-1}`) for an empty list.
 */
export function focusSoon(...ids: string[]): void {
  requestAnimationFrame(() => {
    for (const id of ids) {
      const element = document.getElementById(id);
      if (element) {
        element.focus();
        return;
      }
    }
  });
}
