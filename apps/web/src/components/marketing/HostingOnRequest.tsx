import { CONTACT_EMAIL } from "@/lib/community";

/** That nobody can sign up with us today, and how to ask. The same words on the front page and on `/pricing`. */
export function HostingOnRequest({ email = CONTACT_EMAIL, className, link }: { email?: string; className?: string; link?: string }) {
  return (
    <p className={className}>
      We don&apos;t open new workspaces on our own servers at the moment. If you&apos;d like us to host obstack for you,{" "}
      {email ? (
        <>
          write to{" "}
          <a href={`mailto:${email}?subject=${encodeURIComponent("Host obstack for me")}`} className={link}>
            {email}
          </a>
        </>
      ) : (
        <a href="/contact" className={link}>
          write to us
        </a>
      )}
      .
    </p>
  );
}
