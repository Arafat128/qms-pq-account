import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/space-grotesk/latin-400.css";
import "@fontsource/space-grotesk/latin-500.css";
import "@fontsource/space-grotesk/latin-600.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-600.css";
import { App } from "./App";
import { DemoApp } from "./demo/DemoApp";
import "./styles.css";

const demo = window.location.pathname.replace(/\/$/, "") === "/demo";

async function boot() {
  if (demo) await import("./demo/demo.css");
  createRoot(document.getElementById("root")!).render(<StrictMode>{demo ? <DemoApp /> : <App />}</StrictMode>);
}

void boot();
