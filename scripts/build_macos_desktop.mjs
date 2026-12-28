import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "darwin") {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const output = path.join(root, "dist/native");
  fs.mkdirSync(output, { recursive: true });
  if (spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore" }).status !== 0) {
    console.warn("Skipping optional native desktop helper. No developer tools selected.");
  } else {
    const stage = fs.mkdtempSync(path.join(output, ".build-"));
    try {
      for (const [name, source, extra] of [
        ["macos-desktop", "macos_desktop.m", []],
        ["focused-keyboard", "focused_keyboard.m", ["-framework", "Carbon"]],
      ]) {
        const binary = path.join(stage, name);
        const result = spawnSync("/usr/bin/xcrun", [
          "clang", "-O2", "-fobjc-arc", "-Wall", "-Wextra", "-framework", "AppKit", "-framework",
          "ApplicationServices", ...extra, path.join(root, "native", source), "-o", binary,
        ], { stdio: "inherit" });
        if (result.status !== 0) throw new Error(`macOS ${name} build failed`);
        fs.renameSync(binary, path.join(output, name));
      }
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
}
