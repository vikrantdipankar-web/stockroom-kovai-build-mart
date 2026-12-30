import { useEffect, useState } from "react";

interface StaggeredHeadlineProps {
  text: string;
  className?: string;
}

export function StaggeredHeadline({ text, className = "" }: StaggeredHeadlineProps) {
  const [played, setPlayed] = useState(false);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => setPlayed(true));
    return () => window.cancelAnimationFrame(id);
  }, []);

  let charIndex = 0;
  const words = text.split(" ");

  return (
    <h1 className={`stagger-h1 ${played ? "is-revealed" : ""} ${className}`.trim()} aria-label={text}>
      {words.map((word, wIdx) => (
        <span key={`${word}-${wIdx}`} className="stagger-word" aria-hidden="true">
          {Array.from(word).map((ch, cIdx) => {
            const delayMs = charIndex * 30;
            charIndex += 1;
            return (
              <span
                key={`${wIdx}-${cIdx}`}
                className="stagger-char"
                style={{ transitionDelay: `${delayMs}ms` }}
              >
                {ch}
              </span>
            );
          })}
          {wIdx < words.length - 1 ? "\u00A0" : ""}
        </span>
      ))}
    </h1>
  );
}