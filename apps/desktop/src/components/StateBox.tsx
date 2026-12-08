import type { ReactNode } from "react";

interface StateBoxProps {
  variant: "loading" | "empty" | "error";
  title: string;
  detail: string;
  action?: ReactNode;
}

export function StateBox({ variant, title, detail, action }: StateBoxProps) {
  const role = variant === "error" ? "alert" : "status";
  const className =
    variant === "error" ? "state-box state-box-error" : "state-box";

  return (
    <div className={className} role={role} aria-busy={variant === "loading" ? true : undefined}>
      <strong>{title}</strong>
      <span>{detail}</span>
      {variant === "loading" ? (
        <div className="skeleton-group" aria-hidden="true">
          <div className="skeleton-bar skeleton-bar-lg" />
          <div className="skeleton-bar skeleton-bar-sm" />
        </div>
      ) : null}
      {action ? <div className="row-wrap">{action}</div> : null}
    </div>
  );
}
