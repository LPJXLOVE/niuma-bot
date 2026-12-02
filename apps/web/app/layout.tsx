import type { Metadata, Viewport } from 'next';
import './globals.css';
import { Shell } from '@/components/shell';
import { BrandingProvider } from '@/lib/branding';
import { I18nProvider } from '@/lib/i18n';
import { ThemeProvider } from '@/lib/theme';

const THEME_INIT_SCRIPT = `(function(){try{var p=localStorage.getItem('openbot:theme');var t=(p==='light'||p==='dark')?p:(window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t;}catch(e){}})();`;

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
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <ThemeProvider>
          <I18nProvider>
            <BrandingProvider>
              <Shell>{children}</Shell>
            </BrandingProvider>
          </I18nProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
