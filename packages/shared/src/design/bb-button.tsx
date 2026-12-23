// The shared BBButton design-system button.
import type { ButtonHTMLAttributes } from 'react'

type Variant = 'amber' | 'default' | 'ghost' | 'danger'
type Size = 'sm' | 'md' | 'lg'

interface BBButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  size?: Size
}

const variantClasses: Record<Variant, string> = {
  amber: 'bg-amber text-on-amber',
  default: 'bg-paper text-ink border border-line',
  ghost: 'bg-transparent text-ink-2',
  danger: 'bg-red-fill text-on-red',
}

// Hover and press, left out while the button is disabled.
const activeClasses: Record<Variant, string> = {
  amber: 'hover:brightness-95 active:brightness-90',
  default: 'hover:bg-paper-2 active:bg-paper-3',
  ghost: 'hover:bg-paper-2 active:bg-paper-3',
  danger: 'hover:brightness-95 active:brightness-90',
}

const sizeClasses: Record<Size, string> = {
  sm: 'px-sm py-xs text-sm rounded-lg',
  md: 'px-md py-sm text-sm rounded-lg',
  lg: 'px-lg py-md text-base rounded-lg',
}

export function BBButton({
  variant = 'default',
  size = 'md',
  className = '',
  children,
  ...props
}: BBButtonProps) {
  return (
    <button
      className={`inline-flex items-center justify-center font-medium transition-all cursor-pointer disabled:cursor-default disabled:opacity-50 ${variantClasses[variant]} ${props.disabled ? '' : activeClasses[variant]} ${sizeClasses[size]} ${className}`}
      {...props}
    >
      {children}
    </button>
  )
}
