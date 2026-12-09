// src/shared/Checkout/PinPadModal.tsx
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useIsCurrentPage } from '@/shared/Navigation/IsCurrentPageContext';
import IonIcon from '@/shared/Icon/Icon';
import { closeOutline, backspaceOutline } from 'ionicons/icons';

interface PinPadModalProps {
  isOpen: boolean;
  onClose: () => void;
  pinMode: 'create' | 'confirm' | 'verify';
  pin: string;
  totalCharge: number;
  onPinPress: (digit: string) => void;
  onBackspace: () => void; 
}

// Same easing and duration the old `transition-transform duration-300` classes used.
// Both `transform` and `translate` are listed because Tailwind v4's `translate-y-*`
// classes use the `translate` property.
const EASE = 'cubic-bezier(0.4, 0, 0.2, 1)';
const SLIDE = `transform 300ms ${EASE}, translate 300ms ${EASE}`;

export const PinPadModal = ({ isOpen, onClose, pinMode, pin, totalCharge, onPinPress, onBackspace }: PinPadModalProps) => {
  const isCurrentPage = useIsCurrentPage();
  // Mounted guard for the portal (below): portals need document, so the
  // modal renders only after mount, matching the server render of nothing.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  // Support physical keyboards on desktop, iPads, and Android tablets
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key >= '0' && e.key <= '9') {
        onPinPress(e.key);
      } else if (e.key === 'Backspace') {
        onBackspace();
      } else if (e.key === 'Escape') {
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onPinPress, onBackspace, onClose]);

  const modalTitle =
    pinMode === 'create'
      ? 'Create Transaction PIN'
      : pinMode === 'confirm'
        ? 'Confirm Your PIN'
        : 'Enter Transaction PIN';

  if (!mounted || !isCurrentPage) return null;
  // Portaled to <body> so the modal always covers everything (the portaled
  // buy bar, the bottom nav, and any transformed page wrapper): in-page
  // `fixed` gets trapped short of the viewport and loses to portaled bars
  // at equal z, which is why the Confirm & Pay bar showed beneath the PIN
  // sheet. Backdrop z-200 and panel z-210 sit above the bar (z-100) and
  // the nav (z-50); the panel sits above its own backdrop.
  return createPortal(
    <>
      {isOpen && <div className="fixed inset-0 z-[200] bg-black/60 backdrop-blur-sm transition-opacity" onClick={onClose} />}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        className={`fixed bottom-0 left-0 right-0 z-[210] bg-white dark:bg-[#171717] rounded-t-3xl shadow-2xl ${
          isOpen ? 'translate-y-0 visible' : 'translate-y-full invisible pointer-events-none'
        }`}
        style={{
          // Opening: becomes visible instantly, then slides up.
          // Closing: slides down first, and only turns invisible once the slide has finished.
          transition: isOpen ? SLIDE : `${SLIDE}, visibility 0s linear 300ms`,
        }}
      >
        <div className="p-6 pb-[calc(2.5rem+var(--sab))] max-w-md mx-auto">
          <div className="flex justify-between items-center mb-6">
            <h3 className="text-xl font-black">
              {modalTitle}
            </h3>
            <button 
              type="button"
              aria-label="Close PIN modal"
              onClick={onClose} 
              className="p-2 bg-gray-100 dark:bg-gray-800 rounded-full active:scale-95 transition-transform"
            >
              <IonIcon icon={closeOutline} />
            </button>
          </div>
          
          <p className="text-center text-gray-500 text-sm mb-10">
            {pinMode === 'create' ? 'Set a 4-digit PIN to secure your wallet transactions.' : 
             pinMode === 'confirm' ? 'Enter the same 4-digit PIN again to confirm.' : 
             `Enter your 4-digit PIN to authorize ₦${totalCharge.toLocaleString()}.`}
          </p>

          <div className="flex justify-center gap-6 mb-12">
            {[0, 1, 2, 3].map((index) => (
              <div 
                key={index} 
                className={`w-4 h-4 rounded-full transition-all duration-300 ${
                  index < pin.length 
                    ? 'bg-orange-500 scale-110 shadow-[0_0_12px_rgba(249,115,22,0.6)]' 
                    : 'bg-gray-200 dark:bg-gray-700 scale-100'
                }`}
              />
            ))}
          </div>

          <div className="grid grid-cols-3 gap-y-6 gap-x-4 max-w-[280px] mx-auto select-none">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((num) => (
              <button 
                key={num} 
                type="button"
                onClick={() => onPinPress(num.toString())}
                className="w-16 h-16 rounded-full flex items-center justify-center text-3xl font-black mx-auto hover:bg-gray-100 dark:hover:bg-gray-800 active:scale-95 active:bg-gray-200 dark:active:bg-gray-700 transition-all"
              >
                {num}
              </button>
            ))}
            <div /> 
            <button 
              type="button"
              onClick={() => onPinPress('0')}
              className="w-16 h-16 rounded-full flex items-center justify-center text-3xl font-black mx-auto hover:bg-gray-100 dark:hover:bg-gray-800 active:scale-95 active:bg-gray-200 dark:active:bg-gray-700 transition-all"
            >
              0
            </button>
            <button 
              type="button"
              aria-label="Backspace"
              onClick={onBackspace}
              className="w-16 h-16 rounded-full flex items-center justify-center text-2xl mx-auto hover:bg-gray-100 dark:hover:bg-gray-800 active:scale-95 active:bg-gray-200 dark:active:bg-gray-700 transition-all text-gray-500"
            >
              <IonIcon icon={backspaceOutline} />
            </button>
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
};