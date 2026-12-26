import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@nocoo/basalt";
import { isImageContentType } from "@surety/api/lib/attachment-validation";
import type { Attachment } from "@surety/db/schema";

import { apiUrl } from "@/hooks/local-environment";

interface AttachmentPreviewDialogProps {
	attachment: Attachment | null;
	policyId: number;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

export function AttachmentPreviewDialog({
	attachment,
	policyId,
	open,
	onOpenChange,
}: AttachmentPreviewDialogProps) {
	if (!attachment) return null;

	const fileUrl = apiUrl(`/api/policies/${policyId}/attachments/${attachment.id}/file`);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-[90vw] sm:max-w-[90vw] h-[90vh]">
				<DialogHeader>
					<DialogTitle className="truncate">{attachment.filename}</DialogTitle>
				</DialogHeader>
				<div className="flex-1 min-h-0">
					{isImageContentType(attachment.contentType) ? (
						<div className="relative w-full h-full">
							<img
								src={fileUrl}
								alt={attachment.filename}
								className="w-full h-full object-contain rounded-basalt-sm"
							/>
						</div>
					) : (
						<iframe
							src={fileUrl}
							className="w-full h-full rounded-basalt-sm border border-basalt-border"
							title={`Preview: ${attachment.filename}`}
						/>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
