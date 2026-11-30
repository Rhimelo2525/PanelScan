import { Flame } from "lucide-react"

import { cn } from "@/lib/utils"

export function BestSellerBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex w-fit items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 text-[11px] font-semibold tracking-tight text-amber-700 whitespace-nowrap dark:border-amber-400/35 dark:bg-amber-400/15 dark:text-amber-300",
        className,
      )}
      title="Top-selling product based on recorded sales volume"
    >
      <Flame className="size-3 shrink-0 fill-current" aria-hidden="true" />
      Best Seller
    </span>
  )
}
