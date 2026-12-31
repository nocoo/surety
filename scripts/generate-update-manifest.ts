import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

interface ManifestOptions {
	version: string;
	installer: string;
	signature: string;
	repo: string;
	tag: string;
	notes: string;
	notesFile: string | null;
	legacyInstaller: boolean;
	pubDate: string;
	out: string | null;
}

function usage(): string {
	return [
		"Usage: bun scripts/generate-update-manifest.ts --version <v> --installer <path> --signature <path> [options]",
		"",
		"Required:",
		"  --version <version>      Release version (e.g. 2.3.18)",
		"  --installer <path>       NSIS installer produced by tauri build",
		"  --signature <path>       Updater signature file (.sig)",
		"",
		"Options:",
		"  --repo <owner/repo>      GitHub repository (default: wuwuzhazha/surety)",
		"  --tag <tag>              Git tag (default: desktop-v<version>)",
		"  --notes <text>           Release notes shown by the updater",
		"  --legacy-installer       Accept the pre-rename Surety_<v>_x64-setup.exe name",
		"  --notes-file <path>      Read release notes from a UTF-8 file",
		"  --pub-date <iso>         Override pub_date (default: current UTC time)",
		"  --out <path>             Write JSON atomically to this path (default: stdout)",
	].join("\n");
}

function parseArgs(argv: string[]): ManifestOptions {
	const values = new Map<string, string>();
	for (let index = 0; index < argv.length; index++) {
		const raw = argv[index];
		if (raw === undefined) continue;
		if (raw === "--help" || raw === "-h") {
			console.log(usage());
			process.exit(0);
		}
		if (!raw.startsWith("--")) throw new Error(`Unexpected argument: ${raw}`);
		if (raw === "--legacy-installer") {
			if (values.has(raw)) throw new Error(`Duplicate option: ${raw}`);
			values.set(raw, "true");
			continue;
		}
		const equals = raw.indexOf("=");
		const name = equals >= 0 ? raw.slice(0, equals) : raw;
		let value: string | undefined;
		if (equals >= 0) value = raw.slice(equals + 1);
		else {
			value = argv[index + 1];
			index++;
		}
		if (value === undefined) throw new Error(`Missing value for ${name}`);
		if (values.has(name)) throw new Error(`Duplicate option: ${name}`);
		values.set(name, value);
	}
	const allowed = new Set([
		"--version",
		"--installer",
		"--signature",
		"--repo",
		"--tag",
		"--notes",
		"--notes-file",
		"--legacy-installer",
		"--pub-date",
		"--out",
	]);
	for (const name of values.keys())
		if (!allowed.has(name)) throw new Error(`Unknown option: ${name}`);

	const version = values.get("--version");
	const installer = values.get("--installer");
	const signature = values.get("--signature");
	if (!version || !installer || !signature)
		throw new Error("--version, --installer and --signature are required");
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version))
		throw new Error(`Invalid version: ${version}`);
	if (values.has("--notes") && values.has("--notes-file"))
		throw new Error("Use either --notes or --notes-file, not both");
	const repo = values.get("--repo") ?? "wuwuzhazha/surety";
	if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
		throw new Error(`Invalid repository (expected owner/repo): ${repo}`);
	const tag = values.get("--tag") ?? `desktop-v${version}`;
	if (!/^[A-Za-z0-9._/-]+$/.test(tag) || tag.startsWith("/") || tag.includes(".."))
		throw new Error(`Invalid tag: ${tag}`);
	const legacyInstaller = values.has("--legacy-installer");
	const pubDate = values.get("--pub-date") ?? new Date().toISOString();
	if (Number.isNaN(Date.parse(pubDate))) throw new Error(`Invalid --pub-date: ${pubDate}`);
	const notes = values.get("--notes") ?? `Future ${version}`;
	const notesFileValue = values.get("--notes-file");
	const out = values.get("--out") ?? null;
	return {
		version,
		installer: resolve(installer),
		signature: resolve(signature),
		repo,
		tag,
		notes,
		notesFile: notesFileValue ? resolve(notesFileValue) : null,
		legacyInstaller,
		pubDate: new Date(pubDate).toISOString(),
		out: out ? resolve(out) : null,
	};
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	const installerInfo = await stat(options.installer).catch(() => null);
	if (!installerInfo?.isFile()) throw new Error(`Installer not found: ${options.installer}`);
	const installerName = basename(options.installer);
	const pattern = options.legacyInstaller
		? /^(?:Future|Surety)_([^_]+)_x64-setup\.exe$/
		: /^Future_([^_]+)_x64-setup\.exe$/;
	const match = pattern.exec(installerName);
	if (!match?.[1])
		throw new Error(
			`Unexpected installer filename (expected ${options.legacyInstaller ? "Future|Surety" : "Future"}_<version>_x64-setup.exe): ${installerName}`,
		);
	if (match[1] !== options.version)
		throw new Error(`Installer version ${match[1]} does not match --version ${options.version}`);
	const signatureText = (await Bun.file(options.signature).text()).trim();
	if (!signatureText) throw new Error(`Signature file is empty: ${options.signature}`);
	if (/^(?:<.*>|placeholder|dummy|todo|test-signature)$/i.test(signatureText))
		throw new Error(`Signature file looks like a placeholder: ${options.signature}`);

	let notes = options.notes;
	if (options.notesFile) {
		notes = (await Bun.file(options.notesFile).text()).trim();
		if (!notes) throw new Error("Release notes file is empty");
	} else if (notes.trim().length === 0) {
		throw new Error("Release notes must not be empty");
	}

	const url = `https://github.com/${options.repo}/releases/download/${encodeURIComponent(options.tag)}/${encodeURIComponent(installerName)}`;
	const manifest = {
		version: options.version,
		notes,
		pub_date: options.pubDate,
		platforms: {
			"windows-x86_64": {
				signature: signatureText,
				url,
			},
		},
	};
	const json = `${JSON.stringify(manifest, null, 2)}\n`;
	if (!options.out) {
		process.stdout.write(json);
		return;
	}
	await mkdir(dirname(options.out), { recursive: true });
	const temp = `${options.out}.${randomUUID()}.tmp`;
	try {
		await Bun.write(temp, json);
		await rename(temp, options.out);
	} finally {
		await rm(temp, { force: true }).catch(() => {});
	}
	console.log(`Update manifest written: ${options.out} (${options.version}, ${installerName})`);
}

try {
	await main();
} catch (error) {
	console.error(
		`generate-update-manifest: ${error instanceof Error ? error.message : String(error)}`,
	);
	process.exit(1);
}
