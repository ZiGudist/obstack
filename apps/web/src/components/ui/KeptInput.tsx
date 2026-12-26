"use client";

import { createContext, use, useState, type ComponentProps, type Dispatch, type ReactNode, type SetStateAction } from "react";

type Typed = Record<string, string>;
const Kept = createContext<[Typed, Dispatch<SetStateAction<Typed>>]>([{}, () => {}]);

/**
 * Around a page whose form answers an error with a new query. That query makes it a new
 * page, whose fields are empty. The layout stays, so what was typed is kept there: in the
 * memory of this one tab until it leaves the form, and in no address, cookie or log.
 */
export function KeepTyped({ children }: { children: ReactNode }) {
  return <Kept value={useState<Typed>({})}>{children}</Kept>;
}

/** A field that is still filled in after such an error. Never for a password. */
export function KeptInput({ name, ...rest }: Omit<ComponentProps<"input">, "defaultValue" | "onChange"> & { name: string }) {
  const [typed, setTyped] = use(Kept);
  // Not `value`: that would empty a field that was filled in before this code had loaded.
  return (
    <input
      {...rest}
      name={name}
      defaultValue={typed[name]}
      onChange={({ target }) => setTyped((before) => ({ ...before, [name]: target.value }))}
    />
  );
}
