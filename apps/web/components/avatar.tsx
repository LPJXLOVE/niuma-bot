'use client';
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';

const liveAvatars = new Set<HTMLElement>();
let pointerRaf = 0;
let lastPointer: { x: number; y: number } | null = null;

function updateLiveGaze() {
  pointerRaf = 0;
  for (const el of liveAvatars) {
    if (!lastPointer) {
      el.style.removeProperty('--avatar-look-x');
      el.style.removeProperty('--avatar-look-y');
      continue;
    }
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const dx = lastPointer.x - cx;
    const dy = lastPointer.y - cy;
    const dist = Math.hypot(dx, dy);
    const radius = Math.max(r.width * 3.5, 220);
    const strength = Math.min(1, dist / radius);
    const nx = dist > 0.5 ? (dx / dist) * strength : 0;
    const ny = dist > 0.5 ? (dy / dist) * strength : 0;
    el.style.setProperty('--avatar-look-x', `${(nx * 18).toFixed(1)}%`);
    el.style.setProperty('--avatar-look-y', `${(ny * 26).toFixed(1)}%`);
  }
}

function onWindowPointerMove(e: PointerEvent) {
  lastPointer = { x: e.clientX, y: e.clientY };
  if (!pointerRaf) pointerRaf = requestAnimationFrame(updateLiveGaze);
}

function onWindowPointerLeave() {
  lastPointer = null;
  if (!pointerRaf) pointerRaf = requestAnimationFrame(updateLiveGaze);
}

function useAvatarGaze(enabled: boolean) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const el = ref.current;
    if (!el) return;
    if (liveAvatars.size === 0) {
      window.addEventListener('pointermove', onWindowPointerMove, { passive: true });
      document.addEventListener('pointerleave', onWindowPointerLeave);
    }
    liveAvatars.add(el);
    return () => {
      liveAvatars.delete(el);
      el.style.removeProperty('--avatar-look-x');
      el.style.removeProperty('--avatar-look-y');
      if (liveAvatars.size === 0) {
        window.removeEventListener('pointermove', onWindowPointerMove);
        document.removeEventListener('pointerleave', onWindowPointerLeave);
        if (pointerRaf) {
          cancelAnimationFrame(pointerRaf);
          pointerRaf = 0;
        }
      }
    };
  }, [enabled]);
  return ref;
}

const PALETTE = ['#12a594', '#3b82f6', '#8b5cf6', '#ec4899', '#f97316', '#eab308', '#ef4444', '#06b6d4', '#64748b'];

type HornStyle = 'classic' | 'wide' | 'stubby' | 'perky';
type ManeStyle = 'tuft' | 'wave' | 'crest';

const HORN_PATHS: Record<HornStyle, [string, string]> = {
  classic: [
    'M19 24 C10 21 8 13 13 9 C15.5 7 17.5 9.5 16.5 12.5 C15.8 15 18 17.5 23 19 Z',
    'M45 24 C54 21 56 13 51 9 C48.5 7 46.5 9.5 47.5 12.5 C48.2 15 46 17.5 41 19 Z',
  ],
  wide: [
    'M18 25 C8 24 5 17 8 11 C10 8.5 13 10.5 12.5 13.5 C12.2 16.5 16 19 22 20 Z',
    'M46 25 C56 24 59 17 56 11 C54 8.5 51 10.5 51.5 13.5 C51.8 16.5 48 19 42 20 Z',
  ],
  stubby: [
    'M19 24 C13 22 11 16 14.5 13 C17 11 19.5 13.5 19.5 16 C20 17.5 21.5 19 24 19.5 Z',
    'M45 24 C51 22 53 16 49.5 13 C47 11 44.5 13.5 44.5 16 C44 17.5 42.5 19 40 19.5 Z',
  ],
  perky: [
    'M20 23 C14 19 13 11 17 8 C19.2 6.8 21 9 20 12.5 C19.5 15 21.5 17.5 25 19 Z',
    'M44 23 C50 19 51 11 47 8 C44.8 6.8 43 9 44 12.5 C44.5 15 42.5 17.5 39 19 Z',
  ],
};

const MANE_PATHS: Record<ManeStyle, string> = {
  tuft: 'M26 19 C26.5 11.5 32.5 8 37.5 11.5 C35 12.5 34.5 14.5 36.5 17.5 C33.5 17.5 30 18.5 26 19 Z',
  wave: 'M25 19 C27 11 35 8.5 39 13 C36.5 13.5 35.5 15.5 38 18.5 C34 18 29 18.5 25 19 Z',
  crest: 'M27 19 C28 11 32 7.5 36 10.5 C35 13 36 15.5 38 18.5 C34.5 18 30.5 18.5 27 19 Z',
};

type AvatarSpec = {
  labelKey: keyof typeof shellMessages & string;
  color: string;
  light: string;
  visor: string;
  eye: string;
} & ({ species: 'ox'; horns: HornStyle } | { species: 'horse'; mane: ManeStyle });

const BUILTIN_AVATARS = {
  'bot-teal': { species: 'ox', labelKey: 'avatar.bot-teal', color: '#149e8d', light: '#3cd4be', visor: '#0c2420', eye: '#86fae0', horns: 'classic' },
  'bot-blue': { species: 'ox', labelKey: 'avatar.bot-blue', color: '#2e74c8', light: '#5ea4f5', visor: '#0e1d33', eye: '#a3dcff', horns: 'wide' },
  'bot-orange': { species: 'ox', labelKey: 'avatar.bot-orange', color: '#cf642b', light: '#f49257', visor: '#2b160a', eye: '#ffd9ad', horns: 'stubby' },
  'bot-purple': { species: 'ox', labelKey: 'avatar.bot-purple', color: '#7c56bd', light: '#a884e8', visor: '#1c1230', eye: '#e0c4ff', horns: 'perky' },
  'bot-pink': { species: 'ox', labelKey: 'avatar.bot-pink', color: '#c44f85', light: '#ec7eb0', visor: '#2b101e', eye: '#ffc2df', horns: 'perky' },
  'bot-yellow': { species: 'ox', labelKey: 'avatar.bot-yellow', color: '#b5811c', light: '#e5b344', visor: '#291e08', eye: '#ffec9e', horns: 'stubby' },
  'bot-red': { species: 'ox', labelKey: 'avatar.bot-red', color: '#c44949', light: '#ed7474', visor: '#2b1010', eye: '#ffc2c2', horns: 'wide' },
  'bot-gray': { species: 'ox', labelKey: 'avatar.bot-gray', color: '#546475', light: '#7f91a4', visor: '#151b22', eye: '#d2e2f2', horns: 'classic' },
  'horse-teal': { species: 'horse', labelKey: 'avatar.horse-teal', color: '#149e8d', light: '#3cd4be', visor: '#0c2420', eye: '#86fae0', mane: 'tuft' },
  'horse-amber': { species: 'horse', labelKey: 'avatar.horse-amber', color: '#c87228', light: '#f0a050', visor: '#2b180a', eye: '#ffe0b2', mane: 'wave' },
  'horse-blue': { species: 'horse', labelKey: 'avatar.horse-blue', color: '#2e74c8', light: '#5ea4f5', visor: '#0e1d33', eye: '#a3dcff', mane: 'crest' },
  'horse-purple': { species: 'horse', labelKey: 'avatar.horse-purple', color: '#7c56bd', light: '#a884e8', visor: '#1c1230', eye: '#e0c4ff', mane: 'tuft' },
  'horse-pink': { species: 'horse', labelKey: 'avatar.horse-pink', color: '#c44f85', light: '#ec7eb0', visor: '#2b101e', eye: '#ffc2df', mane: 'wave' },
  'horse-gray': { species: 'horse', labelKey: 'avatar.horse-gray', color: '#546475', light: '#7f91a4', visor: '#151b22', eye: '#d2e2f2', mane: 'crest' },
} as const satisfies Record<string, AvatarSpec>;

type BuiltinAvatar = keyof typeof BUILTIN_AVATARS;
const builtinNames = Object.keys(BUILTIN_AVATARS) as BuiltinAvatar[];

function hash(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return Math.abs(h);
}

function NiumaCharacter({ spec }: { spec: AvatarSpec }) {
  const gradId = useId();
  return (
    <span className="builtin-avatar-body">
      <svg viewBox="0 0 64 64" className="builtin-avatar-svg" aria-hidden="true">
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={spec.light} />
            <stop offset="100%" stopColor={spec.color} />
          </linearGradient>
        </defs>
        {spec.species === 'ox' ? (
          <>
            {/* Ox horns */}
            <path d={HORN_PATHS[spec.horns][0]} fill={`url(#${gradId})`} />
            <path d={HORN_PATHS[spec.horns][1]} fill={`url(#${gradId})`} />
            {/* Side ears */}
            <path d="M13 31.5 C10 32 8.8 34 8.8 36.5 C8.8 39 10 41 13 41.5 Z" fill={`url(#${gradId})`} />
            <path d="M51 31.5 C54 32 55.2 34 55.2 36.5 C55.2 39 54 41 51 41.5 Z" fill={`url(#${gradId})`} />
            {/* Ox robot head */}
            <circle cx="32" cy="36.5" r="19" fill={`url(#${gradId})`} />
          </>
        ) : (
          <>
            {/* Pointed horse ears */}
            <path d="M18.5 24 L13.5 9.5 Q13 7 15.8 8.2 L25 18.5 Z" fill={`url(#${gradId})`} />
            <path d="M45.5 24 L50.5 9.5 Q51 7 48.2 8.2 L39 18.5 Z" fill={`url(#${gradId})`} />
            {/* Subtle inner ears */}
            <path d="M19 21.5 L16 11.8 L22.5 18.5 Z" fill={spec.visor} fillOpacity="0.32" />
            <path d="M45 21.5 L48 11.8 L41.5 18.5 Z" fill={spec.visor} fillOpacity="0.32" />
            {/* Horse robot head (slightly elongated oval) */}
            <ellipse cx="32" cy="37" rx="18" ry="19.5" fill={`url(#${gradId})`} />
            {/* Forelock / mane tuft */}
            <path d={MANE_PATHS[spec.mane]} fill={spec.light} />
          </>
        )}
        {/* Dark visor */}
        <rect
          x="18"
          y="28"
          width="28"
          height="17"
          rx="8.5"
          fill={spec.visor}
          stroke="#ffffff"
          strokeOpacity="0.16"
          strokeWidth="1.2"
        />
        {spec.species === 'horse' && (
          <>
            {/* Subtle cute horse muzzle dots */}
            <circle cx="28.8" cy="50" r="1.35" fill={spec.visor} fillOpacity="0.38" />
            <circle cx="35.2" cy="50" r="1.35" fill={spec.visor} fillOpacity="0.38" />
          </>
        )}
      </svg>
      <span className="builtin-avatar-gaze">
        <span className="builtin-avatar-eyes"><i /><i /></span>
      </span>
    </span>
  );
}

export function TeamAvatar({ id, size = 28 }: { id: string; size?: number }) {
  const seed = hash(id);
  const oxList = builtinNames.filter((k) => BUILTIN_AVATARS[k].species === 'ox');
  const horseList = builtinNames.filter((k) => BUILTIN_AVATARS[k].species === 'horse');
  const oxSpec = BUILTIN_AVATARS[oxList[seed % oxList.length]];
  const horseSpec = BUILTIN_AVATARS[horseList[seed % horseList.length]];
  return (
    <span
      className="team-avatar builtin-avatar builtin-avatar-live"
      style={{
        width: size,
        height: size,
        '--avatar-color': oxSpec.color,
        '--avatar-eye': oxSpec.eye,
        '--avatar-phase': `-${seed % 6000}ms`,
      } as CSSProperties}
      aria-hidden="true"
    >
      <NiumaCharacter spec={horseSpec} />
      <NiumaCharacter spec={oxSpec} />
    </span>
  );
}

/**
 * 圆形头像。avatar 取值：
 * - "img:<name>" → 内置牛马机器人矢量头像或旧版图片
 * - 其他 → emoji，底色由 Bot id 决定
 */
export function Avatar({ id, emoji, size = 40, busy, animated, working }: {
  id: string; emoji: string; size?: number; busy?: boolean; animated?: boolean; working?: boolean;
}) {
  const img = emoji.startsWith('img:') ? emoji.slice(4) : null;
  const builtin = img && Object.hasOwn(BUILTIN_AVATARS, img) ? BUILTIN_AVATARS[img as BuiltinAvatar] : null;
  const seed = hash(id);
  const color = PALETTE[seed % PALETTE.length];
  const isLive = Boolean(builtin && (animated || working));
  const gazeRef = useAvatarGaze(isLive);
  const [booping, setBooping] = useState(false);

  const triggerBoop = () => {
    if (!isLive) return;
    setBooping(false);
    requestAnimationFrame(() => setBooping(true));
  };

  return (
    <span
      className={`relative block shrink-0${working ? ' avatar-working' : ''}${booping ? ' avatar-boop' : ''}`}
      style={{ width: size, height: size }}
      onClick={isLive ? triggerBoop : undefined}
      onAnimationEnd={booping ? () => setBooping(false) : undefined}
    >
      {builtin ? (
        <span
          ref={gazeRef}
          className={`builtin-avatar${isLive ? ' builtin-avatar-live' : ''}`}
          style={{
            '--avatar-color': builtin.color,
            '--avatar-eye': builtin.eye,
            '--avatar-phase': `-${(seed % 5900) + 100}ms`,
          } as CSSProperties}
          aria-hidden="true"
        >
          <NiumaCharacter spec={builtin} />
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
      {busy && <span className="avatar-busy-dot absolute -right-0.5 -bottom-0.5 size-3 animate-pulse rounded-full border-2 border-sidebar bg-accent" />}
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
