import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

function Icon({ size = 16, children, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      {children}
    </svg>
  )
}

export const FilesIcon = (p: IconProps) => (
  <Icon {...p}><path d="M4 4h6l2 3h8v13H4z" /></Icon>
)
export const GitIcon = (p: IconProps) => (
  <Icon {...p}><circle cx="6" cy="6" r="2.2" /><circle cx="6" cy="18" r="2.2" /><circle cx="18" cy="9" r="2.2" /><path d="M6 8.2v7.6M18 11.2c0 3-4 2.4-6 4.4" /></Icon>
)
export const SearchIcon = (p: IconProps) => (
  <Icon {...p}><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></Icon>
)
export const AgentsIcon = (p: IconProps) => (
  <Icon {...p}><rect x="4" y="7" width="16" height="12" rx="3" /><path d="M12 3v4M9 13h.01M15 13h.01M9.5 16.5h5" /></Icon>
)
export const ChatIcon = (p: IconProps) => (
  <Icon {...p}><path d="M20 15a3 3 0 0 1-3 3H8l-4 3V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3z" /></Icon>
)
export const PlayIcon = (p: IconProps) => (
  <Icon {...p}><path d="M7 4l12 8-12 8z" /></Icon>
)
export const StopIcon = (p: IconProps) => (
  <Icon {...p}><rect x="6" y="6" width="12" height="12" rx="2" /></Icon>
)
export const RefreshIcon = (p: IconProps) => (
  <Icon {...p}><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v4h-4" /></Icon>
)
export const TerminalIcon = (p: IconProps) => (
  <Icon {...p}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9l3 3-3 3M13 15h4" /></Icon>
)
export const SettingsIcon = (p: IconProps) => (
  <Icon {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2 2 2 0 1 1-4 0 1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 4.6 15a2 2 0 1 1 0-4 1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 11.5 4a2 2 0 1 1 4 0 1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 19.4 11a2 2 0 1 1 0 4z" /></Icon>
)
export const ShieldIcon = (p: IconProps) => (
  <Icon {...p}><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" /></Icon>
)
export const PlusIcon = (p: IconProps) => (
  <Icon {...p}><path d="M12 5v14M5 12h14" /></Icon>
)
export const CloseIcon = (p: IconProps) => (
  <Icon {...p}><path d="M6 6l12 12M18 6L6 18" /></Icon>
)
export const SunIcon = (p: IconProps) => (
  <Icon {...p}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4" /></Icon>
)
export const MoonIcon = (p: IconProps) => (
  <Icon {...p}><path d="M20 14a8 8 0 1 1-9.9-9.7A7 7 0 0 0 20 14z" /></Icon>
)
export const LogoutIcon = (p: IconProps) => (
  <Icon {...p}><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 8l-4 4 4 4M6 12h10" /></Icon>
)
export const CheckIcon = (p: IconProps) => (
  <Icon {...p}><path d="M5 12.5l4.5 4.5L19 7" /></Icon>
)
export const AlertIcon = (p: IconProps) => (
  <Icon {...p}><path d="M12 4l9 16H3z" /><path d="M12 10v4M12 17h.01" /></Icon>
)
export const ChevronIcon = (p: IconProps) => (
  <Icon {...p}><path d="M9 6l6 6-6 6" /></Icon>
)
export const EyeIcon = (p: IconProps) => (
  <Icon {...p}><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z" /><circle cx="12" cy="12" r="2.5" /></Icon>
)
export const CodeIcon = (p: IconProps) => (
  <Icon {...p}><path d="M9 8l-4 4 4 4M15 8l4 4-4 4" /></Icon>
)
export const BranchIcon = (p: IconProps) => (
  <Icon {...p}><circle cx="7" cy="6" r="2" /><circle cx="7" cy="18" r="2" /><circle cx="17" cy="8" r="2" /><path d="M7 8v8M17 10c0 4-6 2-8 6" /></Icon>
)
export const UsageIcon = (p: IconProps) => (
  <Icon {...p}><path d="M4 19V5M4 19h16" /><path d="M8 16v-4M12 16V8M16 16v-6" /></Icon>
)
export const MenuIcon = (p: IconProps) => (
  <Icon {...p}><path d="M4 7h16M4 12h16M4 17h16" /></Icon>
)
export const DownloadIcon = (p: IconProps) => (
  <Icon {...p}><path d="M12 4v10M8 11l4 4 4-4M5 19h14" /></Icon>
)
export const UploadIcon = (p: IconProps) => (
  <Icon {...p}><path d="M12 20V10M8 13l4-4 4 4M5 5h14" /></Icon>
)
export const ArtifactIcon = (p: IconProps) => (
  <Icon {...p}><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v5h5M12 11v6M9 14h6" /></Icon>
)

export const TrashIcon = (p: IconProps) => (
  <Icon {...p}><path d="M3 6h18M17 6l-5-5h-6l5-5M9 6l-3 9h6l3-9M9 6l3 9h-6l-3-9" /></Icon>
)
