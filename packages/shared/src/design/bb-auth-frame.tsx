// BBAuthFrame: the ground and the card that the sign-in pages stand in, with room for something beside the card.
import type { ReactNode } from 'react'

interface BBAuthFrameProps {
  /** Stands above the line in the card, usually the mark of the product. */
  header: ReactNode
  children: ReactNode
  /** The widest the card gets, in px. */
  width?: number
  /** Stands beside the card on a wide window; a narrow one leaves it out. */
  aside?: ReactNode
}

export function BBAuthFrame({ header, children, width = 448, aside }: BBAuthFrameProps) {
  const hasAside = aside != null
  const card = (
    <div
      className={`bb-auth-card w-full bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden${hasAside ? ' mx-auto' : ''}`}
      style={{ maxWidth: width }}
    >
      <div className="px-5 py-4 sm:px-xl sm:py-lg border-b border-line">{header}</div>
      <div className="px-5 py-4 sm:px-xl sm:py-lg">{children}</div>
    </div>
  )

  return (
    <div className="bb-auth-ground min-h-dvh w-full flex flex-col items-center justify-center bg-paper px-4 py-6 sm:p-xl text-ink">
      {hasAside ? (
        <div className="grid md:grid-cols-2 gap-10 items-center max-w-[60rem] w-full">
          {card}
          <div className="hidden md:block">{aside}</div>
        </div>
      ) : (
        card
      )}
    </div>
  )
}
