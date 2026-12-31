import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

function targetTriple(): string {
	const override = process.env.TAURI_ENV_TARGET_TRIPLE;
	if (override) return override;
	if (process.platform === "win32")
		return process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
	if (process.platform === "darwin")
		return process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
	if (process.platform === "linux")
		return process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
	throw new Error(`Unsupported desktop platform: ${process.platform}/${process.arch}`);
}

const root = resolve(import.meta.dirname, "..");
const triple = targetTriple();
const outDir = resolve(root, "src-tauri", "binaries");
const outfile = resolve(
	outDir,
	`future-runtime-${triple}${process.platform === "win32" ? ".exe" : ""}`,
);
mkdirSync(outDir, { recursive: true });
console.log(`[desktop] compiling sidecar for ${triple}`);
const build = spawnSync(
	process.execPath,
	["build", resolve(root, "src/main.ts"), "--compile", "--outfile", outfile],
	{ stdio: "inherit" },
);
if (build.status !== 0) process.exit(build.status ?? 1);
console.log(`[desktop] sidecar: ${outfile}`);
