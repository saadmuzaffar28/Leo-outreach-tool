import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Leo Outreach CRM",
  description: "RCM outreach email and SMS campaigns for Leo",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* Loaded with a plain stylesheet link rather than next/font so a font
            CDN outage can never fail a production build. If the request fails
            the stack in tailwind.config.ts falls back to the system UI font. */}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap"
          rel="stylesheet"
        />
      </head>
      <body className="min-h-screen bg-slate-50">{children}</body>
    </html>
  );
}
