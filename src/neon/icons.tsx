import type { ImgHTMLAttributes, SVGProps } from 'react'
import sprigAppIcon from '../assets/sprig-app.svg'
import sprigAppSmallIcon from '../assets/sprig-app-small.svg'

export interface SprigMarkProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  variant?: 'small' | 'large'
}

export function SprigMark({
  variant,
  width = 24,
  height,
  alt = '',
  className,
  draggable = false,
  ...props
}: SprigMarkProps) {
  const resolvedHeight = height ?? width
  const numericSize = Number(width)
  const useLarge = variant ? variant === 'large' : Number.isFinite(numericSize) && numericSize >= 40
  const decorative = alt === ''
  return (
    <img
      src={useLarge ? sprigAppIcon : sprigAppSmallIcon}
      width={width}
      height={resolvedHeight}
      alt={alt}
      aria-hidden={decorative ? true : undefined}
      draggable={draggable}
      className={className ? `sn-sprig-mark ${className}` : 'sn-sprig-mark'}
      {...props}
    />
  )
}

export function GeminiSparkIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <path
        d="M9 1.6C9.5 5.4 12.6 8.5 16.4 9C12.6 9.5 9.5 12.6 9 16.4C8.5 12.6 5.4 9.5 1.6 9C5.4 8.5 8.5 5.4 9 1.6Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function BranchTwigIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <circle cx="6" cy="4.5" r="2" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="6" cy="15.5" r="2" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="14.5" cy="9.5" r="2" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M6 6.5V13.5M6 12C6 10.3 7.4 9.5 9.6 9.5H12.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  )
}
