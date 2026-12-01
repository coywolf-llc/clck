import { PageHeading } from "../components/page";

export function NotFound() {
  return (
    <section class="stack">
      <PageHeading title="Page not found" />
      <p>There is no admin page at this address.</p>
      <p>
        <a href="/admin/links">Go to Links</a>
      </p>
    </section>
  );
}
