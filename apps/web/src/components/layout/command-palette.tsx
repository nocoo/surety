import {
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandItemMeta,
	CommandList,
	CommandPalette,
} from "@nocoo/basalt/components/command-palette";
import { Kbd } from "@nocoo/basalt/components/kbd";
import {
	Building2,
	CalendarClock,
	FileText,
	Hospital,
	Landmark,
	LayoutDashboard,
	type LucideIcon,
	Plus,
	Settings,
	ShieldCheck,
	Stethoscope,
	UserRound,
	Users,
} from "@nocoo/basalt/icons";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import { useNavigate } from "react-router";
import useSWR from "swr";

import { fetchAPI } from "@/api";

/**
 * Cmd+K / Ctrl+K command palette backed by Basalt's CommandPalette primitive.
 *
 * Command sources:
 * - Static navigation (every sidebar entry as a "Go to …" command).
 * - Static "新增 …" actions for the four CRUD targets (saves a click
 *   over navigating then hunting for the page header button).
 * - Live data fetched lazily *only when the palette opens* — policies,
 *   members, hospitals, doctors — so the first-render cost is zero.
 *   SWR caches each list for 60s; reopening within a minute is instant.
 */
const CommandPaletteOpenContext = createContext<(() => void) | null>(null);

export function useOpenCommandPalette(): () => void {
	const open = useContext(CommandPaletteOpenContext);
	if (!open) {
		throw new Error("useOpenCommandPalette must be used within CommandPalette");
	}
	return open;
}

export function CommandPaletteProvider({ children }: { children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const openPalette = useCallback(() => setOpen(true), []);

	useEffect(() => {
		function onKeyDown(e: KeyboardEvent) {
			const isMeta = e.metaKey || e.ctrlKey;
			if (isMeta && e.key.toLowerCase() === "k") {
				e.preventDefault();
				setOpen((v) => !v);
			}
		}
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	return (
		<CommandPaletteOpenContext.Provider value={openPalette}>
			{children}
			<CommandPalette open={open} onOpenChange={setOpen} shouldFilter={false}>
				<PaletteContent onClose={() => setOpen(false)} active={open} />
			</CommandPalette>
		</CommandPaletteOpenContext.Provider>
	);
}

interface PaletteCommand {
	id: string;
	/** First line — the searchable text the user is typing toward. */
	label: string;
	/** Optional second line for disambiguation, e.g. "保单 · 张伟". */
	hint?: string;
	/** Group header inserted before the first command of a new section. */
	group: string;
	icon: LucideIcon;
	perform: (nav: ReturnType<typeof useNavigate>) => void;
}

interface PolicyLite {
	id: number;
	productName: string;
	insuredName: string;
	insurerName: string;
}
interface MemberLite {
	id: number;
	name: string;
	relation?: string;
}
interface HospitalLite {
	id: number;
	name: string;
}
interface DoctorLite {
	id: number;
	name: string;
	hospitalName?: string | null;
}

function PaletteContent({ onClose, active }: { onClose: () => void; active: boolean }) {
	const navigate = useNavigate();
	const [query, setQuery] = useState("");

	// Reset query every time the palette opens.
	useEffect(() => {
		if (active) {
			setQuery("");
		}
	}, [active]);

	// Lazy fetches — `active && true` is the key, so SWR only fires when
	// the palette is open. dedupingInterval keeps reopens within 60s
	// instant.
	const swrCfg = { revalidateOnFocus: false, dedupingInterval: 60_000 };
	const { data: policies } = useSWR<PolicyLite[]>(
		active ? "/api/policies" : null,
		fetchAPI,
		swrCfg,
	);
	const { data: members } = useSWR<MemberLite[]>(active ? "/api/members" : null, fetchAPI, swrCfg);
	const { data: hospitals } = useSWR<HospitalLite[]>(
		active ? "/api/hospitals" : null,
		fetchAPI,
		swrCfg,
	);
	const { data: doctors } = useSWR<DoctorLite[]>(active ? "/api/doctors" : null, fetchAPI, swrCfg);

	const allCommands: PaletteCommand[] = useMemo(() => {
		return [
			...NAV_COMMANDS,
			...NEW_ACTIONS,
			...(policies ?? []).map((p): PaletteCommand => ({
				id: `policy-${p.id}`,
				label: p.productName,
				hint: `保单 · ${p.insuredName} · ${p.insurerName}`,
				group: "保单",
				icon: FileText,
				perform: (nav) => nav(`/policies/${p.id}`),
			})),
			...(members ?? []).map((m): PaletteCommand => ({
				id: `member-${m.id}`,
				label: m.name,
				hint: m.relation ? `家庭成员 · ${m.relation}` : "家庭成员",
				group: "家庭成员",
				icon: UserRound,
				perform: (nav) => nav(`/coverage-lookup?member=${m.id}`),
			})),
			...(hospitals ?? []).map((h): PaletteCommand => ({
				id: `hospital-${h.id}`,
				label: h.name,
				hint: "医院",
				group: "医院",
				icon: Hospital,
				perform: (nav) => nav(`/hospitals`),
			})),
			...(doctors ?? []).map((d): PaletteCommand => ({
				id: `doctor-${d.id}`,
				label: d.name,
				hint: d.hospitalName ? `医生 · ${d.hospitalName}` : "医生",
				group: "医生",
				icon: Stethoscope,
				perform: (nav) => nav(`/doctors`),
			})),
		];
	}, [policies, members, hospitals, doctors]);

	const filtered = useMemo(() => filterCommands(allCommands, query), [allCommands, query]);

	const grouped = useMemo(() => {
		const groups: Array<{ name: string; items: PaletteCommand[] }> = [];
		for (const cmd of filtered) {
			const last = groups[groups.length - 1];
			if (last && last.name === cmd.group) {
				last.items.push(cmd);
			} else {
				groups.push({ name: cmd.group, items: [cmd] });
			}
		}
		return groups;
	}, [filtered]);

	function fire(cmd: PaletteCommand) {
		cmd.perform(navigate);
		onClose();
	}

	return (
		<>
			<CommandInput
				value={query}
				onValueChange={setQuery}
				placeholder="搜索保单 / 成员 / 医院 / 医生，或输入命令…"
				trailing={<Kbd className="hidden sm:inline-flex">Esc</Kbd>}
			/>
			<CommandList label="命令列表">
				{grouped.length === 0 ? (
					<CommandEmpty>没有匹配的结果</CommandEmpty>
				) : (
					grouped.map((group) => (
						<CommandGroup key={group.name} heading={group.name}>
							{group.items.map((cmd) => (
								<CommandItem key={cmd.id} value={cmd.id} onSelect={() => fire(cmd)}>
									<cmd.icon
										className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground"
										strokeWidth={1.5}
									/>
									<span className="truncate">{cmd.label}</span>
									{cmd.hint && <CommandItemMeta className="ml-auto">{cmd.hint}</CommandItemMeta>}
								</CommandItem>
							))}
						</CommandGroup>
					))
				)}
			</CommandList>
		</>
	);
}

/**
 * Case-insensitive substring filter over label + hint + group. Order
 * preserved (already grouped semantically). Exported for tests so the
 * matching behavior — including substring-anywhere, hint matches, and
 * empty-query passthrough — is pinned down without spinning up React.
 */
export function filterCommands(commands: PaletteCommand[], rawQuery: string): PaletteCommand[] {
	const q = rawQuery.trim().toLowerCase();
	if (!q) return commands;
	return commands.filter((c) => {
		const hay = `${c.label} ${c.hint ?? ""} ${c.group}`.toLowerCase();
		return hay.includes(q);
	});
}

const NAV_COMMANDS: PaletteCommand[] = [
	{
		id: "nav-dashboard",
		label: "去仪表盘",
		group: "导航",
		icon: LayoutDashboard,
		perform: (n) => n("/"),
	},
	{
		id: "nav-coverage",
		label: "去保障速查",
		group: "导航",
		icon: ShieldCheck,
		perform: (n) => n("/coverage-lookup"),
	},
	{
		id: "nav-calendar",
		label: "去续保日历",
		group: "导航",
		icon: CalendarClock,
		perform: (n) => n("/renewal-calendar"),
	},
	{
		id: "nav-policies",
		label: "去保单管理",
		group: "导航",
		icon: FileText,
		perform: (n) => n("/policies"),
	},
	{
		id: "nav-members",
		label: "去家庭成员",
		group: "导航",
		icon: Users,
		perform: (n) => n("/members"),
	},
	{
		id: "nav-insurers",
		label: "去保险公司",
		group: "导航",
		icon: Landmark,
		perform: (n) => n("/insurers"),
	},
	{
		id: "nav-assets",
		label: "去资产管理",
		group: "导航",
		icon: Building2,
		perform: (n) => n("/assets"),
	},
	{
		id: "nav-visits",
		label: "去就诊记录",
		group: "导航",
		icon: Stethoscope,
		perform: (n) => n("/medical-visits"),
	},
	{
		id: "nav-hospitals",
		label: "去医院管理",
		group: "导航",
		icon: Hospital,
		perform: (n) => n("/hospitals"),
	},
	{
		id: "nav-doctors",
		label: "去医生管理",
		group: "导航",
		icon: UserRound,
		perform: (n) => n("/doctors"),
	},
	{
		id: "nav-settings",
		label: "去系统设置",
		group: "导航",
		icon: Settings,
		perform: (n) => n("/settings"),
	},
];

const NEW_ACTIONS: PaletteCommand[] = [
	// The new-* routes are hash-flags that the destination page reads on
	// mount to auto-open its create sheet — cheaper than threading a
	// global event bus across the app.
	{
		id: "new-policy",
		label: "新增保单",
		hint: "Plus · Policy",
		group: "快捷操作",
		icon: Plus,
		perform: (n) => n("/policies?new=1"),
	},
	{
		id: "new-member",
		label: "新增家庭成员",
		hint: "Plus · Member",
		group: "快捷操作",
		icon: Plus,
		perform: (n) => n("/members?new=1"),
	},
	{
		id: "new-visit",
		label: "新增就诊记录",
		hint: "Plus · Visit",
		group: "快捷操作",
		icon: Plus,
		perform: (n) => n("/medical-visits?new=1"),
	},
	{
		id: "new-asset",
		label: "新增资产",
		hint: "Plus · Asset",
		group: "快捷操作",
		icon: Plus,
		perform: (n) => n("/assets?new=1"),
	},
];

// Surface for tests.
export const __test__ = { NAV_COMMANDS, NEW_ACTIONS };
