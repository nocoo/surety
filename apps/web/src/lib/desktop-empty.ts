export interface DesktopStartStep {
	title: string;
	description: string;
	actions: Array<{ label: string; href: string }>;
}

export const DESKTOP_START_STEPS: readonly DesktopStartStep[] = [
	{
		title: "添加家庭成员",
		description: "录入自己、配偶、子女或父母，之后的保单可以关联到对应成员。",
		actions: [{ label: "添加家庭成员", href: "/members" }],
	},
	{
		title: "添加资产与保险公司",
		description: "记录房产、车辆以及承保的保险公司，方便按资产整理保障。",
		actions: [
			{ label: "管理资产", href: "/assets" },
			{ label: "管理保险公司", href: "/insurers" },
		],
	},
	{
		title: "添加第一份保单",
		description: "录入保障、保费和缴费计划，续保日历和保障速查会自动更新。",
		actions: [{ label: "添加保单", href: "/policies" }],
	},
];

export function shouldShowDesktopEmptyState(
	desktop: boolean,
	stats: { memberCount: number; policyCount: number },
): boolean {
	return desktop && stats.memberCount === 0 && stats.policyCount === 0;
}
