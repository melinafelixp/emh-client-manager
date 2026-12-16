"use client";

export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif" }}>
        <div style={{ maxWidth: 560, margin: "80px auto" }}>
          <h2>Something went wrong</h2>
          <p>The error has been recorded. Reload the page to continue.</p>
          {error.digest && <p style={{ color: "#666" }}>Reference: <code>{error.digest}</code></p>}
          <button onClick={() => window.location.reload()}>Reload page</button>
        </div>
      </body>
    </html>
  );
}
