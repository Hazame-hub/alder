import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronDown, MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Where an action's trigger is drawn: in the bar as a button, or as a row of a
 * "More" menu.
 *
 * The entry page grew one button per lens and per action until a group showed
 * nineteen of them in one row, and the row pushed Edit and Delete off a 1440
 * pixel screen. Every one of those buttons owns its dialog, and the dialog's
 * state lives in the same component as the button. Moving the button into a
 * menu must not move the state into something that unmounts when the menu
 * closes -- picking "Access" would close the menu and take the dialog with it.
 *
 * So the component stays where it is and only asks how to draw its trigger.
 * The menu below keeps its rows mounted while it is closed, hidden, so a
 * dialog opened from one outlives the menu it came from.
 */
type Placement = "bar" | "menu";

const PlacementContext = createContext<Placement>("bar");

/** What a menu row needs from the menu it sits in. */
const MenuContext = createContext<{ close: (returnFocus: boolean) => void } | null>(null);

export function ActionTrigger({
  icon,
  children,
  onSelect,
  title,
  disabled,
  variant = "ghost",
  destructive,
}: {
  icon: ReactNode;
  children: ReactNode;
  onSelect: () => void;
  title?: string;
  disabled?: boolean;
  /** How it looks in the bar. A menu row always looks like a menu row. */
  variant?: "ghost" | "outline";
  destructive?: boolean;
}) {
  const placement = useContext(PlacementContext);
  const menu = useContext(MenuContext);

  if (placement === "menu") {
    return (
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        title={title}
        disabled={disabled}
        className={cn(
          "flex w-full cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none",
          "hover:bg-accent focus:bg-accent focus:text-accent-foreground",
          "disabled:pointer-events-none disabled:opacity-50",
          "[&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
          destructive && "text-destructive focus:text-destructive [&_svg]:text-destructive",
        )}
        onClick={() => {
          // Focus goes back to the menu button before the dialog opens, so the
          // dialog records that button as the place to return to. The row
          // itself is about to be hidden, and focus sent there would fall to
          // the page.
          menu?.close(true);
          onSelect();
        }}
      >
        {icon}
        {children}
      </button>
    );
  }

  return (
    <Button
      variant={variant}
      size="sm"
      title={title}
      disabled={disabled}
      className={destructive ? "text-destructive hover:bg-destructive/10" : undefined}
      onClick={onSelect}
    >
      {icon}
      {children}
    </Button>
  );
}

/** A labelled run of rows. Hidden when none of its actions applies here. */
export function ActionMenuGroup({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="action-menu-group">
      <div id={id} className="px-2 pb-1 pt-1.5 text-xs font-medium text-muted-foreground">
        {label}
      </div>
      {children}
    </div>
  );
}

/**
 * A menu button whose rows stay mounted.
 *
 * Not the Radix menu the row menus use: that one unmounts its content on
 * close, which is right for rows that act at once and wrong for rows that own
 * a dialog (see ActionTrigger). The behaviour it would have given is written
 * out here instead: arrow keys, Home and End move between rows, Escape closes
 * and returns focus to the button, Tab or a click elsewhere closes.
 */
export function ActionMenu({
  label = "More",
  children,
  className,
}: {
  label?: string;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const rows = () =>
    Array.from(
      list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [],
    );

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) trigger.current?.focus();
  }, []);

  const openAt = (which: "first" | "last") => {
    setOpen(true);
    // After the list is shown: a hidden element takes no focus.
    requestAnimationFrame(() => {
      const all = rows();
      (which === "first" ? all[0] : all[all.length - 1])?.focus();
    });
  };

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!wrapper.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const onTriggerKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openAt("first");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      openAt("last");
    }
  };

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const all = rows();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const move = (i: number) => {
      e.preventDefault();
      all[(i + all.length) % all.length]?.focus();
    };
    switch (e.key) {
      case "ArrowDown":
        return move(at + 1);
      case "ArrowUp":
        return move(at < 0 ? all.length - 1 : at - 1);
      case "Home":
        return move(0);
      case "End":
        return move(all.length - 1);
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        return close(true);
      case "Tab":
        return close(false);
    }
  };

  return (
    <div ref={wrapper} className={cn("relative", className)}>
      <Button
        ref={trigger}
        variant="outline"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => (open ? close(false) : openAt("first"))}
        onKeyDown={onTriggerKey}
      >
        <MoreHorizontal />
        {label}
        <ChevronDown className="opacity-60" />
      </Button>
      <div
        ref={list}
        id={menuId}
        role="menu"
        aria-label={label}
        hidden={!open}
        onKeyDown={onListKey}
        className="absolute right-0 top-full z-40 mt-1 max-h-[70dvh] w-60 overflow-y-auto rounded-md border border-border bg-card p-1 shadow-lg"
      >
        <MenuContext.Provider value={{ close }}>
          <PlacementContext.Provider value="menu">{children}</PlacementContext.Provider>
        </MenuContext.Provider>
      </div>
    </div>
  );
}
