import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * What a screen says when it has nothing to show yet.
 *
 * A blank area reads as "still loading" or "broken", and an audit took both
 * readings on screens that were simply waiting for their first input. So the
 * empty state is one line on why it is empty and the thing to do next, drawn
 * like the changeset's: a dashed box, centred, with the action as a button.
 */
export function EmptyState({
  icon,
  title,
  children,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  /** One line: why there is nothing here. */
  children: ReactNode;
  /** The next step, usually one button. */
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "mx-auto my-8 max-w-xl rounded-lg border border-dashed px-6 py-8 text-center",
        className,
      )}
    >
      {icon ? (
        <div className="mx-auto mb-3 flex justify-center text-muted-foreground [&_svg]:size-7">
          {icon}
        </div>
      ) : null}
      <h2 className="text-base font-medium">{title}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-sm text-muted-foreground">{children}</p>
      {action ? <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  );
}
