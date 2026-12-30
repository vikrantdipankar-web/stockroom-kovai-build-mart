import { useEffect, useState } from "react";

export function GridOverlay() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "g" || e.key === "G") {
        setVisible((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!import.meta.env.DEV || !visible) return null;

  return (
    <div className="grid-overlay" aria-hidden="true">
      <div className="grid-overlay__inner">
        {Array.from({ length: 12 }).map((_, i) => (
          <div key={i} className={`grid-overlay__col ${i >= 4 ? "grid-overlay__col--desktop" : ""}`} />
        ))}
      </div>
    </div>
  );
}