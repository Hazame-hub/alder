import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

const Dialog = DialogPrimitive.Root;
const DialogTrigger = DialogPrimitive.Trigger;
const DialogPortal = DialogPrimitive.Portal;
const DialogClose = DialogPrimitive.Close;

const DialogOverlay = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn("fixed inset-0 z-50 bg-bark-950/45 backdrop-blur-[2px]", className)}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

/**
 * The last element focused outside any dialog: the opener, by the time a
 * dialog asks. Not document.activeElement at open time, because a field with
 * autoFocus inside the dialog has already taken the focus by then.
 */
let lastFocusOutsideDialogs: HTMLElement | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("focusin", (e) => {
    const el = e.target;
    if (el instanceof HTMLElement && !el.closest('[role="dialog"], [role="alertdialog"]')) {
      lastFocusOutsideDialogs = el;
    }
  });
}

/**
 * Records the opener as the dialog's content mounts, which is every time it
 * opens. Not in onOpenAutoFocus: Radix skips that event when a field inside
 * already took the focus with autoFocus, as the jump palette's does.
 */
function RememberOpener({ into }: { into: React.RefObject<HTMLElement | null> }) {
  React.useLayoutEffect(() => {
    into.current = lastFocusOutsideDialogs;
  }, [into]);
  return null;
}

const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    /** Wide is for the LDIF preview, which is unreadable in a narrow modal. */
    wide?: boolean;
  }
>(({ className, children, wide, onCloseAutoFocus, ...props }, ref) => {
  // Where the focus was when the dialog opened, to give it back on close.
  // Radix does that only for a DialogTrigger, and most dialogs here are
  // opened from state by an ordinary button -- so closing Access, Policy or a
  // review left the focus on <body>, and a keyboard user started over from
  // the top of the page.
  const returnTo = React.useRef<HTMLElement | null>(null);
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={ref}
        onCloseAutoFocus={(e) => {
          onCloseAutoFocus?.(e);
          if (e.defaultPrevented) return;
          const target = returnTo.current;
          returnTo.current = null;
          // An opener inside a menu that has since closed is gone from the
          // page; Radix's own fallback is the best left then.
          if (target?.isConnected) {
            e.preventDefault();
            target.focus();
          }
        }}
        className={cn(
          "fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col",
          "rounded-lg border border-border bg-card shadow-2xl",
          wide ? "max-w-4xl" : "max-w-lg",
          className,
        )}
        {...props}
      >
        <RememberOpener into={returnTo} />
        {children}
        <DialogPrimitive.Close
          className="absolute right-3 top-3 rounded-md p-1 text-muted-foreground opacity-70 transition hover:bg-accent hover:opacity-100"
          aria-label="Close"
        >
          <X className="size-4" />
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("flex flex-col gap-1 border-b border-border px-5 py-4", className)}
      {...props}
    />
  );
}

/**
 * The part of a dialog that scrolls.
 *
 * DialogContent caps its height at the viewport and lays out as a column, so
 * the header and footer stay put and this is the one piece that gives. It
 * carries the padding as well. Five dialogs once put their content straight
 * under the header with neither, and on an 800 pixel screen the index
 * advisor's form sat below the dialog's edge where no wheel could reach it.
 */
const DialogBody = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, forwarded) => {
    const [measure, overflowing] = useOverflowing();
    return (
      <div
        ref={(el) => {
          measure(el);
          if (typeof forwarded === "function") forwarded(el);
          else if (forwarded) forwarded.current = el;
        }}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto px-5 py-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          className,
        )}
        {...scrollRegionProps(overflowing)}
        {...props}
      />
    );
  },
);
DialogBody.displayName = "DialogBody";

/**
 * useOverflowing reports whether an element's content is taller than it. It
 * returns a callback ref to put on the element, so an element that mounts
 * later than the hook's component (a dialog that opens) is still measured.
 *
 * A dialog body that scrolls must be reachable by keyboard, or a dialog whose
 * only control is Close -- Access, Policy -- holds text that the arrow keys
 * cannot bring into view (axe: scrollable-region-focusable). A body that fits
 * gains no tab stop.
 */
export function useOverflowing(): [(el: HTMLElement | null) => void, boolean] {
  const [el, setEl] = React.useState<HTMLElement | null>(null);
  const [overflowing, setOverflowing] = React.useState(false);
  React.useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return;
    // Either way: a code block scrolls sideways, a dialog body downwards.
    const measure = () =>
      setOverflowing(
        el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1,
      );
    const observer = new ResizeObserver(measure);
    const watchChildren = () => {
      for (const child of Array.from(el.children)) observer.observe(child);
    };
    observer.observe(el);
    watchChildren();
    const mutations = new MutationObserver(() => {
      watchChildren();
      measure();
    });
    mutations.observe(el, { childList: true, subtree: true });
    measure();
    return () => {
      observer.disconnect();
      mutations.disconnect();
    };
  }, [el]);
  return [setEl, overflowing];
}

/**
 * The attributes that make a scrolling region a named, focusable one. The
 * label says what scrolls: a dialog's content by default, or a code block.
 */
export function scrollRegionProps(
  overflowing: boolean,
  label = "Dialog content, scrollable",
): React.HTMLAttributes<HTMLElement> {
  return overflowing ? { tabIndex: 0, role: "region", "aria-label": label } : {};
}

function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "flex flex-col-reverse gap-2 border-t border-border px-5 py-3 sm:flex-row sm:justify-end",
        className,
      )}
      {...props}
    />
  );
}

const DialogTitle = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-base font-semibold leading-none", className)}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};
