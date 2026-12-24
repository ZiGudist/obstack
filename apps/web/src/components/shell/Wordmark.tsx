import { Mark } from "./Mark";

/** The mark and the name. Takes its colour from whatever it sits on. */
export function Wordmark({ size = "sm", mono = false }: { size?: "sm" | "lg"; mono?: boolean }) {
  return (
    <span
      className={`inline-flex items-center font-display leading-none font-extrabold [--w:122] ${
        size === "lg" ? "gap-2.5 text-[26px]" : "gap-2 text-[18px]"
      }`}
    >
      <Mark height={size === "lg" ? 34 : 24} mono={mono} animated />
      <span>obstack</span>
    </span>
  );
}
