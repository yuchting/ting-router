// Fails early, with versions in the log, when a tool needed by the runtime tests is unusable.
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { launchOptions } from "./browser.ts";

const options = launchOptions();
const browser = await chromium.launch(options);
console.log(`node ${process.version}`);
console.log(`browser ${browser.version()} at ${options.executablePath}`);
await browser.close();
console.log(execFileSync("openssl", ["version"], { encoding: "utf8" }).trim());
