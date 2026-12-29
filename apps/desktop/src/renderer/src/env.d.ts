import type { DesktopBridge } from "@rivnote/contracts";
import "vite/client";

declare global {
  interface Window {
    rivnote: DesktopBridge;
  }
}
