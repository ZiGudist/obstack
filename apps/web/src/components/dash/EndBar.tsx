import { Rectangle, type BarShapeProps } from "recharts";
import { OPEN_BAR_OPACITY, type ChartRow } from "@/lib/chart-end";

/** The `shape` of a bar whose rows are `chartRows`: the one whose time still runs is paler. */
export function EndBar({ payload, ...bar }: BarShapeProps) {
  return <Rectangle {...bar} fillOpacity={(payload as ChartRow).end === "open" ? OPEN_BAR_OPACITY : 1} />;
}
