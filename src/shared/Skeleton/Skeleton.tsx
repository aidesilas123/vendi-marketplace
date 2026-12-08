// src/shared/Skeleton/Skeleton.tsx
import React from 'react';

interface SkeletonProps {
  className?: string;
}

/**
 * One grey loading block. Visible loading = pulse + shimmer sweep
 * (.vendi-skeleton in globals.css). The sweep is a white gradient that
 * travels left to right, so a skeleton reads as "loading" at a glance
 * instead of a static grey box. Under prefers-reduced-motion the sweep
 * is disabled in CSS; the pulse stays (existing behaviour).
 *
 * Keep the default background high-contrast: bg-gray-300 on light,
 * bg-gray-800 on dark. Pass a custom bg- class to override.
 */
export const Skeleton = ({ className = "" }: SkeletonProps) => {
  // Check if a specific background color is being passed via className
  const hasCustomBg = className.includes('bg-');

  // Use the high-contrast default ONLY if no custom background is provided
  const defaultBg = hasCustomBg ? '' : 'bg-gray-300 dark:bg-gray-800';

  return (
    <div
      aria-hidden="true"
      className={`${defaultBg} vendi-skeleton animate-pulse ${className}`}
    />
  );
};
