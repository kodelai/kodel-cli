/** @jsxImportSource preact */
import { initTheme } from "@kodel-ai/ui";
import { render } from "preact";
import { Shell } from "./shell.tsx";

initTheme();

const root = document.getElementById("app");
if (root) render(<Shell />, root);
