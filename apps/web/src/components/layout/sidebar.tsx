import { APP_VERSION } from "@future/api/lib/version";
import {
	Avatar,
	AvatarFallback,
	AvatarImage,
	Sidebar as BasaltSidebar,
	SidebarBrand,
	SidebarFooter,
	SidebarGroup,
	SidebarHeader,
	SidebarItem,
	SidebarNav,
	SidebarSearch,
	SidebarToggle,
	SidebarUser,
} from "@nocoo/basalt";
import {
	Building2,
	CalendarClock,
	FileText,
	Hospital,
	Landmark,
	LayoutDashboard,
	type LucideIcon,
	Settings,
	ShieldCheck,
	Stethoscope,
	Terminal,
	UserRound,
	Users,
} from "@nocoo/basalt/icons";
import { Link, useLocation } from "react-router";

import { isDesktopEnvironment } from "@/hooks/local-environment";
import { useMe } from "@/hooks/use-me";
import { ACCESS_LOGOUT_URL } from "@/lib/access";
import {
	isItemActive,
	NAV_GROUPS as NAV_GROUPS_DEF,
	type NavGroupDef,
	type NavItemDef,
	shouldGroupBeOpenOnMount,
} from "@/lib/navigation";
import { searchShortcutLabel } from "@/lib/platform";
import { getDisplayName } from "@/lib/user";
import { cn, getAvatarColor } from "@/lib/utils";

import { useOpenCommandPalette } from "./command-palette";

const ICON_MAP: Record<string, LucideIcon> = {
	LayoutDashboard,
	FileText,
	Users,
	Settings,
	Building2,
	CalendarClock,
	ShieldCheck,
	Landmark,
	Stethoscope,
	Hospital,
	UserRound,
	Terminal,
};

interface NavItem {
	href: string;
	label: string;
	icon: LucideIcon;
}

function resolveNavItem(item: NavItemDef): NavItem {
	return {
		href: item.href,
		label: item.label,
		icon: ICON_MAP[item.icon] ?? LayoutDashboard,
	};
}

const NAV_GROUPS = NAV_GROUPS_DEF.map((group: NavGroupDef) => ({
	label: group.label,
	items: group.items.map(resolveNavItem),
	...(group.defaultOpen !== undefined ? { defaultOpen: group.defaultOpen } : {}),
	...(group.desktopHidden ? { desktopHidden: true } : {}),
}));

interface SidebarProps {
	/** Accessible name for the complementary landmark. */
	ariaLabel: string;
	/** Desktop shows collapse toggle; mobile drawer stays expanded without resize. */
	variant?: "desktop" | "mobile";
	onNavigate?: () => void;
	/** Mobile drawer: closes the drawer from the brand row. */
	onDismiss?: () => void;
}

function FutureSidebarBody({
	variant,
	onNavigate,
	onDismiss,
}: {
	variant?: SidebarProps["variant"];
	onNavigate?: () => void;
	onDismiss?: () => void;
}) {
	const { pathname } = useLocation();
	const openCommandPalette = useOpenCommandPalette();
	const desktop = isDesktopEnvironment();
	const visibleNavGroups = desktop
		? NAV_GROUPS.filter((group) => !("desktopHidden" in group))
		: NAV_GROUPS;

	const { data: user } = useMe();
	const {
		name: userName,
		initial: userInitial,
		email: userEmail,
		avatar: userAvatar,
	} = getDisplayName(user);

	const avatar = (
		<Avatar>
			{userAvatar ? <AvatarImage src={userAvatar} alt={userName} /> : null}
			<AvatarFallback className={cn("text-xs text-white", getAvatarColor(userName))}>
				{userInitial}
			</AvatarFallback>
		</Avatar>
	);

	return (
		<>
			<SidebarHeader>
				<SidebarBrand
					logo={
						<Link to="/" aria-label="Future 首页">
							<img src="/logo-80.png" alt="" />
						</Link>
					}
					name="future"
					version={`v${APP_VERSION}`}
					action={
						variant === "mobile" ? (
							<SidebarToggle
								mode="dismiss"
								dismissLabel="关闭导航菜单"
								{...(onDismiss ? { onDismiss } : {})}
							/>
						) : (
							<SidebarToggle expandLabel="展开侧边栏" collapseLabel="收起侧边栏" />
						)
					}
				/>
			</SidebarHeader>
			<SidebarNav>
				<SidebarSearch
					shortcut={searchShortcutLabel()}
					onClick={(event) => {
						event.preventDefault();
						openCommandPalette();
					}}
				>
					搜索
				</SidebarSearch>
				{visibleNavGroups.map((group) => (
					<SidebarGroup
						key={group.label}
						label={group.label}
						defaultOpen={shouldGroupBeOpenOnMount(group, pathname)}
					>
						{group.items.map((item) => {
							const Icon = item.icon;
							const active = isItemActive(item.href, pathname);
							return (
								<SidebarItem
									key={item.href}
									href={item.href}
									active={active}
									icon={<Icon strokeWidth={1.5} aria-hidden="true" />}
									label={item.label}
									onClick={onNavigate}
								/>
							);
						})}
					</SidebarGroup>
				))}
			</SidebarNav>
			<SidebarFooter>
				{desktop ? (
					<SidebarUser name={userName} subtitle="本地数据 · 仅本机" avatar={avatar} />
				) : (
					<SidebarUser
						name={userName}
						email={userEmail ?? undefined}
						avatar={avatar}
						signOutHref={ACCESS_LOGOUT_URL}
						signOutLabel="退出登录"
					/>
				)}
			</SidebarFooter>
		</>
	);
}

export function Sidebar({ ariaLabel, variant = "desktop", onNavigate, onDismiss }: SidebarProps) {
	return (
		<BasaltSidebar aria-label={ariaLabel} resizable={false}>
			<FutureSidebarBody
				variant={variant}
				{...(onNavigate ? { onNavigate } : {})}
				{...(onDismiss ? { onDismiss } : {})}
			/>
		</BasaltSidebar>
	);
}
