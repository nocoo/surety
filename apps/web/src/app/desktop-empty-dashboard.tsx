import { Button } from "@nocoo/basalt";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { ArrowRight, Building2, FileText, ShieldCheck, Users } from "@nocoo/basalt/icons";
import { useNavigate } from "react-router";

import { useMe } from "@/hooks/use-me";
import { DESKTOP_START_STEPS, type DesktopStartStep } from "@/lib/desktop-empty";
import { greetingForHour } from "@/lib/greeting";
import { getDisplayName } from "@/lib/user";

const STEP_ICONS = [Users, Building2, FileText] as const;

function StartStep({ step, index }: { step: DesktopStartStep; index: number }) {
	const navigate = useNavigate();
	const Icon = STEP_ICONS[index] ?? FileText;

	return (
		<li className="flex flex-col rounded-basalt-card bg-basalt-background/60 p-5 ring-1 ring-basalt-border/70">
			<div className="flex items-center gap-3">
				<span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-basalt-primary/10 text-sm font-semibold text-basalt-primary">
					{index + 1}
				</span>
				<Icon className="h-5 w-5 text-basalt-primary" strokeWidth={1.5} aria-hidden="true" />
				<h3 className="font-display text-base font-semibold">{step.title}</h3>
			</div>
			<p className="mt-3 flex-1 text-sm leading-relaxed text-basalt-muted-foreground">
				{step.description}
			</p>
			<div className="mt-4 flex flex-wrap gap-2">
				{step.actions.map((action, actionIndex) => (
					<Button
						key={action.href}
						variant={actionIndex === 0 ? "default" : "outline"}
						size="sm"
						onClick={() => navigate(action.href)}
					>
						{action.label}
						<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
					</Button>
				))}
			</div>
		</li>
	);
}

export function DesktopEmptyDashboard() {
	const { data: user } = useMe();
	const { name } = getDisplayName(user);
	const greeting = greetingForHour(new Date().getHours());
	const navigate = useNavigate();

	return (
		<div className="space-y-8">
			<PageHeader
				title={`${greeting}，${name}`}
				description="你的本地资料库还是空的。所有数据只保存在这台电脑上，按下面三步开始整理家庭保障。"
			/>

			<section
				aria-labelledby="desktop-start-title"
				className="rounded-basalt-card bg-basalt-secondary p-6 shadow-basalt-card ring-1 ring-basalt-border/80 sm:p-8"
			>
				<div className="flex items-start gap-4">
					<div
						aria-hidden="true"
						className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-basalt-primary/15 to-basalt-primary/5"
					>
						<ShieldCheck className="h-6 w-6 text-basalt-primary" strokeWidth={1.5} />
					</div>
					<div>
						<h2 id="desktop-start-title" className="font-display text-xl font-semibold">
							三步开始使用 Future
						</h2>
						<p className="mt-1 max-w-2xl text-sm text-basalt-muted-foreground">
							这是属于你的空白本地资料库。数据只保存在本机；也可以随时在 “系统设置 →
							本地数据与备份”中下载完整备份或从已有备份恢复。
						</p>
					</div>
				</div>

				<ol className="mt-6 grid gap-4 lg:grid-cols-3">
					{DESKTOP_START_STEPS.map((step, index) => (
						<StartStep key={step.title} step={step} index={index} />
					))}
				</ol>

				<div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-basalt-border/60 pt-4 text-xs text-basalt-muted-foreground">
					<span>已有备份？</span>
					<Button variant="ghost" size="sm" onClick={() => navigate("/settings")}>
						前往设置从备份恢复
						<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
					</Button>
				</div>
			</section>
		</div>
	);
}
