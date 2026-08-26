/**
 * Agent profile icons (PLAN.md §10.1 `icon`, §13.2).
 *
 * A fixed set, not free text: the icon appears at 12–14px beside a profile name
 * all over the app, so it has to be one of a family drawn at one stroke weight.
 * The profile stores the *name*, which keeps `agent.yml` readable and lets a
 * future set swap the drawing without touching anyone's file.
 */

import {
  Atom,
  BookOpen,
  Bot,
  Brain,
  Briefcase,
  Code,
  Compass,
  Database,
  FlaskConical,
  Globe,
  GraduationCap,
  Hammer,
  House,
  type LucideIcon,
  Palette,
  PenLine,
  Sparkles,
  Terminal,
} from "lucide-react";

/** Every icon a profile may use, in the order the picker shows them. */
export const PROFILE_ICONS: Array<{ name: string; icon: LucideIcon }> = [
  { name: "sparkles", icon: Sparkles },
  { name: "code", icon: Code },
  { name: "terminal", icon: Terminal },
  { name: "hammer", icon: Hammer },
  { name: "pen", icon: PenLine },
  { name: "book", icon: BookOpen },
  { name: "briefcase", icon: Briefcase },
  { name: "house", icon: House },
  { name: "flask", icon: FlaskConical },
  { name: "compass", icon: Compass },
  { name: "brain", icon: Brain },
  { name: "bot", icon: Bot },
  { name: "graduation", icon: GraduationCap },
  { name: "palette", icon: Palette },
  { name: "database", icon: Database },
  { name: "globe", icon: Globe },
  { name: "atom", icon: Atom },
];

const BY_NAME = new Map(PROFILE_ICONS.map((entry) => [entry.name, entry.icon]));

/**
 * Resolve a stored icon name.
 *
 * An unknown name — a hand-edited `agent.yml`, or a set that has since changed —
 * falls back rather than rendering nothing, because a missing icon reads as a
 * broken profile.
 */
export function profileIcon(name: string | undefined): LucideIcon {
  return (name ? BY_NAME.get(name) : undefined) ?? Sparkles;
}
