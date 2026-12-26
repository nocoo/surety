import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

import { cn } from "@/lib/utils";

/**
 * Lightweight inline notice for showing import/save/test/push outcomes
 * inside settings panels. Uses semantic color tokens so light/dark mode
 * and future theme changes apply uniformly — replaces duplicated per-instance
 * raw alert color blocks across settings/backy/database panels.
 *
 * For confirm/destructive flows, keep using AlertDialog (Radix) — this is
 * for non-modal status messages only.
 */
const noticeVariants = cva("rounded-basalt-md border p-3 text-sm", {
	variants: {
		variant: {
			info: "border-basalt-info/30 bg-basalt-info/10 text-basalt-info",
			success: "border-basalt-success/30 bg-basalt-success/10 text-basalt-success",
			warning: "border-basalt-warning/30 bg-basalt-warning/10 text-basalt-warning",
			destructive: "border-basalt-danger/30 bg-basalt-danger/10 text-basalt-danger",
		},
	},
	defaultVariants: {
		variant: "info",
	},
});

export interface NoticeProps
	extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof noticeVariants> {}

function Notice({ className, variant, ...props }: NoticeProps) {
	return (
		<div
			role="status"
			data-slot="notice"
			className={cn(noticeVariants({ variant }), className)}
			{...props}
		/>
	);
}

export { Notice, noticeVariants };
