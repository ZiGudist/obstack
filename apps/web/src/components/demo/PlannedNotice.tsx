import Link from "next/link";

/**
 * Says that a page is a design and not a feature. Four pages show things
 * obstack does not do yet; they stay in the app as a picture of where it is
 * going, and until this notice nothing on them said so. The demo's footer calls
 * the DATA made up, which reads as if the feature were real.
 *
 * True in both builds, so it is rendered in both. Delete the call when the page
 * is wired to real data, with its entry in `lib/live-routes.ts`.
 */
export function PlannedNotice({ children }: { children: React.ReactNode }) {
  return (
    <p
      role="note"
      className="mb-4 rounded-lg border border-dashed px-3.5 py-2.5 text-[12.5px] leading-relaxed text-mid"
      style={{
        borderColor: "color-mix(in srgb, var(--color-warn) 45%, var(--color-line))",
        background: "color-mix(in srgb, var(--color-warn) 5%, transparent)",
      }}
    >
      <strong className="font-medium text-ink">Not built yet.</strong> {children}{" "}
      <Link
        href="/app/docs/what-obstack-does-not-do"
        className="underline decoration-line underline-offset-2 hover:text-ink"
      >
        What obstack does not do
      </Link>
    </p>
  );
}
