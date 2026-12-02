type P = { className?: string };
const base = (d: React.ReactNode, vb = '0 0 24 24') =>
  function Icon({ className = 'size-[18px]' }: P) {
    return (
      <svg viewBox={vb} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
        {d}
      </svg>
    );
  };

export const SearchIcon = base(<><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>);
export const PlusIcon = base(<path d="M12 5v14M5 12h14" />);
export const BotIcon = base(<><rect x="4.5" y="7" width="15" height="13" rx="3" /><path d="M12 7V3.5M10 3.5h4M2 12v3M22 12v3M8.5 12v1M15.5 12v1M10 16.5h4" /></>);
export const GroupChatIcon = base(<><path d="M5 4h10a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H8l-4 3v-3.2A3 3 0 0 1 2 12V7a3 3 0 0 1 3-3Z" /><path d="M21 10.5a3 3 0 0 1 1 2.2v3.8a3 3 0 0 1-2 2.8V22l-4-2.5h-3a3 3 0 0 1-2.5-1.3M7 9.5h6" /></>);
export const SendIcon = base(<path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" />);
export const StopIcon = ({ className = 'size-3.5' }: P) => <svg viewBox="0 0 24 24" className={className} fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5" /></svg>;
export const GearIcon = base(<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" /></>);
export const ChipIcon = base(<><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></>);
export const FileIcon = base(<><path d="M6 3h8l4 4v14H6zM14 3v5h4" /><path d="M9 13h6m-6 4h4" /></>);
export const FolderIcon = base(<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />);
export const BackIcon = base(<path d="M15 18 9 12l6-6" />);
export const HistoryIcon = base(<><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5M12 7v5l3 2" /></>);
export const EditIcon = base(<><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></>);
export const TrashIcon = base(<><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" /></>);
export const CheckIcon = base(<path d="m5 12 5 5L20 7" />);
export const XIcon = base(<path d="M18 6 6 18M6 6l12 12" />);
export const ChevronIcon = base(<path d="m9 18 6-6-6-6" />);
export const BoltIcon = base(<path d="M13 2 3 14h9l-1 8 10-12h-9Z" />);
export const ClockIcon = base(<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>);
export const BellIcon = base(<><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></>);
export const MonitorIcon = base(<><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></>);
export const ExpandIcon = base(<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />);
export const ShrinkIcon = base(<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />);
export const RefreshIcon = base(<><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></>);
export const KeyIcon = base(<><circle cx="7.5" cy="15.5" r="4.5" /><path d="m10.7 12.3 9.8-9.8M17 6l3 3M14.5 8.5l2 2" /></>);
export const MailIcon = base(<><rect x="2" y="4" width="20" height="16" rx="2" /><path d="m22 7-10 6L2 7" /></>);
export const ChevronDownIcon = base(<path d="m6 9 6 6 6-6" />);
export const UsersIcon = base(<><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></>);
export const GridIcon = base(<><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>);
export const ShareIcon = base(<><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" /><path d="m16 6-4-4-4 4M12 2v13" /></>);
export const ExternalIcon = base(<><path d="M15 3h6v6M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></>);
export const CopyIcon = base(<><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></>);
export const PlugIcon = base(<><path d="M9 7V3M15 7V3" /><path d="M6 7h12v4a6 6 0 0 1-12 0z" /><path d="M12 17v4" /></>);
export const ChartIcon = base(<><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></>);
export const ListIcon = base(<><path d="M9 6h11M9 12h11M9 18h11" /><circle cx="4.5" cy="6" r="1" /><circle cx="4.5" cy="12" r="1" /><circle cx="4.5" cy="18" r="1" /></>);
export const UserIcon = base(<><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>);
export const LogoutIcon = base(<><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" /><path d="M10 17l-5-5 5-5M5 12h11" /></>);
export const CommandIcon = base(<path d="M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z" />);
export const MoreIcon = base(<><circle cx="5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="19" cy="12" r="1.2" /></>);
export const PinIcon = base(<><path d="M9 4h6l-1 6 4 4H6l4-4z" /><path d="M12 14v7" /></>);
export const BellOffIcon = base(<><path d="M9.5 20a2.5 2.5 0 0 0 5 0" /><path d="M18 14V10a6 6 0 0 0-9.3-5" /><path d="M6 8.6V14l-2 3h13" /><path d="M3 3l18 18" /></>);
export const ArchiveIcon = base(<><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" /></>);
export const StarIcon = base(<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z" />);
export const QuoteIcon = base(<><path d="M7 7h4v4c0 3-1.5 5-4 6" /><path d="M14 7h4v4c0 3-1.5 5-4 6" /></>);
export const FlowIcon = base(<><rect x="3" y="4" width="6" height="6" rx="1.5" /><rect x="15" y="14" width="6" height="6" rx="1.5" /><path d="M9 7h4a2 2 0 0 1 2 2v5" /></>);
export const DownloadIcon = base(<path d="M12 3v12m-4-4 4 4 4-4M5 17v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2" />);
export const PlayIcon = ({ className = 'size-4' }: P) => <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden><path d="M7.5 5.6c0-1.1 1.2-1.8 2.2-1.2l9.5 6.4c.8.5.8 1.9 0 2.4l-9.5 6.4c-1 .6-2.2-.1-2.2-1.2V5.6Z" /></svg>;
export const PauseIcon = ({ className = 'size-4' }: P) => <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden><rect x="6" y="4.5" width="4.5" height="15" rx="1.5" /><rect x="13.5" y="4.5" width="4.5" height="15" rx="1.5" /></svg>;
export const VolumeIcon = base(<><path d="M11 5 6 9H3v6h3l5 4V5Z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" /></>);
export const VolumeMuteIcon = base(<><path d="M11 5 6 9H3v6h3l5 4V5Z" /><path d="m22 9-6 6M16 9l6 6" /></>);
export const ZoomInIcon = base(<><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5M11 8v6M8 11h6" /></>);
export const ZoomOutIcon = base(<><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5M8 11h6" /></>);
export const VideoIcon = base(<><rect x="2.5" y="5.5" width="14" height="13" rx="2" /><path d="m16.5 10 5-3v10l-5-3" /></>);
export const AudioWaveIcon = base(<path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10v4" />);
export const ImageIcon = base(<><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8.5" cy="9.5" r="1.5" /><path d="m21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L6 19" /></>);
export const SmartphoneIcon = base(<><rect x="6" y="2.5" width="12" height="19" rx="2.5" /><path d="M11 18h2" /></>);
export const ScreenWakeIcon = base(
  <>
    <path d="M12 3v8" />
    <path d="M7.05 6.45a7 7 0 1 0 9.9 0" />
  </>,
);
export const ScreenOffIcon = base(
  <>
    <rect x="5" y="11" width="14" height="10" rx="2.5" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    <circle cx="12" cy="16" r="1.1" fill="currentColor" stroke="none" />
  </>,
);
