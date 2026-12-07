-- CLCK, added after Phase 6 on the owner's request (2026-12-07): "Share to CLCK" and
-- "Your sites" (docs/spec.md sections 6 and 12).
--
-- The sites of the user on one domain of the install: a link of such a site that is shared to
-- the installed app gets the choice to remove its tracking parameters and to take the site's
-- UTM template. A link of any other site loses its tracking parameters at once. A site covers
-- its subdomains. `host` is lowercase, in its ASCII form, never a hostname of the install.
--
-- `template_id` is a UTM template of the same domain, or NULL ("remove tracking only"). The
-- service sets only a template of the domain (the statement reads it), and every read joins
-- the template on the domain too. Deleting a template sets it to NULL. The index serves the
-- foreign key: a delete of a template finds its sites through it.
--
-- No `created_by`: the API never shows it, and the removal of a user would read the table.
-- At most 50 sites for a domain, counted inside the insert statement.
CREATE TABLE sites (
  domain_id    INTEGER NOT NULL REFERENCES domains (id),
  host         TEXT    NOT NULL,
  template_id  INTEGER REFERENCES utm_templates (id) ON DELETE SET NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (domain_id, host)
) STRICT, WITHOUT ROWID;

CREATE INDEX sites_template ON sites (template_id) WHERE template_id IS NOT NULL;
