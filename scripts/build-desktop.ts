import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const tauriArgs = process.argv.slice(2);

function run(cwd: string, args: string[]): void {
	console.log(`[desktop] (${cwd}) bun ${args.join(" ")}`);
	const result = spawnSync(process.execPath, ["run", ...args], { cwd, stdio: "inherit" });
	if (result.status !== 0) process.exit(result.status ?? 1);
}

run(resolve(root, "apps/web"), ["build"]);
run(resolve(root, "apps/desktop"), ["build:runtime"]);
run(resolve(root, "apps/desktop"), ["tauri", "build", ...tauriArgs]);
