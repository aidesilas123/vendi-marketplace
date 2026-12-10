"use client";

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import IonIcon from '@/shared/Icon/Icon';
import { notificationsOutline, refreshOutline } from 'ionicons/icons';
import { Avatar } from '@/shared/Avatar';

interface HeaderProps {
  onOpenSidebar: () => void;
  onRefreshData?: () => Promise<void>; 
  onOpenNotifications?: () => void;
  user: { name: string; avatarUrl?: string } | null;
  unreadNotifications?: number;
  // Extra classes on the sticky root, e.g. negative margins so the header
  // breaks out of the page wrapper's padding and sits edge-to-edge (the
  // feed passes -mx-4 md:-mx-8). The header is sticky, so this must be on
  // the header itself, not a wrapper around it: a wrapper would be only
  // 3rem tall and the header could only stick inside it.
  className?: string;
}

export const Header = ({ onOpenSidebar, onRefreshData, onOpenNotifications, user, unreadNotifications = 0, className = '' }: HeaderProps) => {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);

  useEffect(() => {
    if (user) {
      setIsCheckingAuth(false);
      return;
    }
    const checkLocalSession = async () => {
      const { data } = await supabase.auth.getSession();
      if (!data.session) {
        setIsCheckingAuth(false);
      }
    };
    checkLocalSession();
  }, [user]);

  const handleRefresh = async () => {
    const main = document.getElementById('main-scroll-container');
    if (main) main.scrollTo({ top: 0, behavior: 'smooth' });

    setIsRefreshing(true);
    if (onRefreshData) {
      await onRefreshData();
    } else {
      await new Promise(res => setTimeout(res, 1000));
    }
    setIsRefreshing(false);
  };

  return (
    <div className={`sticky top-0 z-50 h-12 bg-gray-50 dark:bg-background px-4 flex items-center justify-between ${className}`}>
      <div className="flex items-center gap-2">
        <img src="/icon.png" alt="Vendi Logo" className="w-6 h-6 rounded-md object-contain shadow-sm" />
        <span className="vendi-wordmark text-[18px] text-foreground leading-none mb-0">
          Vendi<span className="text-orange-500">.</span>
        </span>
      </div>

      <div className="flex items-center gap-1">
        <button 
          type="button"
          aria-label="Refresh feed"
          onClick={handleRefresh}
          className="w-10 h-10 flex-shrink-0 rounded-full bg-transparent flex items-center justify-center text-muted-foreground hover:bg-muted transition-colors"
        >
          <span suppressHydrationWarning className="flex items-center justify-center">
            <IonIcon icon={refreshOutline} className={`text-xl ${isRefreshing ? 'animate-spin' : ''}`} />
          </span>
        </button>

        {user ? (
          <>
            <button
              type="button"
              aria-label={`Notifications${unreadNotifications > 0 ? ` (${unreadNotifications} unread)` : ''}`}
              onClick={onOpenNotifications}
              className="relative w-10 h-10 flex-shrink-0 rounded-full bg-transparent flex items-center justify-center text-muted-foreground hover:bg-muted transition-colors"
            >
              <span suppressHydrationWarning className="flex items-center justify-center">
                <IonIcon icon={notificationsOutline} className="text-xl" />
              </span>
              {unreadNotifications > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2.5 h-2.5 bg-red-500 border-2 border-background rounded-full"></span>
              )}
            </button>

            <button
              type="button"
              aria-label="Open menu"
              onClick={onOpenSidebar} 
              className="cursor-pointer w-10 h-10 flex-shrink-0 rounded-full overflow-hidden flex items-center justify-center"
            >
              <Avatar src={user?.avatarUrl} name={user?.name || "Student"} size="sm" />
            </button>
          </>
        ) : isCheckingAuth ? (
          <div className="w-10 h-10 flex-shrink-0 rounded-full bg-muted animate-pulse" />
        ) : (
          <Link 
            href="/login" 
            className="bg-orange-500 hover:bg-orange-600 text-white font-black text-[10px] sm:text-xs px-4 py-2 sm:px-5 sm:py-2.5 rounded-full shadow-sm transition-colors uppercase tracking-wider"
          >
            Login
          </Link>
        )}
      </div>
    </div>
  );
};