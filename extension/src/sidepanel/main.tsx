import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ProfileEditor } from "./ProfileEditor";
import { App } from "./App";

const container = document.getElementById("root");
if (!container) {
  throw new Error("Side panel root element is missing");
}

createRoot(container).render(
  <StrictMode>
    {location.pathname === "/options.html" ? <ProfileEditor /> : <App />}
  </StrictMode>,
);
