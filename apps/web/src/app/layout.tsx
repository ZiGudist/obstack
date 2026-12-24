import { Analytics } from "@vercel/analytics/next";
import type { Metadata } from "next";
import { Anybody, Instrument_Sans, Martian_Mono } from "next/font/google";
import { GlassLens } from "@/components/shell/GlassLens";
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
    "Observability for AI software. obstack joins your API, agents, LLM calls, and infrastructure into a single correlated trace.",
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
    <html lang="en" className={`${display.variable} ${text.variable} ${mono.variable}`}>
      <body className="font-sans antialiased">
        {children}
        <GlassLens />
        {countsVisits(process.env) && <Analytics />}
      </body>
    </html>
  );
}
