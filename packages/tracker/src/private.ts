import { start } from "./tracker.ts";

start(window, document.currentScript as HTMLScriptElement | null, "private");
