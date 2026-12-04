// The Station product icon, drawn inline. Same tile, radius, "b" and round badge as BBProductIcon
// (Drive, Pass); only the glyph on the badge differs. Fixed brand colours, like the other marks.
const AMBER = '#F5B800'
const INK = '#1A1714'
const B_GLYPH_PATH =
  'M754 -19Q663 -19 600.0 12.0Q537 43 497.5 88.5Q458 134 437 179H423V0H128V1490H428V930H437Q457 974 495.5 1021.0Q534 1068 597.5 1100.0Q661 1132 756 1132Q880 1132 983.0 1068.0Q1086 1004 1147.5 876.0Q1209 748 1209 557Q1209 371 1149.0 242.5Q1089 114 986.0 47.5Q883 -19 754 -19ZM662 222Q779 222 840.5 316.0Q902 410 902 558Q902 705 841.0 798.5Q780 892 662 892Q546 892 483.5 801.0Q421 710 421 558Q421 406 484.0 314.0Q547 222 662 222Z'

export function StationMark({ size = 32, title }: { size?: number; title?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      style={{ flex: 'none' }}
    >
      {title && <title>{title}</title>}
      <rect width="512" height="512" rx="102" fill={AMBER} />
      <g fill={INK} transform="translate(116.8 360.7) scale(0.1723 -0.1723)">
        <path d={B_GLYPH_PATH} />
      </g>
      <circle cx="378" cy="378" r="104" fill={AMBER} />
      <circle cx="378" cy="378" r="88" fill={INK} />
      <g
        transform="translate(326 326) scale(4.3333)"
        stroke={AMBER}
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M5.5 4.5h13a3.5 3.5 0 0 1 3.5 3.5v8a3.5 3.5 0 0 1-3.5 3.5h-13A3.5 3.5 0 0 1 2 16V8a3.5 3.5 0 0 1 3.5-3.5zM6.5 14h4.5M16.5 14h0" />
      </g>
    </svg>
  )
}
