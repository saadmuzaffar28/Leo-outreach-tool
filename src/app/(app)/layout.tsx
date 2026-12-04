import { getSession } from "@/lib/auth";
import { ToastProvider } from "@/components/sms/toast";
import { AppShell } from "@/components/app-shell";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();

  return (
    <ToastProvider>
      <AppShell email={session?.email ?? null}>{children}</AppShell>
    </ToastProvider>
  );
}
