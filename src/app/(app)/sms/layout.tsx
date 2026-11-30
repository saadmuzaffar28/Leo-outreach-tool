import { SmsSubnav } from "@/components/sms/sms-subnav";

export default function SmsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <SmsSubnav />
      {children}
    </div>
  );
}
