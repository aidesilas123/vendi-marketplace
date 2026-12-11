"use client";
// src/features/wallet/AmountKeypad.tsx
//
// Custom numeric keypad for entering a withdrawal amount. Built as a
// component on purpose: the system keypad would slide up and cover the
// quick amounts, so the amount is typed on this keypad instead.
// Amounts are whole naira with up to two decimals; the keypad has digits,
// a decimal point and a backspace. No letters, no negative sign.

import React from 'react';
import IonIcon from '@/shared/Icon/Icon';
import { backspaceOutline } from 'ionicons/icons';

// `!` beats the app's global <button> styles (padding, height, background)
const FLAT_BTN = 'bg-transparent! border-0! shadow-none! p-0!';

export function AmountKeypad({
  value,
  onChange,
  disabled = false,
}: {
  /** Raw digits, e.g. "5000" or "1250.50". The caller owns the string. */
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const press = (key: string) => {
    if (disabled) return;
    if (key === 'back') {
      onChange(value.slice(0, -1));
      return;
    }
    if (key === '.') {
      // One decimal point only, and never as the first character.
      if (!value || value.includes('.')) return;
      onChange(`${value}.`);
      return;
    }
    const [whole, dec] = value.split('.');
    if (dec !== undefined) {
      // At most two digits after the point.
      if (dec.length >= 2) return;
      onChange(`${whole}.${dec}${key}`);
      return;
    }
    // No leading zeros: "0" then "5" becomes "5", not "05".
    if (value === '0') {
      onChange(key);
      return;
    }
    // Cap the whole part at 7 digits (9,999,999) so a mistype cannot
    // run away; the real cap is the 500,000 limit enforced on submit.
    if (whole.length >= 7) return;
    onChange(`${whole}${key}`);
  };

  const keyClass = `${FLAT_BTN} mx-auto flex h-16 min-h-16 w-16 items-center justify-center rounded-full! text-2xl font-bold active:bg-gray-200/70! dark:active:bg-white/10! disabled:opacity-40`;

  return (
    <div className="mx-auto grid max-w-[300px] grid-cols-3 gap-x-5 gap-y-2">
      {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
        <button key={d} type="button" disabled={disabled} onClick={() => press(d)} className={keyClass} aria-label={d}>
          {d}
        </button>
      ))}
      <button type="button" disabled={disabled} onClick={() => press('.')} className={keyClass} aria-label="Decimal point">
        .
      </button>
      <button type="button" disabled={disabled} onClick={() => press('0')} className={keyClass} aria-label="0">
        0
      </button>
      <button type="button" disabled={disabled} aria-label="Delete" onClick={() => press('back')} className={`${keyClass} text-gray-500`}>
        <IonIcon icon={backspaceOutline} />
      </button>
    </div>
  );
}

export default AmountKeypad;
