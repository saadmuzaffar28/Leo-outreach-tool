import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { LoginForm } from "@/components/login-form";
import { BrandMark, BrandWordmark } from "@/components/brand-logo";

export default async function LoginPage() {
  const session = await getSession();
  if (session) redirect("/dashboard");

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <BrandMark className="mx-auto mb-3 h-16 w-16" />
          <h1 className="text-xl font-bold text-slate-900">
            <BrandWordmark className="text-[26px]" /> <span className="sr-only">Outreach</span>
          </h1>
          <p className="mt-1 text-sm text-slate-500">Sign in to manage your outreach</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <LoginForm />
        </div>
      </div>
    </div>
  );
}