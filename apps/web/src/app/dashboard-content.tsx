import { PageHeader } from "@nocoo/basalt/components/page-header";
import { SectionRule as SectionDivider } from "@nocoo/basalt/components/section-rule";
import {
	AlertCircle,
	ArrowRight,
	Building2,
	CalendarClock,
	CalendarX,
	FileText,
	Layers,
	type LucideIcon,
	PieChart,
	Shield,
	ShieldCheck,
	TrendingUp,
	Users,
	Wallet,
} from "@nocoo/basalt/icons";
import { useMemo } from "react";
import { Link } from "react-router";
import useSWR from "swr";

import { fetchAPI } from "@/api";
import {
	DonutChart,
	HorizontalBarChart,
	InsurerChart,
	MemberCategoryChart,
	StackedTimelineChart,
	StackedValueChart,
} from "@/components/charts";
import { useMe } from "@/hooks/use-me";
import { CHART_COLORS, formatCurrency } from "@/lib/chart-config";
import {
	buildActionItems,
	computeCoverageHealth,
	type CoverageHealth,
} from "@/lib/dashboard-health";
import {
	createStatCards,
	type DashboardData,
	type DashboardStats,
	type StatCardData,
} from "@/lib/dashboard-vm";
import { familySubtitle, greetingForHour } from "@/lib/greeting";
import { getDisplayName } from "@/lib/user";
import { cn } from "@/lib/utils";

const ICON_MAP: Record<StatCardData["iconName"], LucideIcon> = {
	FileText,
	Users,
	TrendingUp,
	Shield,
};

function StatCard({ label, value, iconName, sub, index }: StatCardData & { index: number }) {
	const Icon = ICON_MAP[iconName];
	return (
		<div
			className="min-w-0 rounded-basalt-card bg-basalt-secondary ring-1 ring-basalt-border/80 shadow-basalt-card p-6 animate-fade-up"
			style={{ animationDelay: `${index * 80}ms` }}
		>
			<div className="flex items-center justify-between">
				<span className="text-sm text-basalt-muted-foreground">{label}</span>
				<div className="rounded-basalt-md bg-basalt-background p-2">
					<Icon className="h-4 w-4 text-basalt-primary" strokeWidth={1.5} />
				</div>
			</div>
			<div className="mt-2">
				<span className="text-2xl font-bold font-display tabular-nums">{value}</span>
			</div>
			{sub ? (
				<p className="mt-1 text-xs text-basalt-muted-foreground">{sub}</p>
			) : (
				// Reserve the line so cards stay the same height whether the
				// sub-line is present or not — avoids dancing layout in the
				// 4-up grid when some categories are empty.
				<p className="mt-1 text-xs text-basalt-muted-foreground">&nbsp;</p>
			)}
		</div>
	);
}

/**
 * Family-tone dashboard header — greets the signed-in user by name, and
 * tells them in plain language how many people / policies they're
 * tracking instead of the previous "家庭保障概览" boilerplate.
 *
 * `new Date()` is called inline because the greeting is purely
 * cosmetic — re-renders see the same hour bucket for at least an hour,
 * and there's no SSR / hydration concern (this is a Vite SPA).
 */
function DashboardHeader({ stats }: { stats: DashboardStats }) {
	const { data: user } = useMe();
	const { name } = getDisplayName(user);
	const greeting = greetingForHour(new Date().getHours());
	const subtitle = familySubtitle(stats.memberCount, stats.policyCount);

	return <PageHeader title={`${greeting}，${name}`} description={subtitle} />;
}

export function DashboardContent({ data }: { data: DashboardData }) {
	const statCards = createStatCards(data.stats, data.charts);

	const premiumByCategoryData = useMemo(
		() =>
			data.charts.premiumByCategory.map((item) => ({
				name: item.label,
				value: item.premium,
				count: item.count,
			})),
		[data.charts.premiumByCategory],
	);

	const coverageData = useMemo(
		() =>
			data.charts.coverageByCategory.map((item) => ({
				name: item.label,
				value: item.sumAssured,
			})),
		[data.charts.coverageByCategory],
	);

	const categoryCountData = useMemo(
		() =>
			data.charts.premiumByCategory.map((item) => ({
				name: item.label,
				value: item.count,
			})),
		[data.charts.premiumByCategory],
	);

	const channelData = useMemo(
		() =>
			data.charts.policyByChannel.map((item) => ({
				name: item.name,
				value: item.premium,
				count: item.count,
			})),
		[data.charts.policyByChannel],
	);

	return (
		<div className="space-y-8">
			<DashboardHeader stats={data.stats} />

			<SectionDivider title="家庭概览">
				<div className="grid grid-cols-1 min-w-0 gap-4 sm:grid-cols-2 lg:grid-cols-4">
					{statCards.map((stat, i) => (
						<StatCard key={stat.label} {...stat} index={i} />
					))}
				</div>
			</SectionDivider>

			<SectionDivider title="保障状态">
				<div className="grid grid-cols-1 min-w-0 gap-6 lg:grid-cols-5">
					<div className="min-w-0 lg:col-span-3">
						<CoverageHealthCard
							// Fallback to totalPremium when the backend hasn't yet
							// shipped the protectionPremium/savingsPremium split
							// (rolling deploy: web bundle leads worker by a refresh).
							protectionPremium={data.stats.protectionPremium ?? data.stats.totalPremium}
							savingsPremium={data.stats.savingsPremium ?? 0}
						/>
					</div>
					<div className="min-w-0 lg:col-span-2">
						<ActionItemsCard
							renewal={data.charts.renewalTimeline}
							expiry={data.charts.expiryTimeline}
						/>
					</div>
				</div>
			</SectionDivider>

			<SectionDivider title="分布详情">
				<div className="space-y-6">
					<div className="grid grid-cols-1 min-w-0 gap-6 lg:grid-cols-2">
						<DonutChart data={premiumByCategoryData} title="保费构成" icon={PieChart} />
						<StackedValueChart
							data={data.charts.memberPremiumByCategory.data}
							categories={data.charts.memberPremiumByCategory.categories}
							title="成员保费分布"
							icon={Wallet}
							valueLabel="保费"
						/>
					</div>

					<div className="grid grid-cols-1 min-w-0 gap-6 lg:grid-cols-2">
						<DonutChart data={coverageData} title="保障额度构成" icon={Shield} />
						<StackedValueChart
							data={data.charts.memberCoverageByCategory.data}
							categories={data.charts.memberCoverageByCategory.categories}
							title="成员保障额度"
							icon={Shield}
							valueLabel="保额"
						/>
					</div>

					<div className="grid grid-cols-1 min-w-0 gap-6 lg:grid-cols-2">
						<HorizontalBarChart
							data={categoryCountData}
							title="险种构成"
							icon={Layers}
							color={CHART_COLORS.palette[2] as string}
							formatValue={(v) => `${v}份`}
						/>
						<MemberCategoryChart
							data={data.charts.memberByCategory.data}
							categories={data.charts.memberByCategory.categories}
							title="成员险种分布"
							icon={Layers}
						/>
					</div>

					<div className="grid grid-cols-1 min-w-0 gap-6 lg:grid-cols-2">
						<StackedTimelineChart
							data={data.charts.renewalTimeline.data}
							categories={data.charts.renewalTimeline.categories}
							title="续费时间分布"
							icon={CalendarClock}
							emptyMessage="暂无续费数据"
						/>
						<StackedTimelineChart
							data={data.charts.expiryTimeline.data}
							categories={data.charts.expiryTimeline.categories}
							title="到期时间分布"
							icon={CalendarX}
							emptyMessage="暂无到期数据"
						/>
					</div>

					<div className="grid grid-cols-1 min-w-0 gap-6 lg:grid-cols-2">
						<InsurerChart
							data={data.charts.policyByInsurer}
							title="保险公司分布"
							icon={Building2}
						/>
						<DonutChart data={channelData} title="缴费渠道分布" icon={Wallet} />
					</div>
				</div>
			</SectionDivider>
		</div>
	);
}

/**
 * Health-of-coverage hero card. Pulls /api/settings/annualIncome
 * (lazy, SWR cache 60s) and joins it with the protection-only premium
 * from the dashboard payload, then computeCoverageHealth turns the
 * ratio into a verdict + recommendation.
 *
 * Savings policies (年金险 / 终身寿 / 增额终身寿) are excluded from the
 * numerator so the % reflects risk-coverage spend; they would
 * otherwise inflate the ratio and make a well-insured family look
 * "overspent" simply because they also forced-save through insurance.
 * `savingsPremium` is shown as a secondary note for transparency.
 *
 * Renders a different visual tone per level — green when healthy,
 * warning when under/over, muted when unknown — and points the user
 * at /settings when no income is configured yet.
 */
function CoverageHealthCard({
	protectionPremium,
	savingsPremium,
}: {
	protectionPremium: number;
	savingsPremium: number;
}) {
	// Settings API shape: { value: string | null }
	const { data: incomeSetting } = useSWR<{ value: string | null }>(
		"/api/settings/annualIncome",
		fetchAPI,
		{ revalidateOnFocus: false, dedupingInterval: 60_000 },
	);
	const annualIncome = Number(incomeSetting?.value ?? 0) || 0;
	const health = computeCoverageHealth(protectionPremium, annualIncome);

	return (
		<article
			className={cn(
				"rounded-basalt-card p-6 h-full flex flex-col gap-4",
				levelSurface(health.level),
			)}
		>
			<header className="flex items-center gap-3">
				<div
					className={cn(
						"flex h-10 w-10 items-center justify-center rounded-basalt-md",
						levelIconBg(health.level),
					)}
				>
					<ShieldCheck className={cn("h-5 w-5", levelIconColor(health.level))} strokeWidth={1.5} />
				</div>
				<div>
					<p className="text-basalt-xs text-basalt-muted-foreground/80">家庭保障健康度</p>
					<h2 className="font-display text-lg font-semibold">{health.title}</h2>
				</div>
			</header>

			<p className="text-sm text-basalt-muted-foreground">{health.detail}</p>

			<div className="mt-auto flex flex-wrap items-end justify-between gap-3">
				<div className="flex flex-col">
					<div className="flex items-baseline gap-2">
						<span className="font-display text-3xl font-bold tabular-nums">
							{formatCurrency(protectionPremium)}
						</span>
						<span className="text-xs text-basalt-muted-foreground">/ 年保障型保费</span>
					</div>
					{savingsPremium > 0 && (
						<span className="mt-1 text-xs text-basalt-muted-foreground">
							另含储蓄型 {formatCurrency(savingsPremium)}（未计入占比）
						</span>
					)}
				</div>
				{health.level === "unknown" ? (
					<Link
						to="/settings"
						className="inline-flex items-center gap-1 text-sm text-basalt-primary hover:underline"
					>
						去设置年收入 <ArrowRight className="h-3.5 w-3.5" />
					</Link>
				) : (
					<RatioBar ratio={health.ratio ?? 0} level={health.level} />
				)}
			</div>
		</article>
	);
}

function RatioBar({ ratio, level }: { ratio: number; level: CoverageHealth["level"] }) {
	// Bar caps visually at 25% so the marker keeps room to breathe;
	// recommended band is 5..15%.
	const cap = 0.25;
	const pos = Math.min(ratio / cap, 1) * 100;
	return (
		<div className="w-full max-w-60">
			<div className="relative h-2 rounded-full bg-basalt-muted/60">
				{/* Healthy band overlay 5..15% (= 20..60% of capped 25%) */}
				<div
					aria-hidden="true"
					className="absolute h-full rounded-full bg-basalt-success/30"
					style={{ left: `${(0.05 / cap) * 100}%`, width: `${((0.15 - 0.05) / cap) * 100}%` }}
				/>
				{/* Current marker */}
				<div
					aria-hidden="true"
					className={cn("absolute -top-0.5 h-3 w-1 rounded-full", levelMarker(level))}
					style={{ left: `calc(${pos}% - 2px)` }}
				/>
			</div>
			<div className="mt-1 flex justify-between text-basalt-xs text-basalt-muted-foreground tabular-nums">
				<span>0%</span>
				<span>5%</span>
				<span>15%</span>
				<span>25%+</span>
			</div>
		</div>
	);
}

function levelSurface(level: CoverageHealth["level"]): string {
	switch (level) {
		case "healthy":
			return "border border-basalt-success/20 bg-basalt-success/5";
		case "underinsured":
			return "border border-basalt-warning/30 bg-basalt-warning/5";
		case "overspent":
			return "border border-basalt-warning/30 bg-basalt-warning/5";
		default:
			return "bg-basalt-secondary";
	}
}
function levelIconBg(level: CoverageHealth["level"]): string {
	switch (level) {
		case "healthy":
			return "bg-basalt-success/15";
		case "underinsured":
		case "overspent":
			return "bg-basalt-warning/15";
		default:
			return "bg-basalt-primary/10";
	}
}
function levelIconColor(level: CoverageHealth["level"]): string {
	switch (level) {
		case "healthy":
			return "text-basalt-success";
		case "underinsured":
		case "overspent":
			return "text-basalt-warning";
		default:
			return "text-basalt-primary";
	}
}
function levelMarker(level: CoverageHealth["level"]): string {
	switch (level) {
		case "healthy":
			return "bg-basalt-success";
		case "underinsured":
		case "overspent":
			return "bg-basalt-warning";
		default:
			return "bg-basalt-primary";
	}
}

/**
 * Future-30-days action board. Reads the renewal and expiry timeline
 * already in the dashboard payload (so no extra fetch) and turns the
 * first bucket into one row per category — "重疾险有 3 份保单即将续费"
 * style. Empty state encourages the user to set up policies if there's
 * nothing happening soon.
 */
function ActionItemsCard({
	renewal,
	expiry,
}: {
	renewal: DashboardData["charts"]["renewalTimeline"];
	expiry: DashboardData["charts"]["expiryTimeline"];
}) {
	const items = buildActionItems(renewal, expiry);

	return (
		<article className="rounded-basalt-card bg-basalt-secondary ring-1 ring-basalt-border/80 shadow-basalt-card p-6 h-full">
			<header className="flex items-center gap-3 mb-4">
				<div className="flex h-10 w-10 items-center justify-center rounded-basalt-md bg-basalt-primary/10">
					<CalendarClock className="h-5 w-5 text-basalt-primary" strokeWidth={1.5} />
				</div>
				<div>
					<p className="text-basalt-xs text-basalt-muted-foreground/80">本月</p>
					<h2 className="font-display text-lg font-semibold">行动建议</h2>
				</div>
			</header>

			{items.length === 0 ? (
				<p className="text-sm text-basalt-muted-foreground">
					本月没有保单需要续费或到期，可以喘口气
				</p>
			) : (
				<ul className="space-y-3">
					{items.map((item) => (
						<li key={item.key} className="flex items-start gap-3">
							<div
								className={cn(
									"mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full",
									item.tone === "warning" ? "bg-basalt-warning/20" : "bg-basalt-info/20",
								)}
							>
								<AlertCircle
									className={cn(
										"h-3 w-3",
										item.tone === "warning" ? "text-basalt-warning" : "text-basalt-info",
									)}
								/>
							</div>
							<div className="min-w-0">
								<p className="text-sm font-medium">{item.title}</p>
								<p className="text-xs text-basalt-muted-foreground mt-1">{item.detail}</p>
							</div>
						</li>
					))}
				</ul>
			)}

			<Link
				to="/renewal-calendar"
				className="mt-5 inline-flex items-center gap-1 text-sm text-basalt-primary hover:underline"
			>
				查看续保日历 <ArrowRight className="h-3.5 w-3.5" />
			</Link>
		</article>
	);
}
