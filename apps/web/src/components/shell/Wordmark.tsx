import { Mark } from "./Mark";

/**
 * The mark and the name. Takes its colour from whatever it sits on. In a top bar
 * (`bar`) the narrowest phones have room for the mark alone, and in one with a word
 * beside the name (`"crowded"`) nearly every phone.
 */
export function Wordmark({ size = "sm", mono = false, bar = false }: { size?: "sm" | "lg"; mono?: boolean; bar?: boolean | "crowded" }) {
  return (
    <span
      className={`inline-flex items-center font-display leading-none font-extrabold [--w:122] ${
        size === "lg" ? "gap-2.5 text-[26px]" : "gap-2 text-[18px]"
      }`}
    >
      <Mark height={size === "lg" ? 34 : 24} mono={mono} animated />
      <span className={bar === "crowded" ? "max-[439px]:hidden" : bar ? "max-[379px]:hidden" : undefined}>obstack</span>
    </span>
  );
}
