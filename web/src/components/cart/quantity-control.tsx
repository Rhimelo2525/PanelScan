import { useEffect, useState } from "react"
import { Minus, Plus } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

interface QuantityControlProps {
  value: number
  onChange: (quantity: number) => void
  min?: number
  max?: number
  disabled?: boolean
  productName: string
  onMaxReached?: () => void
}

export function QuantityControl({
  value,
  onChange,
  min = 0,
  max,
  disabled = false,
  productName,
  onMaxReached,
}: QuantityControlProps) {
  const [draft, setDraft] = useState(String(value))
  const canDecrease = !disabled && value > min
  const isAtMax = max !== undefined && value >= max

  useEffect(() => {
    setDraft(String(value))
  }, [value])

  function handleDecrease() {
    if (!canDecrease) return
    const nextValue = max !== undefined && value > max ? Math.max(min, max) : value - 1
    onChange(nextValue)
  }

  function handleIncrease() {
    if (disabled) return
    if (isAtMax) {
      toast.warning("Maximum available stock reached.")
      onMaxReached?.()
      return
    }
    onChange(value + 1)
  }

  function commitDraft() {
    if (disabled) {
      setDraft(String(value))
      return
    }
    const trimmed = draft.trim()
    if (trimmed === "") {
      setDraft(String(value))
      return
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (Number.isNaN(parsed)) {
      setDraft(String(value))
      return
    }

    let nextValue = parsed
    if (max !== undefined && nextValue > max) {
      nextValue = Math.max(min, max)
      toast.warning("Maximum available stock reached.")
      onMaxReached?.()
    } else if (nextValue < min) {
      nextValue = min
    }

    setDraft(String(nextValue))
    if (nextValue !== value) {
      onChange(nextValue)
    }
  }

  return (
    <div className="inline-flex items-center rounded-lg border border-border bg-background" aria-label={`Quantity for ${productName}`}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="rounded-r-none"
        aria-label={`Decrease ${productName} quantity`}
        disabled={!canDecrease}
        onClick={handleDecrease}
      >
        <Minus aria-hidden="true" />
      </Button>
      <input
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        aria-label={`${productName} quantity`}
        disabled={disabled}
        value={draft}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          const digitsOnly = event.target.value.replace(/\D/g, "")
          setDraft(digitsOnly)
        }}
        onBlur={commitDraft}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault()
            commitDraft()
            event.currentTarget.blur()
          } else if (event.key === "Escape") {
            event.preventDefault()
            setDraft(String(value))
            event.currentTarget.blur()
          }
        }}
        className={cn(
          "w-12 min-w-10 bg-transparent px-1 py-1 text-center text-sm font-semibold tabular-nums text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm",
          disabled && "cursor-not-allowed opacity-50"
        )}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={cn("rounded-l-none", isAtMax && "opacity-50 cursor-not-allowed hover:bg-transparent")}
        aria-label={`Increase ${productName} quantity`}
        aria-disabled={isAtMax || disabled}
        disabled={disabled}
        onClick={handleIncrease}
      >
        <Plus aria-hidden="true" />
      </Button>
    </div>
  )
}
