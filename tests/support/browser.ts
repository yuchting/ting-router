import { existsSync } from "node:fs";
import { chromium, type LaunchOptions } from "playwright-core";

const SYSTEM_CHROME = "/usr/bin/google-chrome";

/**
 * TING_TEST_CHROME wins, then the browser revision pinned by playwright-core.
 * The system Chrome is a convenience for local runs; CI must not depend on
 * whatever its image happens to contain.
 */
export function launchOptions(env: Record<string, string | undefined> = process.env, exists: (path: string) => boolean = existsSync): LaunchOptions {
  const pinned = chromium.executablePath();
  const candidates = env.TING_TEST_CHROME ? [env.TING_TEST_CHROME] : env.CI ? [pinned] : [pinned, SYSTEM_CHROME];
  const executablePath = candidates.find((path) => exists(path));
  if (!executablePath) {
    throw new Error(`No test browser at ${candidates.join(" or ")}. Run: npx playwright-core install chromium`);
  }
  return { executablePath, headless: true };
}
