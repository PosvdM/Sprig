import type { SVGProps } from 'react'

export function SprigMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      {/* Main upright stem curving gently like a fresh branch */}
      <path
        d="M11.5 23.5V11.2C11.5 8.1 13.4 5.5 16.5 4.4"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      {/* Secondary diverging fork echoing branching conversations */}
      <path
        d="M11.5 16.8C11.5 13.8 14.1 12.1 18.2 11.4"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
      {/* Tender upper leaf */}
      <path
        d="M16.4 4.5C19.8 3.7 22.3 5.1 22.5 8.1C19.5 8.8 16.9 7.6 16.4 4.5Z"
        fill="currentColor"
        fillOpacity="0.18"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      {/* Side leaf bud */}
      <path
        d="M18.1 11.4C20.9 10.9 23.1 12.2 23 14.7C20.5 15.2 18.4 14 18.1 11.4Z"
        fill="currentColor"
        fillOpacity="0.32"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      {/* Subtle left sprouting leaf */}
      <path
        d="M11.4 12.6C8.3 12.4 6.2 10.7 6.3 7.9C9.1 8 11.2 9.6 11.4 12.6Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      {/* Root anchor node */}
      <circle cx="11.5" cy="23.2" r="1.7" fill="currentColor" />
    </svg>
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
