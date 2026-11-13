const PALETTE = ['#12a594', '#3b82f6', '#8b5cf6', '#ec4899', '#f97316', '#eab308', '#ef4444', '#06b6d4', '#64748b'];

/** 内置头像（public/avatars/*.png，由本机 Codex 生成） */
export const AVATAR_IMAGES = ['bot-teal', 'bot-blue', 'bot-orange', 'bot-purple', 'bot-pink', 'bot-yellow', 'bot-red', 'bot-gray'] as const;
export const avatarSrc = (name: string) => `/avatars/${name}.png`;

function hash(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return Math.abs(h);
}

/**
 * 圆形头像。avatar 取值：
 * - "img:<name>" → 内置图片头像
 * - 其他 → emoji，底色由 Bot id 决定
 */
export function Avatar({ id, emoji, size = 40, busy }: { id: string; emoji: string; size?: number; busy?: boolean }) {
  const img = emoji.startsWith('img:') ? emoji.slice(4) : null;
  const color = PALETTE[hash(id) % PALETTE.length];
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      {img ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={avatarSrc(img)} alt="" width={size} height={size} className="size-full rounded-full object-cover" draggable={false} />
      ) : (
        <div
          className="flex size-full items-center justify-center rounded-full"
          style={{ background: `color-mix(in srgb, ${color} 18%, var(--panel))`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 30%, transparent)`, fontSize: size * 0.5 }}
        >
          {emoji}
        </div>
      )}
      {busy && <span className="absolute -right-0.5 -bottom-0.5 size-3 animate-pulse rounded-full border-2 border-sidebar bg-accent" />}
    </div>
  );
}

/** 头像选择器：内置图片 + 自定义 emoji */
export function AvatarPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const isImg = value.startsWith('img:');
  return (
    <div className="flex flex-wrap items-center gap-2">
      {AVATAR_IMAGES.map((n) => (
        <button
          key={n}
          type="button"
          onClick={() => onChange(`img:${n}`)}
          className={`rounded-full p-0.5 transition ${value === `img:${n}` ? 'ring-2 ring-accent' : 'opacity-80 hover:opacity-100'}`}
          aria-label={n}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={avatarSrc(n)} alt="" className="size-11 rounded-full" />
        </button>
      ))}
      <input
        className={`input w-16 text-center text-lg ${!isImg ? 'border-accent' : ''}`}
        placeholder="😀"
        value={isImg ? '' : value}
        onChange={(e) => onChange(e.target.value || 'img:bot-teal')}
        title="或者输入一个 emoji"
      />
    </div>
  );
}
