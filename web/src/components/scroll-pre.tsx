import type { HTMLAttributes, ReactNode } from "react";
import { scrollRegionProps, useOverflowing } from "@/components/ui/dialog";

/**
 * A <pre> that becomes a named tab stop once its text overflows it.
 *
 * A long LDIF line or access rule scrolls sideways, and a region that scrolls
 * but cannot take focus is one the keyboard cannot bring into view (axe:
 * scrollable-region-focusable). A block that fits gains no tab stop. The
 * label names what scrolls, for the screen reader that lands on it.
 */
export function ScrollPre({
  label,
  className,
  children,
  ...rest
}: {
  label: string;
  className?: string;
  children: ReactNode;
} & Omit<HTMLAttributes<HTMLPreElement>, "className" | "children">) {
  const [measure, overflowing] = useOverflowing();
  return (
    <pre
      ref={measure}
      className={`focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring ${className ?? ""}`}
      {...scrollRegionProps(overflowing, label)}
      {...rest}
    >
      {children}
    </pre>
  );
}
