export function GlassFanFallback() {
  return (
    <div className="fan-fallback" aria-label="StockRoom engineering verification preview">
      <img
        src="/showcase/card-3.svg"
        alt="Immutable ledger and 6,512 SKU import overview"
        className="fan-fallback__img fan-fallback__img--back"
        loading="lazy"
      />
      <img
        src="/showcase/card-2.svg"
        alt="50 parallel concurrency test in 726 milliseconds"
        className="fan-fallback__img fan-fallback__img--mid"
        loading="lazy"
      />
      <img
        src="/showcase/card-1.svg"
        alt="Live Socket.io cross-tab updates in 403 milliseconds"
        className="fan-fallback__img fan-fallback__img--front"
        loading="lazy"
      />
    </div>
  );
}