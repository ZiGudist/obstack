import {
  LayoutDashboard,
  LayoutGrid,
  Share2,
  Boxes,
  ListTree,
  Telescope,
  ScrollText,
  Workflow,
  Bug,
  BellRing,
  PhoneCall,
  Siren,
  Eye,
  Target,
  Plug,
  Bot,
  CircleDollarSign,
  Users,
  MessagesSquare,
  History,
  Server,
  BookOpen,
  ShieldCheck,
  Sparkles,
  FlaskConical,
  Rocket,
  Settings,
} from "lucide-react";
import { hasPage } from "@/lib/app-pages";

export type NavItem = { href: string; label: string; icon: typeof LayoutDashboard; exact?: boolean };

/**
 * The agent first, then everything it reads, grouped by the question a person
 * arrives with: what did my agents do, who gets woken, and what is it all standing on.
 * Last, the pages for things that are not built: each opens with a notice saying so.
 */
const sections: { label: string | null; items: NavItem[] }[] = [
  {
    label: null,
    items: [
      { href: "/app/agent", label: "Agent", icon: Sparkles },
      { href: "/app", label: "Overview", icon: LayoutDashboard, exact: true },
      { href: "/app/dashboards", label: "Dashboards", icon: LayoutGrid },
      { href: "/app/mcp", label: "MCP server", icon: Bot },
    ],
  },
  {
    label: "Runs",
    items: [
      { href: "/app/traces", label: "Traces", icon: ListTree },
      { href: "/app/logs", label: "Logs", icon: ScrollText },
      { href: "/app/issues", label: "Issues", icon: Bug },
      { href: "/app/explore", label: "Explore", icon: Telescope },
      { href: "/app/costs", label: "Costs", icon: CircleDollarSign },
      { href: "/app/users", label: "Users", icon: Users },
      { href: "/app/sessions", label: "Sessions", icon: MessagesSquare },
    ],
  },
  {
    label: "Response",
    items: [
      { href: "/app/alerts", label: "Alerts", icon: BellRing },
      { href: "/app/incidents", label: "Incidents", icon: Siren },
      { href: "/app/horus", label: "Horus", icon: Eye },
      { href: "/app/slos", label: "SLOs", icon: Target },
      { href: "/app/changes", label: "Changes", icon: History },
    ],
  },
  {
    label: "System",
    items: [
      { href: "/app/map", label: "Map", icon: Share2 },
      { href: "/app/services", label: "Services", icon: Boxes },
      { href: "/app/infra", label: "Infrastructure", icon: Server },
    ],
  },
  {
    label: "Planned",
    items: [
      { href: "/app/pipelines", label: "Pipelines", icon: Workflow },
      { href: "/app/evals", label: "Evals", icon: FlaskConical },
      { href: "/app/oncall", label: "On-call", icon: PhoneCall },
      { href: "/app/security", label: "Security", icon: ShieldCheck },
    ],
  },
];

/** The menu, without the pages this server has turned off. */
export const menuOf = (fixes: boolean): typeof sections =>
  sections.map((section) => ({ ...section, items: section.items.filter(({ href }) => hasPage(href, fixes)) }));

/** Always on screen, however short the window: the list above scrolls, these do not. */
export const pinned: NavItem[] = [
  { href: "/app/connections", label: "Connections", icon: Plug },
  { href: "/app/onboarding", label: "Quickstart", icon: Rocket },
  { href: "/app/docs", label: "Docs", icon: BookOpen },
  { href: "/app/settings", label: "Settings", icon: Settings },
];
