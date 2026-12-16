"use client";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div style={{ maxWidth: 560, margin: "80px auto", fontFamily: "system-ui, sans-serif" }}>
      <h2>Something went wrong on this page</h2>
      <p>Nothing you were doing was half-saved: each save either completes fully or not at all. The error has been recorded.</p>
      {error.digest && <p style={{ color: "#666" }}>Reference: <code>{error.digest}</code></p>}
      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={() => reset()}>Try again</button>
        <button onClick={() => window.location.reload()}>Reload page</button>
      </div>
    </div>
  );
}
