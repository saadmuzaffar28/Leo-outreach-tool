import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { PageHeader } from "@/components/ui";
import { OpenedClient } from "@/components/opened-client";

export const dynamic = "force-dynamic";

export default async function OpenedPage() {
  const session = await getSession();
  if (!session) redirect("/login");
  const campaigns = await prisma.campaign.findMany({
    where: { userId: session.sub, status: { not: "draft" } },
    select: { id: true, name: true },
    orderBy: { createdAt: "desc" },
  });
  return (
    <div>
      <PageHeader
        title="Opened"
        description="Who opened your emails, how often, and whether they replied. Save the readers as a group to send them a follow-up written for them."
      />
      <OpenedClient campaigns={campaigns} />
    </div>
  );
}
