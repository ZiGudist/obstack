import type { Metadata } from "next";
import { Anybody, Instrument_Sans, Martian_Mono } from "next/font/google";
import { WebsiteAnalytics } from "@/components/marketing/WebsiteAnalytics";
import { GlassLens } from "@/components/shell/GlassLens";
import { DEFAULT_LOOK, LOOK_SCRIPT } from "@/lib/look";
import { countsVisits } from "@/lib/website-analytics";
import "./globals.css";

// All three faces have a WIDTH axis, and the identity is built on it: the type is
// wide at the surface and gets squeezed as you go deeper (`.pressure` in
// globals.css). The dense app runs the narrower cuts of the same families.
const display = Anybody({
  variable: "--font-anybody",
  subsets: ["latin"],
  axes: ["wdth"],
});

const text = Instrument_Sans({
  variable: "--font-instrument",
  subsets: ["latin"],
  axes: ["wdth"],
});

const mono = Martian_Mono({
  variable: "--font-martian",
  subsets: ["latin"],
  axes: ["wdth"],
});

export const metadata: Metadata = {
  title: "obstack — every layer, one trace",
  description:
    "Observability for infrastructure and AI agents. Logs, metrics, traces and alerts for your servers, joined with your agents and LLM calls in one trace.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // The variables go on <html>, not <body>: Tailwind resolves `--font-sans`
    // and friends on :root, and a variable declared one element lower does not
    // exist there. It was on <body> until this change, so every screen quietly
    // fell back to the system font.
    // `LOOK_SCRIPT` puts the visitor's own look on this element before React sees it.
    <html
      lang="en"
      data-look={DEFAULT_LOOK}
      className={`${display.variable} ${text.variable} ${mono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: LOOK_SCRIPT }} />
      </head>
      <body className="font-sans antialiased">
        {children}
        <GlassLens />
        {countsVisits(process.env) && <WebsiteAnalytics />}
      </body>
    </html>
  );
}
