import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/space-grotesk/latin-400.css";
import "@fontsource/space-grotesk/latin-500.css";
import "@fontsource/space-grotesk/latin-600.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-600.css";
import { App } from "./App";
import "./styles.css";

// The local demo is omitted from the public build. Build it with VITE_ENABLE_DEMO=1.
const demo = import.meta.env.VITE_ENABLE_DEMO === "1";

async function boot() {
  const root = createRoot(document.getElementById("root")!);
  if (demo) {
    const [{ DemoApp }] = await Promise.all([import("./demo/DemoApp"), import("./demo/demo.css")]);
    root.render(<StrictMode><DemoApp /></StrictMode>);
    return;
  }
  root.render(<StrictMode><App /></StrictMode>);
}

void boot();
