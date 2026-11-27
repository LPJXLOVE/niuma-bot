'use client';
import type { CSSProperties } from 'react';
import { useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';

const PALETTE = ['#12a594', '#3b82f6', '#8b5cf6', '#ec4899', '#f97316', '#eab308', '#ef4444', '#06b6d4', '#64748b'];

const BUILTIN_AVATARS = {
  'bot-teal': { labelKey: 'avatar.bot-teal', color: '#218475', shape: '47% 53% 51% 49% / 58% 45% 55% 42%' },
  'bot-blue': { labelKey: 'avatar.bot-blue', color: '#3875bc', shape: '32% 36% 34% 34% / 40% 38% 37% 35%' },
  'bot-orange': { labelKey: 'avatar.bot-orange', color: '#bc602e', shape: '69% 31% 52% 48% / 62% 58% 42% 38%' },
  'bot-purple': { labelKey: 'avatar.bot-purple', color: '#7858ad', shape: '53% 47% 35% 31% / 62% 59% 34% 31%' },
  'bot-pink': { labelKey: 'avatar.bot-pink', color: '#ab557d', shape: '63% 37% 37% 63% / 53% 43% 57% 47%' },
  'bot-yellow': { labelKey: 'avatar.bot-yellow', color: '#a17421', shape: '50% 50% 47% 53% / 73% 69% 31% 27%' },
  'bot-red': { labelKey: 'avatar.bot-red', color: '#b75050', shape: '50% 50% 36% 36% / 76% 76% 26% 26%' },
  'bot-gray': { labelKey: 'avatar.bot-gray', color: '#596572', shape: '57% 43% 45% 55% / 62% 50% 50% 38%' },
} as const;

type BuiltinAvatar = keyof typeof BUILTIN_AVATARS;
const builtinNames = Object.keys(BUILTIN_AVATARS) as BuiltinAvatar[];

function hash(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return Math.abs(h);
}

function AvatarCharacter() {
  return (
    <span className="builtin-avatar-body">
      <span className="builtin-avatar-gaze">
        <span className="builtin-avatar-eyes"><i /><i /></span>
      </span>
    </span>
  );
}

export function TeamAvatar({ id, size = 28 }: { id: string; size?: number }) {
  const seed = hash(id);
  const { color } = BUILTIN_AVATARS[builtinNames[seed % builtinNames.length]];
  return (
    <span
      className="team-avatar builtin-avatar builtin-avatar-live"
      style={{ width: size, height: size, '--avatar-color': color, '--avatar-phase': `-${seed % 6000}ms` } as CSSProperties}
      aria-hidden="true"
    >
      <AvatarCharacter />
      <AvatarCharacter />
    </span>
  );
}

/**
 * 圆形头像。avatar 取值：
 * - "img:<name>" → 内置头像或旧版图片
 * - 其他 → emoji，底色由 Bot id 决定
 */
export function Avatar({ id, emoji, size = 40, busy, animated, working }: {
  id: string; emoji: string; size?: number; busy?: boolean; animated?: boolean; working?: boolean;
}) {
  const img = emoji.startsWith('img:') ? emoji.slice(4) : null;
  const builtin = img && Object.hasOwn(BUILTIN_AVATARS, img) ? BUILTIN_AVATARS[img as BuiltinAvatar] : null;
  const seed = hash(id);
  const color = PALETTE[seed % PALETTE.length];
  return (
    <span className={`relative block shrink-0${working ? ' avatar-working' : ''}`} style={{ width: size, height: size }}>
      {builtin ? (
        <span
          className={`builtin-avatar${animated || working ? ' builtin-avatar-live' : ''}`}
          style={{
            '--avatar-color': builtin.color,
            '--avatar-shape': builtin.shape,
            '--avatar-phase': `-${(seed % 5900) + 100}ms`,
          } as CSSProperties}
          aria-hidden="true"
        >
          <AvatarCharacter />
        </span>
      ) : img ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={`/avatars/${img}.png`} alt="" width={size} height={size} className="size-full rounded-full object-cover" draggable={false} />
      ) : (
        <span
          className="flex size-full items-center justify-center rounded-full"
          style={{ background: `color-mix(in srgb, ${color} 18%, var(--panel))`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 30%, transparent)`, fontSize: size * 0.5 }}
        >
          {emoji}
        </span>
      )}
      {busy && <span className="absolute -right-0.5 -bottom-0.5 size-3 animate-pulse rounded-full border-2 border-sidebar bg-accent" />}
    </span>
  );
}

/** 头像选择器：内置造型 + 自定义 emoji */
export function AvatarPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useMessages(shellMessages);
  const isImg = value.startsWith('img:');
  return (
    <div className="flex flex-wrap items-center gap-2">
      {builtinNames.map((n) => (
        <button
          key={n}
          type="button"
          onClick={() => onChange(`img:${n}`)}
          className={`rounded-full p-0.5 transition ${value === `img:${n}` ? 'ring-2 ring-accent' : 'opacity-80 hover:opacity-100'}`}
          aria-label={t(BUILTIN_AVATARS[n].labelKey)}
          aria-pressed={value === `img:${n}`}
        >
          <Avatar id={n} emoji={`img:${n}`} size={44} />
        </button>
      ))}
      <input
        className={`input w-16 text-center text-lg ${!isImg ? 'border-accent' : ''}`}
        placeholder="😀"
        value={isImg ? '' : value}
        onChange={(e) => onChange(e.target.value || 'img:bot-teal')}
        title={t('avatar.emojiTitle')}
      />
    </div>
  );
}
