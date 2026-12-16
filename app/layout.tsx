import type { Metadata } from 'next'
import { Poppins } from 'next/font/google'
import { Analytics } from '@vercel/analytics/next'
import './globals.css'
import { DemoStoreProvider } from '@/lib/demo-store'
import { AuthProvider } from '@/components/auth-provider'
import { WorkspaceProvider } from '@/components/workspace-provider'
import { ThemeProvider } from '@/components/theme-provider'
import { RbacGate } from '@/components/rbac-gate'

const poppins = Poppins({
  subsets: ['latin'],
  weight: ['300', '400', '500', '600', '700'],
  variable: '--font-poppins',
  display: 'swap',
})

export const metadata: Metadata = {
  title: 'Mercury Computers Limited — Invoice CRM',
  description: 'Secure invoice review, payment tracking, and customer follow-ups for Mercury Computers Limited',
  applicationName: 'Mercury Invoice CRM',
  generator: 'Next.js',
  // Private internal tool — keep it out of all search engine indexes.
  robots: {
    index: false,
    follow: false,
    nocache: true,
    googleBot: {
      index: false,
      follow: false,
    },
  },
  icons: {
    icon: '/mercury-mark.png',
    apple: '/mercury-mark.png',
  },
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="en" suppressHydrationWarning className={poppins.variable}>
      <body className="antialiased">
        <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} disableTransitionOnChange>
          <AuthProvider><WorkspaceProvider><RbacGate><DemoStoreProvider>{children}</DemoStoreProvider></RbacGate></WorkspaceProvider></AuthProvider>
        </ThemeProvider>
        <Analytics />
      </body>
    </html>
  )
}
