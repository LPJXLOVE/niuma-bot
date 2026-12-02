'use client';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from './api';

export interface PublicBranding {
  appName: string;
  logoUrl: string;
  faviconUrl: string;
  loginSubtitle: string;
  supportUrl: string;
  hidePoweredBy: boolean;
  whiteLabelEnabled: boolean;
  edition: 'community' | 'managed_cloud' | 'enterprise' | 'oem';
}

export const DEFAULT_BRANDING: PublicBranding = {
  appName: 'Niuma Bot',
  logoUrl: '/logo.png',
  faviconUrl: '/icon.png',
  loginSubtitle: '',
  supportUrl: '',
  hidePoweredBy: false,
  whiteLabelEnabled: false,
  edition: 'community',
};

interface BrandingContextValue {
  branding: PublicBranding;
  loaded: boolean;
  refreshBranding: () => Promise<PublicBranding>;
}

const BrandingContext = createContext<BrandingContextValue>({
  branding: DEFAULT_BRANDING,
  loaded: false,
  refreshBranding: async () => DEFAULT_BRANDING,
});

function applyDocumentBranding(b: PublicBranding) {
  if (typeof document === 'undefined') return;
  if (b.appName) document.title = b.appName;
  if (b.faviconUrl) {
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      document.head.appendChild(link);
    }
    if (link.getAttribute('href') !== b.faviconUrl) {
      link.setAttribute('href', b.faviconUrl);
    }
  }
}

export function BrandingProvider({ children }: { children: React.ReactNode }) {
  const [branding, setBranding] = useState<PublicBranding>(DEFAULT_BRANDING);
  const [loaded, setLoaded] = useState(false);

  const refreshBranding = useCallback(async () => {
    try {
      const next = await api<PublicBranding>('/api/branding');
      const merged: PublicBranding = { ...DEFAULT_BRANDING, ...next };
      setBranding(merged);
      applyDocumentBranding(merged);
      return merged;
    } catch {
      return DEFAULT_BRANDING;
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refreshBranding();
  }, [refreshBranding]);

  return (
    <BrandingContext.Provider value={{ branding, loaded, refreshBranding }}>
      {children}
    </BrandingContext.Provider>
  );
}

export function useBranding() {
  return useContext(BrandingContext);
}
