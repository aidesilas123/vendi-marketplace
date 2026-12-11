"use client";
// src/features/wallet/PendingPayoutsPage.tsx
//
// Pending Balance detail: the payouts that are still held in the pending
// bucket — one row per "Payment received from [item]" — with a message
// that the money moves to Withdrawable after the inspection window.
// Tapping a row opens its receipt (the same receipt the transaction
// list opens). The rows are derived from the transactions the dashboard
// already loaded, so there is no extra fetch.

import React from 'react';
import IonIcon from '@/shared/Icon/Icon';
import { timeOutline } from 'ionicons/icons';
import { FullScreenPage } from './FullScreenPage';
import { TransactionEmpty, TransactionRow } from './TransactionList';
import {
  formatNaira,
  pendingPayouts,
  txTitle,
  type WalletTx,
} from './txUtils';

export default function PendingPayoutsPage({
  transactions,
  pendingTotal,
  onSelect,
  onClosed,
}: {
  transactions: WalletTx[];
  pendingTotal: number;
  onSelect: (tx: WalletTx) => void;
  onClosed: () => void;
}) {
  const rows = pendingPayouts(transactions);

  return (
    <FullScreenPage title="Pending Balance" onClosed={onClosed}>
      <div className="mx-auto w-full max-w-md px-5 pb-[calc(var(--sab)+48px)]">
        <div className="pt-2 text-center">
          <p className="text-sm text-gray-500 dark:text-gray-400">Pending Balance</p>
          <p className="mt-2 text-3xl font-black tracking-tight tabular-nums">{formatNaira(pendingTotal)}</p>
        </div>

        <div className="mt-6 flex items-start gap-3 rounded-2xl bg-amber-500/10 px-4 py-4">
          <IonIcon icon={timeOutline} className="mt-0.5 shrink-0 text-xl text-amber-500" />
          <p className="text-sm leading-relaxed text-gray-700 dark:text-gray-200">
            This money moves to your withdrawable balance after the inspection window ends. If the buyer raises a
            dispute, the money stays held until the dispute is resolved.
          </p>
        </div>

        <div className="mt-8">
          {rows.length === 0 ? (
            <TransactionEmpty />
          ) : (
            rows.map((tx) => (
              <TransactionRow key={tx.id} tx={{ ...tx, title: txTitle(tx) }} onSelect={onSelect} />
            ))
          )}
        </div>
      </div>
    </FullScreenPage>
  );
}
