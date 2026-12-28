import { startBootstrap } from "./app.ts";

if (typeof document !== "undefined" && document.getElementById("app")) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startBootstrap);
  } else {
    startBootstrap();
  }
}
