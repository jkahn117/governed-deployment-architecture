import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.js";

import "./styles.css";

// SPA entry: mount the React app into the #root node defined in index.html.
const rootElement = document.getElementById("root");

if (rootElement === null) {
  throw new Error("missing #root mount node in index.html");
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
