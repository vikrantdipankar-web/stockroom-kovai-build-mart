import { useEffect, useState, type RefObject } from "react";

interface ScrollShowcaseRefs {
  heroRef: RefObject<HTMLElement | null>;
  pinnedRef: RefObject<HTMLElement | null>;
  bgLayerRef: RefObject<HTMLElement | null>;
  fgLayerRef: RefObject<HTMLElement | null>;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function mixChannel(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

export function useScrollShowcase({
  heroRef,
  pinnedRef,
  bgLayerRef,
  fgLayerRef,
}: ScrollShowcaseRefs) {
  const [activePinStep, setActivePinStep] = useState(0);
  const [isLightTheme, setIsLightTheme] = useState(false);

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const root = document.documentElement;

    if (reduced) {
      root.style.setProperty("--scroll-bg", "#f7f9fc");
      setIsLightTheme(true);
      return;
    }

    let rafId = 0;
    let dirty = true;

    const tick = () => {
      rafId = 0;
      if (!dirty) return;
      dirty = false;

      const heroEl = heroRef.current;
      const pinnedEl = pinnedRef.current;
      const vh = window.innerHeight || 900;

      if (heroEl) {
        const rect = heroEl.getBoundingClientRect();
        // Progress 0 at top of hero, 1 once user scrolls past hero into pinned section
        const progress = clamp01(-rect.top / Math.max(rect.height * 0.72, 1));

        // Interpolate #0b1220 (11,18,32) -> #f7f9fc (247,249,252)
        const r = mixChannel(11, 247, progress);
        const g = mixChannel(18, 249, progress);
        const b = mixChannel(32, 252, progress);
        root.style.setProperty("--scroll-bg", `rgb(${r}, ${g}, ${b})`);
        setIsLightTheme(progress > 0.48);

        // 3 parallax layers: background slow (0.25x), content normal (1x), foreground faster (-0.18x)
        if (bgLayerRef.current) {
          bgLayerRef.current.style.transform = `translate3d(0, ${progress * 36}px, 0)`;
          bgLayerRef.current.style.opacity = String(1 - progress * 0.65);
        }
        if (fgLayerRef.current) {
          fgLayerRef.current.style.transform = `translate3d(0, ${-progress * 44}px, 0)`;
          fgLayerRef.current.style.opacity = String(1 - progress * 0.35);
        }
      }

      if (pinnedEl) {
        const rect = pinnedEl.getBoundingClientRect();
        const scrollable = Math.max(rect.height - vh, 1);
        const pinProgress = clamp01(-rect.top / scrollable);
        const step = pinProgress < 0.33 ? 0 : pinProgress < 0.66 ? 1 : 2;
        setActivePinStep((prev) => (prev === step ? prev : step));
      }
    };

    const onScrollOrResize = () => {
      dirty = true;
      if (!rafId) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    tick();
    window.addEventListener("scroll", onScrollOrResize, { passive: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", onScrollOrResize);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [heroRef, pinnedRef, bgLayerRef, fgLayerRef]);

  return { activePinStep, isLightTheme };
}