import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { App } from "./App";
import "./styles.css";

for (const key of ["main-navigation", "sticky-filter"]) {
  const previous = localStorage.getItem(`dock.${key}`);
  if (previous !== null) {
    if (!localStorage.getItem(`rivnote.${key}`)) localStorage.setItem(`rivnote.${key}`, previous);
    localStorage.removeItem(`dock.${key}`);
  }
}

createRoot(document.getElementById("root")!).render(<TooltipProvider delayDuration={350}><App /></TooltipProvider>);
