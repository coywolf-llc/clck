import "./styles/base.css";
import "./styles/tokens.css";
import "./styles/layout.css";
import "./styles/components.css";
import "./styles/print.css";
import "@fontsource-variable/inter";
import "@fontsource-variable/space-grotesk";
import { render } from "preact";
import { App } from "./app";

const root = document.getElementById("app");
if (root) render(<App />, root);
