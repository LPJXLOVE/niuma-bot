'use client';
import { useParams, useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { settingsTab } from '@/components/bot-settings';

/** 旧地址：Bot 设置现在在对话右侧的面板里打开，这里跳过去（保留 ?tab= 指定的页签） */
export default function BotSettingsRedirect() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  useEffect(() => {
    const tab = settingsTab(new URLSearchParams(window.location.search).get('tab')) ?? '基本设置';
    router.replace(`/b/${id}?settings=${encodeURIComponent(tab)}`);
  }, [id, router]);
  return <div className="p-6 text-muted">正在打开设置…</div>;
}
