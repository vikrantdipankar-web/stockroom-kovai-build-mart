import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonAsyncState = "idle" | "loading" | "success" | "error";

interface ActionButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "ghost";
  state?: ButtonAsyncState;
  loadingLabel?: string;
  successLabel?: string;
  errorLabel?: string;
  showArrow?: boolean;
  children: ReactNode;
}

export function ActionButton({
  variant = "primary",
  state = "idle",
  loadingLabel = "Working...",
  successLabel = "Done",
  errorLabel = "Failed — Retry",
  showArrow = false,
  className = "",
  disabled,
  children,
  ...rest
}: ActionButtonProps) {
  const isBusy = state === "loading";
  const label =
    state === "loading"
      ? loadingLabel
      : state === "success"
        ? successLabel
        : state === "error"
          ? errorLabel
          : children;

  return (
    <button
      {...rest}
      disabled={disabled || isBusy}
      aria-busy={isBusy || undefined}
      data-state={state}
      className={`action-btn action-btn--${variant} ${className}`.trim()}
    >
      {state === "loading" && <span className="action-btn__spinner" aria-hidden="true" />}
      {state === "success" && <span className="action-btn__mark" aria-hidden="true">✓</span>}
      {state === "error" && <span className="action-btn__mark" aria-hidden="true">!</span>}
      <span className="action-btn__label">{label}</span>
      {showArrow && state === "idle" && (
        <span className="action-btn__arrow" aria-hidden="true">→</span>
      )}
    </button>
  );
}