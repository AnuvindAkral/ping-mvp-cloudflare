import { spawn } from "node:child_process";
import { cfBin, projectRoot, setupLocal } from "./local-setup.mjs";

try {
  setupLocal();
  console.log("Open http://127.0.0.1:8787/admin. Keep this terminal open while using PING.");
  const child = spawn(process.execPath, [cfBin, "dev", "--mode", "development", "--", "--host", "127.0.0.1", "--port", "8787", "--strictPort"], {
    cwd: projectRoot,
    stdio: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
  child.on("exit", (code) => { process.exitCode = code || 0; });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
