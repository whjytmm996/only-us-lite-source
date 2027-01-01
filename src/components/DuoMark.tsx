/**
 * Only Us 双人视觉符号：同一块屏幕里的两个人。
 * 顶栏品牌、进房入口/帮助、设置品牌条、房间等待双座共用同一组几何语言。
 */
export function DuoMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 32 32"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3.5" y="5.5" width="25" height="17" rx="5" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="11.2" cy="11.9" r="2.2" fill="currentColor" />
      <circle cx="20.8" cy="11.9" r="2.2" fill="currentColor" />
      <path d="M7.6 19.1c.6-2.2 2-3.4 3.6-3.4s3 1.2 3.6 3.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M17.2 19.1c.6-2.2 2-3.4 3.6-3.4s3 1.2 3.6 3.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}
