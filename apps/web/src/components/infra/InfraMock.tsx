import { infraSnapshot } from "@/mock/infra";
import { InfraLive } from "./InfraLive";

/** The demo's Infrastructure page: the live page's own component, over the sample cluster. */
export function InfraMock() {
  return <InfraLive snapshot={infraSnapshot} />;
}
