"use client";

/**
 * The app's tab bar on a phone: the five places a person goes most, one thumb
 * away. On a wide screen the masthead links do this job instead.
 */

import { CircleDollarSign, House, Bot, Store, Users } from "lucide-react";

import { cn } from "../ui/cn";
import { FOCUS_RING } from "../ui/focus-ring";

export const APP_TABS = [
  { href: "/home", label: "Home", icon: House },
  { href: "/charges", label: "Charges", icon: CircleDollarSign },
  { href: "/agents", label: "Agents", icon: Bot },
  { href: "/services", label: "Services", icon: Store },
  { href: "/rounds", label: "Rounds", icon: Users },
] as const;

export function BottomNav({ pathname }: { pathname: string }) {
  return (
    <nav aria-label="App" className="fixed inset-x-0 bottom-0 z-40 border-t border-gray-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden dark:border-gray-800 dark:bg-black/95">
      <ul className="mx-auto grid max-w-lg grid-cols-5">
        {APP_TABS.map((tab) => {
          const active = pathname === tab.href || pathname.startsWith(`${tab.href}/`);
          const Icon = tab.icon;
          return (
            <li key={tab.href}>
              <a
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex h-14 flex-col items-center justify-center gap-1 font-mono text-[10px] tracking-wider uppercase no-underline",
                  active ? "text-foreground" : "text-muted-foreground",
                  FOCUS_RING,
                )}
              >
                <Icon aria-hidden="true" className={cn("size-5", active && "text-accent")} />
                {tab.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
