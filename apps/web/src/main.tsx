import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { CaseEditor } from "./CaseEditor";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <CaseEditor />
  </StrictMode>,
);
