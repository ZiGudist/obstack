"use client";

import { useTransition } from "react";
import { leaveOrganization } from "@/app/app/account/actions";
import { AskFirst } from "@/components/ui/AskFirst";

export function LeaveOrganization({ orgId, orgName }: { orgId: string; orgName: string }) {
  const [pending, run] = useTransition();
  return (
    <AskFirst ask="Leave" label={`Leave ${orgName}`} yes="Leave" keep="Stay" pending={pending} onYes={() => run(() => leaveOrganization(orgId))}>
      Leave <span className="text-ink">{orgName}</span>? You see nothing of it any more, and only a new invitation lets you in again.
    </AskFirst>
  );
}
