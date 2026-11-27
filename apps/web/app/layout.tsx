import type { Metadata, Viewport } from 'next';
import './globals.css';
import { Shell } from '@/components/shell';
import { I18nProvider } from '@/lib/i18n';

export const metadata: Metadata = {
  title: 'Niuma Bot',
  description: '可自定义模型的 AI 同事',
  manifest: '/manifest.webmanifest',
  appleWebApp: { capable: true, title: 'Niuma Bot', statusBarStyle: 'default' },
  icons: {
    icon: { url: '/icon.png', type: 'image/png', sizes: '64x64' },
    apple: '/apple-touch-icon.png',
  },
};

export const viewport: Viewport = {
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f6f6f7' },
    { media: '(prefers-color-scheme: dark)', color: '#1c1c1f' },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        <I18nProvider>
          <Shell>{children}</Shell>
        </I18nProvider>
      </body>
    </html>
  );
}
