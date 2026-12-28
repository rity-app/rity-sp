import "../styles/tokens.css";
import {
  type MountedRityHandle,
  type MountEmbeddedOptions,
  mountEmbeddedApp,
} from "./app.ts";
import type { HostAdapter } from "./host-adapter.ts";
import { VERSION } from "./version.ts";

export type { HostAdapter, MountedRityHandle, MountEmbeddedOptions };
export { VERSION };

export function mountRity(
  target: HTMLElement,
  options: MountEmbeddedOptions,
): MountedRityHandle {
  return mountEmbeddedApp(target, options);
}
