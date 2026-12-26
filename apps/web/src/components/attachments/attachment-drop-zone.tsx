import { FileDropzone, type FileRejection } from "@nocoo/basalt/components/file-dropzone";
import { Progress } from "@nocoo/basalt/components/progress";
import { AlertCircle } from "@nocoo/basalt/icons";
import { ALLOWED_CONTENT_TYPES, MAX_FILE_SIZE } from "@surety/api/lib/attachment-validation";
import { useCallback, useState } from "react";

import { uploadWithProgress } from "@/lib/upload-with-progress";

interface AttachmentDropZoneProps {
	policyId: number;
	onUploadComplete: () => void;
}

function formatAttachmentRejection(rejection: FileRejection): string {
	if (rejection.code === "file-too-large") {
		return `文件过大: ${rejection.file.name}。最大 50MB`;
	}
	return `不支持的文件类型: ${rejection.file.name}。仅支持 PDF、JPG、PNG`;
}

export function AttachmentDropZone({ policyId, onUploadComplete }: AttachmentDropZoneProps) {
	const [uploading, setUploading] = useState(false);
	const [progress, setProgress] = useState(0);
	const [currentFile, setCurrentFile] = useState(0);
	const [totalFiles, setTotalFiles] = useState(0);
	const [error, setError] = useState<string | null>(null);

	const onFilesAccepted = useCallback(
		async (acceptedFiles: File[]) => {
			if (acceptedFiles.length === 0) return;

			// Validate all files upfront
			const allowedTypes: readonly string[] = ALLOWED_CONTENT_TYPES;
			for (const file of acceptedFiles) {
				if (!allowedTypes.includes(file.type)) {
					setError(`不支持的文件类型: ${file.name}。仅支持 PDF、JPG、PNG`);
					return;
				}
				if (file.size > MAX_FILE_SIZE) {
					setError(`文件过大: ${file.name}。最大 50MB`);
					return;
				}
			}

			setUploading(true);
			setProgress(0);
			setError(null);
			setTotalFiles(acceptedFiles.length);

			const errors: string[] = [];

			for (let i = 0; i < acceptedFiles.length; i++) {
				const file = acceptedFiles[i];
				if (!file) continue;
				setCurrentFile(i + 1);
				setProgress(0);

				try {
					const formData = new FormData();
					formData.append("file", file);

					const result = await uploadWithProgress(
						`/api/policies/${policyId}/attachments`,
						formData,
						setProgress,
					);

					if (!result.ok) {
						errors.push(`${file.name}: ${result.error}`);
					}
				} catch (err) {
					errors.push(`${file.name}: ${err instanceof Error ? err.message : "上传失败"}`);
				}
			}

			if (errors.length > 0) {
				setError(errors.join("\n"));
			}

			// Always refresh the list — some files may have succeeded
			onUploadComplete();

			setUploading(false);
			setProgress(0);
			setCurrentFile(0);
			setTotalFiles(0);
		},
		[policyId, onUploadComplete],
	);

	const onFilesRejected = useCallback((rejections: FileRejection[]) => {
		if (rejections.length === 0) return;
		setError(rejections.map(formatAttachmentRejection).join("\n"));
	}, []);

	return (
		<div className="space-y-3">
			{uploading ? (
				<div className="rounded-basalt-md border border-basalt-border bg-basalt-card p-4 space-y-2 text-center">
					<p className="text-sm text-basalt-muted-foreground">
						上传中 ({currentFile}/{totalFiles})...
					</p>
					<Progress value={progress} aria-label="附件上传进度" />
					<p className="text-xs text-basalt-muted-foreground tabular-nums">{progress}%</p>
				</div>
			) : (
				<FileDropzone
					label="上传保单附件"
					description="支持 PDF、JPG、PNG，最大 50MB"
					accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
					multiple
					maxSize={MAX_FILE_SIZE}
					disabled={uploading}
					browseLabel="选择文件"
					dropLabel="松开鼠标上传文件"
					formatRejection={formatAttachmentRejection}
					onFilesAccepted={onFilesAccepted}
					onFilesRejected={onFilesRejected}
				/>
			)}
			{error && (
				<div className="flex items-start gap-2 text-basalt-danger text-sm" role="alert">
					<AlertCircle className="h-4 w-4 shrink-0 mt-1" />
					<span className="whitespace-pre-line">{error}</span>
				</div>
			)}
		</div>
	);
}
