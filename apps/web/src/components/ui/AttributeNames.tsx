"use client";

import { useState, type ComponentProps } from "react";
import { attributeNamesHref } from "@/lib/attribute-names";
import type { LookBack } from "@/lib/look-back";
import { useRead } from "@/lib/use-read";

/** The list of a field that takes an attribute's name: `list={ATTRIBUTE_NAMES}` on the input, one `AttributeNames` on the page. */
export const ATTRIBUTE_NAMES = "attribute-names";

/**
 * The names that the newest spans of the range carry. They are read once `ask` is called,
 * when such a field gets the focus: a page never waits for them, and where they do not
 * come the field takes any name, as it does with them.
 */
export function useAttributeNames(range: LookBack): { names: string[]; ask: () => void } {
  const [asked, setAsked] = useState(false);
  const { data } = useRead<string[]>(asked ? attributeNamesHref(range) : null);
  return { names: data ?? [], ask: () => setAsked(true) };
}

export function AttributeNames({ names }: { names: readonly string[] }) {
  return (
    <datalist id={ATTRIBUTE_NAMES}>
      {names.map((name) => (
        <option key={name} value={name} />
      ))}
    </datalist>
  );
}

/** One such field with its list, for a page without a script of its own around it. */
export function AttributeNameInput({ range, ...input }: { range: LookBack } & Omit<ComponentProps<"input">, "list" | "onFocus">) {
  const { names, ask } = useAttributeNames(range);
  return (
    <>
      <input
        {...input}
        list={ATTRIBUTE_NAMES}
        onFocus={({ target }) => {
          // The browser offers the names that contain what is in the field, so the name in use
          // is in the way of any other. Once the click is over, or Safari takes the selection back.
          setTimeout(() => target.select());
          ask();
        }}
      />
      <AttributeNames names={names} />
    </>
  );
}
