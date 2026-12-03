import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { PageHeader } from "@/components/ui";
import { InboxClient } from "@/components/inbox-client";

export const dynamic = "force-dynamic";

export default async function InboxPage() {
  const session = await getSession();
  if (!session) redirect("/login");
  const accounts = await prisma.smtpAccount.findMany({
    where: { userId: session.sub },
    select: { email: true },
    orderBy: { email: "asc" },
  });
  return (
    <div>
      <PageHeader
        title="Inbox"
        description="All mail from your mailboxes in one place, Spam included. Answer straight from the mailbox it came to."
      />
      <InboxClient mailboxes={accounts.map((a) => a.email)} />
    </div>
  );
}
