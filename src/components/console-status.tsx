import Link from "next/link";

/**
 * The body of the console's "Page not found" and "Something went wrong"
 * pages, inside the console's own shell (tenant console, own access, platform
 * console): the heading, one sentence, a primary way back to the console's
 * home, an optional "Try again" for an error, and the documentation as the
 * secondary link. Never a stack trace or error message: those stay in the
 * server log. Hookless and without "use client", so a server not-found page
 * and a client error boundary (which passes `onRetry`) can both render it.
 */
export function ConsoleStatus({ title, text, homeHref, homeLabel, docsUrl, onRetry }: {
  title: string;
  text: string;
  homeHref: string;
  homeLabel: string;
  docsUrl: string;
  onRetry?: () => void;
}) {
  return (
    <section className="console-status" aria-labelledby="console-status-title">
      <div className="page-head">
        <div>
          <h1 id="console-status-title">{title}</h1>
          <p>{text}</p>
        </div>
      </div>
      <div className="console-status-actions">
        {onRetry ? (
          <>
            <button type="button" className="btn primary" onClick={onRetry}>Try again</button>
            <Link className="btn" href={homeHref}>{homeLabel}</Link>
          </>
        ) : (
          <Link className="btn primary" href={homeHref}>{homeLabel}</Link>
        )}
        <a className="btn ghost" href={docsUrl} target="_blank" rel="noopener noreferrer">Documentation</a>
      </div>
    </section>
  );
}
