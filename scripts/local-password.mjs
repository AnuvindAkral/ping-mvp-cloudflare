import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { spawnSync } from "node:child_process";
import { projectRoot } from "./local-setup.mjs";

try {
  const password = parseEnv(readFileSync(resolve(projectRoot, ".dev.vars"), "utf8")).PING_ADMIN_PASSWORD;
  if (!password) throw new Error("Run npm start once to prepare your local password.");
  if (process.argv.includes("--copy")) {
    if (process.platform !== "darwin") throw new Error("Clipboard copying is available on macOS. Run npm run password to show it in your terminal.");
    const result = spawnSync("pbcopy", { input: password });
    if (result.error || result.status !== 0) throw new Error("Could not copy the password. Open .dev.vars locally to retrieve it.");
    console.log("Admin password copied. Paste it into PING's sign-in form.");
  } else {
    process.stdout.write(password + "\n");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
