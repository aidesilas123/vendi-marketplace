"use client";
// src/features/wallet/AllTransactionsPage.tsx

// src/features/wallet/AllTransactionsPage.tsx
//
// Two modes, same page:
//   * All transactions (initialFilter 'all'): All, Money in, Money out,
//     Withdrawals — the main transactions list.
//   * Withdrawal history (initialFilter 'withdrawals'): All, Pending,
//     Successful, Failed. Money in / Money out do not belong on a
//     withdrawals page (money in belongs on the main transactions page),
//     and the status filters are what a withdrawal history is for.
//
// Pass 2: the pills are smaller (text-xs, px-3, min-h-9) and the row wraps
// instead of scrolling, so the page never scrolls horizontally on a narrow
// phone. The old pills (min-h-10, px-5, text-[13px]) overflowed a 360px
// screen once four of them were in a row.

import React, { useMemo, useState } from 'react';
import { FullScreenPage } from './FullScreenPage';
import { TransactionEmpty, TransactionRow } from './TransactionList';
import { dayLabel, isIncoming, isWithdrawal, statusMeta, type WalletTx } from './txUtils';

type Filter = 'all' | 'in' | 'out' | 'withdrawals';
type WithdrawalStatusFilter = 'all' | 'pending' | 'successful' | 'failed';

const MAIN_FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'in', label: 'Money in' },
  { id: 'out', label: 'Money out' },
  { id: 'withdrawals', label: 'Withdrawals' },
];

const WITHDRAWAL_FILTERS: { id: WithdrawalStatusFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'pending', label: 'Pending' },
  { id: 'successful', label: 'Successful' },
  { id: 'failed', label: 'Failed' },
];

export default function AllTransactionsPage({
  transactions,
  onSelect,
  onRefresh,
  onClosed,
  initialFilter = 'all',
  title = 'All Transactions',
}: {
  transactions: WalletTx[];
  onSelect: (tx: WalletTx) => void;
  onRefresh: () => Promise<unknown> | unknown;
  onClosed: () => void;
  /** The filter the page opens on. The withdrawal history opens on 'withdrawals'. */
  initialFilter?: Filter;
  title?: string;
}) {
  const isWithdrawalHistory = initialFilter === 'withdrawals';
  const [filter, setFilter] = useState<Filter>(initialFilter);
  const [statusFilter, setStatusFilter] = useState<WithdrawalStatusFilter>('all');

  const groups = useMemo(() => {
    const filtered = transactions.filter((tx) => {
      // Withdrawal history: only withdrawals, then the status filter.
      if (isWithdrawalHistory) {
        if (!isWithdrawal(tx)) return false;
        if (statusFilter === 'all') return true;
        return statusMeta(tx.status).kind === statusFilter;
      }
      // Main list: the direction / withdrawals filter.
      return filter === 'all'
        ? true
        : filter === 'in'
          ? isIncoming(tx)
          : filter === 'out'
            ? !isIncoming(tx)
            : isWithdrawal(tx);
    });
    const map = new Map<string, WalletTx[]>();
    for (const tx of filtered) {
      const label = dayLabel(tx.created_at);
      map.set(label, [...(map.get(label) ?? []), tx]);
    }
    return Array.from(map.entries());
  }, [transactions, filter, statusFilter, isWithdrawalHistory]);

  // Small pills that fit a narrow phone: text-xs, px-3, min-h-9, and the
  // row wraps instead of scrolling, so there is never a horizontal scroll.
  const pillClass = (active: boolean) =>
    `min-h-9 shrink-0 whitespace-nowrap rounded-full! px-3! py-1.5! text-xs font-semibold border-0! shadow-none! ${
      active
        ? 'bg-orange-500! text-white!'
        : 'bg-gray-200/70! text-gray-600! dark:bg-white/10! dark:text-gray-300!'
    }`;

  return (
    <FullScreenPage title={title} onClosed={onClosed} onRefresh={onRefresh}>
      <div className="mx-auto w-full max-w-md px-5 pb-[calc(var(--sab)+80px)]">
        {isWithdrawalHistory ? (
          <div className="flex flex-wrap gap-2 pb-3 pt-1">
            {WITHDRAWAL_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setStatusFilter(f.id)}
                className={pillClass(statusFilter === f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex flex-wrap gap-2 pb-3 pt-1">
            {MAIN_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                className={pillClass(filter === f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
        )}

        {groups.length === 0 ? (
          <TransactionEmpty />
        ) : (
          groups.map(([label, txs]) => (
            <section key={label} className="mt-7">
              <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400">{label}</h3>
              <div className="mt-2">
                {txs.map((tx) => (
                  <TransactionRow key={tx.id} tx={tx} onSelect={onSelect} />
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </FullScreenPage>
  );
}
