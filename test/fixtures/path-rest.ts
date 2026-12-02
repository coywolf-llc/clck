/**
 * Path passthrough (docs/plan-phase-4.md, section 3, step 5, and Task 3, Q107). The rest is
 * the text after the `/` that ends the slug segment, still encoded as it was sent. The
 * destination of every case is `https://github.com/coywolf`, and the link is `/gh`.
 * test/node/build-url.test.ts runs these cases on `finalUrl()`, and the redirect tests of
 * Task 3 run them through the router. `null` is the not-found behavior.
 */

export const PATH_DESTINATION = "https://github.com/coywolf";

export interface PathRestCase {
  name: string;
  /** The rest of the path. */
  rest: string;
  /** The final URL, or null for the not-found behavior. */
  final: string | null;
}

export const PATH_REST_CASES: PathRestCase[] = [
  { name: "/gh", rest: "", final: "https://github.com/coywolf" },
  { name: "/gh/ (an empty rest)", rest: "", final: "https://github.com/coywolf" },
  { name: "/gh/clck/issues", rest: "clck/issues", final: "https://github.com/coywolf/clck/issues" },
  { name: "/gh/clck/", rest: "clck/", final: "https://github.com/coywolf/clck/" },
  { name: "/gh/a%20b", rest: "a%20b", final: "https://github.com/coywolf/a%20b" },
  {
    name: "/gh/a.b (a dot inside a segment)",
    rest: "a.b",
    final: "https://github.com/coywolf/a.b",
  },
  { name: "/gh//evil.example/x (an empty segment)", rest: "/evil.example/x", final: null },
  { name: "/gh/a//b", rest: "a//b", final: null },
  { name: "/gh// (an empty first segment)", rest: "/", final: null },
  { name: "/gh/a%2fb", rest: "a%2fb", final: null },
  { name: "/gh/a%2Fb", rest: "a%2Fb", final: null },
  { name: "/gh/a%5cb", rest: "a%5cb", final: null },
  { name: "/gh/a%5Cb", rest: "a%5Cb", final: null },
  { name: "/gh/%252e%252e/x (%2e after one decoding)", rest: "%252e%252e/x", final: null },
  { name: "/gh/a%252fb (%2f after one decoding)", rest: "a%252fb", final: null },
  { name: "/gh/a%255cb (%5c after one decoding)", rest: "a%255cb", final: null },
  { name: "/gh/%zz (the decoding fails)", rest: "%zz", final: null },
  { name: "/gh/%e0%a4%a (a broken UTF-8 sequence)", rest: "%e0%a4%a", final: null },
  { name: "a rest of ../x", rest: "../x", final: null },
  { name: "a rest of ./x", rest: "./x", final: null },
  { name: "a rest of a/../b", rest: "a/../b", final: null },
  { name: "a rest of a/..", rest: "a/..", final: null },
  { name: "a rest of %2e%2e/x", rest: "%2e%2e/x", final: null },
  { name: "a rest of %2E/x", rest: "%2E/x", final: null },
  { name: "a rest with a backslash", rest: "a\\b", final: null },
];
