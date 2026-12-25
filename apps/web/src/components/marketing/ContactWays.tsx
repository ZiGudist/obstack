import { DISCORD_URL, ISSUES_URL, SECURITY_POLICY_URL, SECURITY_REPORT_URL } from "@/lib/community";

const LINK = "font-medium text-ink underline decoration-line-strong underline-offset-2 hover:decoration-current";

/** Each way to reach us and what it is good for. Without an `email` the page does not mention one. */
export function ContactWays({ email }: { email: string }) {
  const outside = { target: "_blank", rel: "noopener noreferrer", className: LINK };
  const ways = [
    {
      name: "Discord",
      text: "For questions: whether obstack fits what you run, how to set it up, what a plan includes. Other people can read along and answer too.",
      link: <a href={DISCORD_URL} {...outside}>Join the Discord</a>,
    },
    {
      name: "GitHub issues",
      text: "For something that is broken or missing. An issue stays findable, and you can see when it is fixed. You need a GitHub account.",
      link: <a href={ISSUES_URL} {...outside}>Open the issues</a>,
    },
    ...(email
      ? [
          {
            name: "Email",
            text: "For what should not be public, such as your account or a payment.",
            link: <a href={`mailto:${email}`} className={LINK}>{email}</a>,
          },
        ]
      : []),
    {
      name: "A security problem",
      text: "Please don't open a public issue for it. Use GitHub's private form: only you and the maintainers can see what you write there.",
      link: (
        <>
          <a href={SECURITY_REPORT_URL} {...outside}>Report a vulnerability</a>
          <a href={SECURITY_POLICY_URL} {...outside}>What to include</a>
        </>
      ),
    },
  ];
  return (
    <div className="mt-8 rounded-lg border border-line bg-surface">
      {ways.map(({ name, text, link }) => (
        <section key={name} className="border-b border-line/60 px-5 py-5 last:border-0">
          <h2 className="text-[16px] font-semibold text-ink">{name}</h2>
          <p className="mt-1 max-w-[65ch] text-[14px] leading-relaxed text-mid">{text}</p>
          <p className="mt-2.5 flex flex-wrap gap-x-6 gap-y-2 text-[14px]">{link}</p>
        </section>
      ))}
    </div>
  );
}
