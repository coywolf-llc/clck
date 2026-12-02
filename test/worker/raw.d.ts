/** Vite loads a file as text with `?raw`. The import tests read the dump fixtures this way. */
declare module "*.sql?raw" {
  const text: string;
  export default text;
}
