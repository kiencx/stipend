"use client";
import { useRef, useState } from "react";
import { formatUnits } from "viem";
import { TOKEN_SYMBOL } from "@/lib/config";
import { formatToken, parseTokenInput, tokenInputError } from "@/lib/format";
import { Field, cx, inputClass } from "../ui";

export interface PriceInput {
  readonly text: string;
  readonly setText: (v: string) => void;
  /** Base units; undefined while the text is not a price that can be bid. */
  readonly units: bigint | undefined;
  readonly error: string | undefined;
}

/** Low enough in the suppliers' 1.20 to 1.87 range that a visitor who keeps it usually wins (about 5 times in 6). */
const DEFAULT_PRICE = "1.25";

export function usePriceInput(initial: string | null, max: bigint): PriceInput {
  const [text, setText] = useState(() => (initial ? formatUnits(BigInt(initial), 6) : DEFAULT_PRICE));
  const parsed = parseTokenInput(text);
  const error = tokenInputError(text) ?? (parsed !== undefined && parsed > max ? `At most ${formatToken(max)}.` : undefined);
  return { text, setText, units: error ? undefined : parsed, error };
}

export function PriceField({ price, hint, disabled }: { price: PriceInput; hint: string; disabled: boolean }) {
  /** The field starts filled in, so typing should replace the price. Safari drops that selection on mouse up unless prevented. */
  const justFocused = useRef(false);
  return (
    <Field label={`Your price for the report, in ${TOKEN_SYMBOL}`} htmlFor="guest-price" error={price.error} hint={hint}>
      <input
        id="guest-price"
        inputMode="decimal"
        autoComplete="off"
        value={price.text}
        disabled={disabled}
        aria-invalid={Boolean(price.error)}
        aria-describedby={price.error ? "guest-price-error" : "guest-price-hint"}
        onFocus={(e) => {
          justFocused.current = true;
          e.target.select();
        }}
        onMouseUp={(e) => {
          if (justFocused.current) e.preventDefault();
          justFocused.current = false;
        }}
        onChange={(e) => price.setText(e.target.value)}
        className={cx(inputClass, "tabular h-14 max-w-[220px] font-mono text-2xl!")}
      />
    </Field>
  );
}
