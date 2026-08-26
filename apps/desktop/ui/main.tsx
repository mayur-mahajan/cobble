/** UI entrypoint. */
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { installChromeSuppression } from "./lib/chrome.ts";

installChromeSuppression();

const el = document.getElementById("root");
if (!el) throw new Error("missing #root");
createRoot(el).render(<App />);
