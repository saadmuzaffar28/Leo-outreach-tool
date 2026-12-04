import { getSession } from "@/lib/auth";
import { AppShell } from "@/components/app-shell";
import { ToastProvider } from "@/components/sms/toast";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();

  return (
    <ToastProvider>
      <AppShell email={session?.email ?? null}>{children}</AppShell>
    </ToastProvider>
  );
}
