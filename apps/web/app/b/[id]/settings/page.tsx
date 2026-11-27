'use client';
import { useParams, useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { settingsTab } from '@/components/bot-settings';
import { useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';

/** 旧地址：Bot 设置现在在对话右侧的面板里打开，这里跳过去（保留 ?tab= 指定的页签） */
export default function BotSettingsRedirect() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const tc = useMessages(chatMessages);
  useEffect(() => {
    const tab = settingsTab(new URLSearchParams(window.location.search).get('tab')) ?? '基本设置';
    router.replace(`/b/${id}?settings=${encodeURIComponent(tab)}`);
  }, [id, router]);
  return <div className="p-6 text-muted">{tc('settingsRedirect.opening')}</div>;
}
