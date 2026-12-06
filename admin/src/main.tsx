import "./styles/base.css";
import "./styles/tokens.css";
import "./styles/layout.css";
import "./styles/components.css";
import "./styles/print.css";
import "@fontsource-variable/inter";
import "@fontsource-variable/space-grotesk";
import { render } from "preact";
import { App } from "./app";
import { captureInstallPrompt } from "./pwa/install";

// The browser can send its install event early: listen before the first render.
captureInstallPrompt();

const root = document.getElementById("app");
if (root) render(<App />, root);
