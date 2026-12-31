import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Badge,
	Button,
	Separator,
} from "@nocoo/basalt";
import { AlertTriangle, Archive, HardDrive, Loader2 } from "@nocoo/basalt/icons";
import { type ChangeEvent, useEffect, useRef, useState } from "react";

import { Notice } from "@/components/notice";

export const DESKTOP_BACKUP_URL = "/__local/backup";
export const DESKTOP_RESTORE_URL = "/__local/restore";
export const MAX_RESTORE_BYTES = 512 * 1024 * 1024;

export interface RestoreFileLike {
	name: string;
	type: string;
	size: number;
}

export interface DesktopBackupInfo {
	desktop: true;
	version: string;
	dataDir: string;
	databasePath: string;
	attachmentsDir: string;
	backupsDir: string;
	logsDir: string;
	backup: {
		automaticRetention: number;
		manualRetention: number;
		automaticSnapshots: string[];
	};
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export function validateRestoreFile(file: RestoreFileLike): string | null {
	if (file.size <= 0) return "备份文件为空";
	if (file.size > MAX_RESTORE_BYTES)
		return `备份文件过大（最大 ${Math.floor(MAX_RESTORE_BYTES / 1024 / 1024)} MiB）`;
	const looksLikeZip = file.name.toLowerCase().endsWith(".zip") || file.type === "application/zip";
	if (!looksLikeZip) return "请选择 .zip 格式的完整备份文件";
	return null;
}

export interface RestoreUploadResult {
	message: string;
}

interface RestoreResponsePayload {
	ok?: unknown;
	message?: unknown;
	error?: unknown;
}

export async function uploadRestoreBackup(
	file: File,
	fetcher: Fetcher = globalThis.fetch.bind(globalThis),
): Promise<RestoreUploadResult> {
	const response = await fetcher(DESKTOP_RESTORE_URL, {
		method: "POST",
		headers: { "content-type": "application/zip" },
		body: file,
	});
	let payload: RestoreResponsePayload | null = null;
	try {
		const parsed: unknown = await response.json();
		if (parsed && typeof parsed === "object") payload = parsed as RestoreResponsePayload;
	} catch {
		payload = null;
	}
	if (!response.ok) {
		if (response.status === 404 || response.status === 405)
			throw new Error("当前版本不支持从备份恢复");
		const errorPayload = payload as RestoreResponsePayload | null;
		const message = typeof errorPayload?.error === "string" ? errorPayload.error : null;
		throw new Error(message ?? `HTTP ${response.status}`);
	}
	const successPayload = payload as RestoreResponsePayload | null;
	if (successPayload?.ok !== true) throw new Error("恢复响应无效");
	return {
		message:
			typeof successPayload.message === "string" && successPayload.message.length > 0
				? successPayload.message
				: "备份已验证，正在恢复并重启，请稍候…",
	};
}

function asString(value: unknown): string {
	if (typeof value !== "string" || value.length === 0)
		throw new Error("Invalid desktop info response");
	return value;
}

function asRetention(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export async function fetchDesktopBackupInfo(
	fetcher: Fetcher,
	signal?: AbortSignal,
): Promise<DesktopBackupInfo> {
	const response = await fetcher("/__local/info", signal ? { signal } : undefined);
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const payload = (await response.json()) as {
		desktop?: unknown;
		version?: unknown;
		dataDir?: unknown;
		databasePath?: unknown;
		attachmentsDir?: unknown;
		backupsDir?: unknown;
		logsDir?: unknown;
		backup?: {
			automaticRetention?: unknown;
			manualRetention?: unknown;
			automaticSnapshots?: unknown;
		};
	};
	if (
		payload.desktop !== true ||
		!payload.backup ||
		!Array.isArray(payload.backup.automaticSnapshots)
	)
		throw new Error("Invalid desktop info response");
	return {
		desktop: true,
		version: asString(payload.version),
		dataDir: asString(payload.dataDir),
		databasePath: asString(payload.databasePath),
		attachmentsDir: asString(payload.attachmentsDir),
		backupsDir: asString(payload.backupsDir),
		logsDir: asString(payload.logsDir),
		backup: {
			automaticRetention: asRetention(payload.backup.automaticRetention, 7),
			manualRetention: asRetention(payload.backup.manualRetention, 5),
			automaticSnapshots: payload.backup.automaticSnapshots.filter(
				(name): name is string => typeof name === "string",
			),
		},
	};
}

function PathRow({ label, value }: { label: string; value: string }) {
	return (
		<div className="min-w-0 space-y-1">
			<p className="text-xs font-medium text-basalt-muted-foreground">{label}</p>
			<p className="break-all font-mono text-xs leading-relaxed" title={value}>
				{value}
			</p>
		</div>
	);
}

export function DesktopBackupSettings() {
	const [info, setInfo] = useState<DesktopBackupInfo | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(false);
	const [restoreFile, setRestoreFile] = useState<File | null>(null);
	const [restoreDialogOpen, setRestoreDialogOpen] = useState(false);
	const [restoreError, setRestoreError] = useState<string | null>(null);
	const [restoreMessage, setRestoreMessage] = useState<string | null>(null);
	const [restoreState, setRestoreState] = useState<"idle" | "uploading" | "restarting">("idle");
	const restoreInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		const controller = new AbortController();
		let active = true;
		setLoading(true);
		setError(false);
		fetchDesktopBackupInfo(globalThis.fetch.bind(globalThis), controller.signal)
			.then((next) => {
				if (active) setInfo(next);
			})
			.catch((cause: unknown) => {
				if (!active || (cause instanceof DOMException && cause.name === "AbortError")) return;
				setError(true);
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
			controller.abort();
		};
	}, []);

	const handleRestoreFileChange = (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (!file) return;
		setRestoreError(null);
		setRestoreMessage(null);
		const validationError = validateRestoreFile(file);
		if (validationError) {
			setRestoreError(validationError);
			return;
		}
		setRestoreFile(file);
		setRestoreDialogOpen(true);
	};

	const handleRestoreConfirm = async () => {
		const file = restoreFile;
		if (!file || restoreState !== "idle") return;
		setRestoreDialogOpen(false);
		setRestoreFile(null);
		setRestoreError(null);
		setRestoreMessage(null);
		setRestoreState("uploading");
		try {
			const result = await uploadRestoreBackup(file);
			setRestoreMessage(result.message);
			setRestoreState("restarting");
		} catch (cause: unknown) {
			const raw = cause instanceof Error ? cause.message : "未知错误";
			const message =
				raw === "Failed to fetch" || raw.includes("NetworkError") ? "网络错误，请重试" : raw;
			setRestoreError(`恢复失败：${message}`);
			setRestoreState("idle");
		}
	};

	const restoreBusy = restoreState !== "idle";

	return (
		<div className="rounded-basalt-card bg-basalt-secondary ring-1 ring-basalt-border/80 shadow-basalt-card p-6">
			<div className="flex items-center gap-3 mb-4">
				<div className="flex h-10 w-10 items-center justify-center rounded-basalt-md bg-basalt-success/10">
					<HardDrive className="h-5 w-5 text-basalt-success" strokeWidth={1.5} />
				</div>
				<div>
					<h2 className="font-semibold">本地数据与备份</h2>
					<p className="text-sm text-basalt-muted-foreground">桌面版专有 · 数据仅保存在本机</p>
				</div>
			</div>
			<Separator className="mb-4" />

			{loading && (
				<div className="flex items-center gap-2 text-sm text-basalt-muted-foreground" role="status">
					<Loader2 className="h-4 w-4 animate-spin" />
					正在读取本地数据信息…
				</div>
			)}

			{!loading && error && (
				<Notice variant="destructive" className="flex items-start gap-2">
					<AlertTriangle className="h-4 w-4 shrink-0 mt-1" />
					<p>无法读取本地数据信息，请确认正在使用最新版 Future 桌面程序。</p>
				</Notice>
			)}

			{!loading && !error && info && (
				<div className="space-y-4">
					<div className="flex items-center justify-between gap-4 text-sm">
						<span className="text-basalt-muted-foreground">应用版本</span>
						<span className="font-medium">Future v{info.version}</span>
					</div>

					<div className="space-y-3 rounded-basalt-md border bg-basalt-muted/40 p-3">
						<PathRow label="数据目录" value={info.dataDir} />
						<PathRow label="备份目录" value={info.backupsDir} />
						<PathRow label="日志目录" value={info.logsDir} />
					</div>

					<div className="space-y-2">
						<div className="flex items-center justify-between gap-4">
							<h3 className="text-sm font-medium">自动数据库快照</h3>
							<Badge tone="neutral">
								{info.backup.automaticSnapshots.length} / {info.backup.automaticRetention}
							</Badge>
						</div>
						<p className="text-xs text-basalt-muted-foreground">
							每天首次启动自动生成一份 SQLite 快照，最多保留 {info.backup.automaticRetention} 份。
						</p>
						{info.backup.automaticSnapshots.length > 0 ? (
							<ul className="grid gap-1 text-xs">
								{info.backup.automaticSnapshots.map((name) => (
									<li
										key={name}
										className="truncate font-mono text-basalt-muted-foreground"
										title={name}
									>
										{name}
									</li>
								))}
							</ul>
						) : (
							<p className="text-xs text-basalt-muted-foreground">尚无自动快照</p>
						)}
					</div>

					<Separator />

					<div className="space-y-2">
						<p className="text-sm text-basalt-muted-foreground">
							完整备份包含数据库快照与全部附件，可用于下载或从备份恢复。下载文件会保存到默认下载目录，并同时留在备份目录（最多保留最近{" "}
							{info.backup.manualRetention} 份手动备份）。
						</p>
						<div className="flex flex-wrap items-center gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={restoreBusy}
								onClick={() => {
									window.location.href = DESKTOP_BACKUP_URL;
								}}
							>
								<Archive className="mr-2 h-4 w-4" />
								下载完整备份
							</Button>
							<input
								ref={restoreInputRef}
								type="file"
								accept=".zip,application/zip"
								className="hidden"
								onChange={handleRestoreFileChange}
							/>
							<Button
								variant="outline"
								size="sm"
								disabled={restoreBusy}
								onClick={() => restoreInputRef.current?.click()}
							>
								{restoreBusy ? (
									<Loader2 className="mr-2 h-4 w-4 animate-spin" />
								) : (
									<Archive className="mr-2 h-4 w-4" />
								)}
								{restoreState === "uploading"
									? "正在校验备份…"
									: restoreState === "restarting"
										? "正在恢复…"
										: "从备份恢复…"}
							</Button>
						</div>
						<p className="text-xs text-basalt-muted-foreground">
							从备份恢复会替换当前数据库与全部附件。恢复前当前数据会保存在备份目录的{" "}
							<code>pre-restore-*</code> 文件夹中；确认后应用会自动重启。
						</p>
						{restoreError && (
							<Notice variant="destructive" className="flex items-start gap-2">
								<AlertTriangle className="h-4 w-4 shrink-0 mt-1" />
								<p>{restoreError}</p>
							</Notice>
						)}
						{restoreMessage && (
							<Notice variant="success">
								<p>{restoreMessage}</p>
							</Notice>
						)}
					</div>
				</div>
			)}

			<AlertDialog
				open={restoreDialogOpen}
				onOpenChange={(open) => {
					setRestoreDialogOpen(open);
					if (!open) setRestoreFile(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>确认从备份恢复？</AlertDialogTitle>
						<AlertDialogDescription>
							此操作将用所选备份
							<span className="font-semibold text-basalt-foreground">替换当前数据库与全部附件</span>
							。当前数据会先保存在备份目录的 <code>pre-restore-*</code>{" "}
							文件夹中，恢复完成后应用会自动重启。
						</AlertDialogDescription>
					</AlertDialogHeader>
					{restoreFile && (
						<div className="rounded-basalt-md border bg-basalt-muted/50 p-3 text-sm">
							<p className="break-all font-medium">{restoreFile.name}</p>
							<p className="mt-1 text-xs text-basalt-muted-foreground">
								{(restoreFile.size / 1024 / 1024).toFixed(1)} MiB
							</p>
						</div>
					)}
					<AlertDialogFooter>
						<AlertDialogCancel disabled={restoreBusy}>取消</AlertDialogCancel>
						<AlertDialogAction disabled={restoreBusy} onClick={() => void handleRestoreConfirm()}>
							{restoreState === "uploading" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
							确认恢复
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
