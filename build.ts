import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "bun";
function rewriteRelativeSpecifiers(source: string, ext: ".js" | ".cjs"): string {
  return source.replace(/from "(\.[^"]+)"/g, (_, spec: string) =>
    spec.endsWith(".js") || spec.endsWith(".cjs")
      ? `from "${spec}"`
      : `from "${spec}${ext}"`,
  );
}
async function main() {
  console.log("Building imagepressor with Bun...");
  rmSync("dist", { recursive: true, force: true });
  const esmResult = await build({
    entrypoints: ["src/index.ts"],
    outdir: "dist",
    format: "esm",
    naming: "index.js",
    target: "browser",
    minify: true,
    sourcemap: "linked",
  });
  if (!esmResult.success) {
    console.error("ESM build failed:", esmResult.logs);
    process.exitCode = 1;
    return;
  }
  const cjsResult = await build({
    entrypoints: ["src/index.ts"],
    outdir: "dist",
    format: "cjs",
    naming: "index.cjs",
    target: "browser",
    minify: true,
    sourcemap: "linked",
  });
  if (!cjsResult.success) {
    console.error("CJS build failed:", cjsResult.logs);
    process.exitCode = 1;
    return;
  }
  const tscProc = Bun.spawn(["bun", "x", "tsc", "-p", "tsconfig.build.json"], {
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await tscProc.exited;
  if (code !== 0) {
    console.error("Declaration generation failed:", code);
    process.exitCode = code;
    return;
  }
  for (const file of readdirSync("dist")) {
    if (!file.endsWith(".d.ts")) continue;
    const dtsPath = join("dist", file);
    const content = readFileSync(dtsPath, "utf8");
    writeFileSync(dtsPath, rewriteRelativeSpecifiers(content, ".js"), "utf8");
    const dctsPath = join("dist", file.replace(/\.d\.ts$/, ".d.cts"));
    const dctsContent = rewriteRelativeSpecifiers(content, ".cjs").replace(
      /\/\/# sourceMappingURL=.*$/m,
      "",
    );
    writeFileSync(dctsPath, dctsContent, "utf8");
  }
  console.log("✓ Successfully built imagepressor!");
}
main().catch((error) => {
  console.error("Build failed:", error);
  process.exitCode = 1;
});
