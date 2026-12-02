/** Vite loads a file as text with `?raw`. The import tests read the dump fixtures this way. */
declare module "*.sql?raw" {
  const text: string;
  export default text;
}

/** The CSV and Bitly fixtures of the Phase 5 importers. */
declare module "*.csv?raw" {
  const text: string;
  export default text;
}
