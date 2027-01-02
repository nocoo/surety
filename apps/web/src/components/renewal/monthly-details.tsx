import { Avatar, AvatarFallback, Badge, Button } from "@nocoo/basalt";
import { Link } from "@nocoo/basalt/components/link";
import { ChevronDown, ChevronRight } from "@nocoo/basalt/icons";
import { getCategoryConfig, getNameInitial } from "@surety/api/lib/category-config";
import type { MonthlyRenewal, RenewalItem } from "@surety/api/renewal-calendar";
import { useState } from "react";

import { formatCurrency } from "@/lib/chart-config";
import { BADGE_PROPS_MAP } from "@/lib/constants/policy";
import { cn, getAvatarColor } from "@/lib/utils";

interface MonthlyDetailsProps {
	data: MonthlyRenewal[];
}

function RenewalRow({ item }: { item: RenewalItem }) {
	// Web's verified-contrast avatar palette — every slot is white-on-color
	// safe, so we don't get pale-name + light-bg combinations like the old
	// packages/api MEMBER_AVATAR_COLORS could produce.
	const bgClass = getAvatarColor(item.insuredMemberName);
	const categoryConfig = getCategoryConfig(item.category);

	return (
		<div className="flex items-center gap-3 py-3 pl-10 pr-4 hover:bg-basalt-muted/50 border-b border-basalt-border/50 last:border-0">
			{/* Member Avatar */}
			<Avatar className="size-basalt-6">
				<AvatarFallback className={cn(bgClass, "text-white")}>
					{getNameInitial(item.insuredMemberName)}
				</AvatarFallback>
			</Avatar>

			{/* Main content */}
			<div className="flex-1 min-w-0">
				<div className="flex items-center gap-2">
					<Link href={`/policies/${item.id}`} className="text-sm font-medium truncate text-left">
						{item.productName}
					</Link>
					<Badge {...BADGE_PROPS_MAP[categoryConfig.variant]} className="shrink-0">
						{categoryConfig.label}
					</Badge>
					{item.isSavings && (
						<Badge tone="warning" className="shrink-0">
							储蓄
						</Badge>
					)}
				</div>
				<p className="text-xs text-basalt-muted-foreground mt-1">{item.insuredMemberName}</p>
			</div>

			{/* Amount and date */}
			<div className="text-right shrink-0">
				<p className="text-sm font-semibold">{formatCurrency(item.premium)}</p>
				<p className="text-xs text-basalt-muted-foreground mt-1">{item.nextDueDate}</p>
			</div>
		</div>
	);
}

function MonthSection({ month }: { month: MonthlyRenewal }) {
	const [expanded, setExpanded] = useState(false);
	const isEmpty = month.count === 0;

	return (
		<div className="border-b border-basalt-border last:border-0">
			<div className="p-1">
				<Button
					variant="ghost"
					onClick={() => !isEmpty && setExpanded(!expanded)}
					aria-expanded={!isEmpty ? expanded : undefined}
					className="h-auto w-full shrink flex-wrap justify-between gap-2 whitespace-normal text-left font-normal"
					disabled={isEmpty}
				>
					<div className="flex items-center gap-2">
						{isEmpty ? (
							<div className="h-4 w-4" /> // Spacer for alignment
						) : expanded ? (
							<ChevronDown className="h-4 w-4 text-basalt-muted-foreground" />
						) : (
							<ChevronRight className="h-4 w-4 text-basalt-muted-foreground" />
						)}
						<span className={`font-medium ${isEmpty ? "text-basalt-muted-foreground" : ""}`}>
							{month.monthLabel}
						</span>
						{!isEmpty && (
							<span className="text-xs text-basalt-muted-foreground">({month.count} 次)</span>
						)}
					</div>
					<div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1 text-sm">
						{isEmpty ? (
							<span className="text-basalt-muted-foreground">无续保</span>
						) : (
							<>
								{month.savingsPremium > 0 && (
									<span className="text-basalt-warning">
										储蓄 {formatCurrency(month.savingsPremium)}
									</span>
								)}
								{month.protectionPremium > 0 && (
									<span className="text-basalt-success">
										保障 {formatCurrency(month.protectionPremium)}
									</span>
								)}
								<span className="font-medium">{formatCurrency(month.totalPremium)}</span>
							</>
						)}
					</div>
				</Button>
			</div>
			{expanded && !isEmpty && (
				<div className="bg-basalt-muted/20 border-t border-basalt-border/50">
					{month.items.map((item, idx) => (
						<RenewalRow key={`${item.id}-${item.nextDueDate}-${idx}`} item={item} />
					))}
				</div>
			)}
		</div>
	);
}

export function MonthlyDetails({ data }: MonthlyDetailsProps) {
	if (data.length === 0) {
		return (
			<div className="rounded-basalt-card bg-basalt-secondary ring-1 ring-basalt-border/80 shadow-basalt-card p-6">
				<p className="text-basalt-muted-foreground text-sm text-center">
					未来一年内没有需要续保的保单
				</p>
			</div>
		);
	}

	return (
		<div className="rounded-basalt-card bg-basalt-secondary ring-1 ring-basalt-border/80 shadow-basalt-card overflow-hidden">
			{data.map((month) => (
				<MonthSection key={month.month} month={month} />
			))}
		</div>
	);
}
